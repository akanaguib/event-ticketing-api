# System Architecture — Event Ticketing & Booking API

A visual-first architectural reference for the **Event Ticketing & Booking API**, built with **NestJS 12**, **PostgreSQL 16 (TypeORM)**, **Redis 7 (BullMQ)**, **Stripe**, and **Nodemailer**.

---

## 1. High-Level System & Module Dependency Architecture

All HTTP endpoints share the global `/api` prefix configured in `src/app.setup.ts` (`configureApp`), protected by `helmet`, `cookie-parser`, CORS (`credentials: true`), global `ThrottlerGuard` (skipped when `NODE_ENV=test`), and strict `ValidationPipe` (`whitelist: true`, `forbidNonWhitelisted: true`, `transform: true`).

```mermaid
flowchart LR
    Client["HTTP Clients / Organizer Scanner"] -->|REST + Bearer JWT + Cookies| API["NestJS App (/api)"]
    StripeSrv["Stripe Servers"] -->|"POST /api/payments/webhook (rawBody + stripe-signature)"| API

    subgraph NestJS["NestJS Application Modules"]
        direction TB
        App["AppModule / Global Pipeline"]
        Auth["AuthModule"]
        Users["UsersModule"]
        Events["EventsModule"]
        Bookings["BookingsModule + BookingsProcessor"]
        Payments["PaymentsModule"]
        Mail["MailModule + MailProcessor"]
        QRUtil["ticket-qr.util (HMAC-SHA256 + QRCode)"]

        Auth --> Users
        Bookings --> Payments
        Bookings --> Mail
        Payments --> Mail
        Bookings -.-> QRUtil
        Mail -.-> QRUtil
    end

    API --> NestJS

    NestJS -->|"TypeORM + pessimistic_write"| PG[("PostgreSQL 16")]
    Bookings -->|"bookings queue (10-min expire-booking)"| Redis[("Redis 7 / BullMQ")]
    Mail -->|"mail queue (confirm & cancel/refund)"| Redis
    Payments <-->|"PaymentIntents, Cancel, Refunds (outside DB tx)"| StripeSrv
    Mail -->|"SMTP (inline cid:ticket-qr PNG)"| Mailpit["SMTP Server / Mailpit"]
```

### Module Dependency Rules (Acyclic Graph)
- **`AuthModule`** imports `UsersModule`, `JwtModule`, and `PassportModule`.
- **`BookingsModule`** imports `MailModule`, `PaymentsModule`, `TypeOrmModule.forFeature([Booking, TicketTier, Event])`, and BullMQ `bookings` queue.
- **`PaymentsModule`** imports `MailModule` and `TypeOrmModule.forFeature([Booking])`.
- **`MailModule`** imports **only** `TypeOrmModule.forFeature([Booking])` and BullMQ `mail` queue. **No circular dependency** exists with `BookingsModule` because `MailProcessor` imports pure functions directly from `src/bookings/utils/ticket-qr.util.ts`.

---

## 2. Booking, Payment & Check-In State Machine

Payment and refund state live directly on the `Booking` entity (`status` + `paymentStatus` + `checkedInAt`). Notice that venue check-in does not change `BookingStatus` away from `CONFIRMED`; instead it stamps `checkedInAt` and `checkedInBy`, which permanently blocks cancellation/refunds for all roles.

```mermaid
stateDiagram-v2
    [*] --> PENDING : POST /api/bookings (deducts TicketTier.availableQuantity under lock)

    PENDING --> EXPIRED : BullMQ 10m expire-booking job (restores inventory, paymentStatus unchanged)
    PENDING --> CANCELLED : PATCH /api/bookings/:id/cancel (cancels PI if present; restores inventory)
    PENDING --> CONFIRMED : payment_intent.succeeded webhook (paymentStatus = SUCCEEDED, enqueues QR mail)

    CONFIRMED --> CHECKED_IN : POST /api/bookings/check-in (sets checkedInAt & checkedInBy; status stays CONFIRMED)
    CONFIRMED --> CANCELLED : PATCH /api/bookings/:id/cancel or charge.refunded (full refund -> paymentStatus = REFUNDED, restores inventory)

    EXPIRED --> EXPIRED_REFUNDED : Late payment_intent.succeeded webhook (Layer 2 auto-refund -> paymentStatus = REFUNDED, inventory untouched)
    CANCELLED --> CANCELLED_REFUNDED : Late payment_intent.succeeded webhook (Layer 2 auto-refund -> paymentStatus = REFUNDED, inventory untouched)

    state "CONFIRMED (Checked In)" as CHECKED_IN
    state "EXPIRED + paymentStatus=REFUNDED" as EXPIRED_REFUNDED
    state "CANCELLED + paymentStatus=REFUNDED" as CANCELLED_REFUNDED

    CHECKED_IN --> [*] : Terminal for cancellations/refunds
    EXPIRED_REFUNDED --> [*]
    CANCELLED_REFUNDED --> [*]
```

---

## 3. Core Sequence Flows

### 3.1 Booking Reservation -> Stripe Payment -> Webhook -> Mailpit QR Email

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant BC as BookingsController/Service
    participant DB as PostgreSQL
    participant BQ as BullMQ (bookings)
    participant PC as PaymentsController/Service
    participant Stripe
    participant MQ as BullMQ (mail)
    participant MP as MailProcessor
    participant SMTP as SMTP / Mailpit

    User->>BC: POST /api/bookings { ticketTierId, quantity }
    BC->>DB: BEGIN TX -> SELECT TicketTier FOR UPDATE
    DB-->>BC: Check PUBLISHED, startDate > now, availableQuantity >= quantity
    BC->>DB: Decrement availableQuantity & INSERT Booking (PENDING, TKT-..., expiresAt=+10m)
    BC->>DB: COMMIT TX
    BC->>BQ: Enqueue expire-booking (delay: 10m)
    BC-->>User: 201 Created (PENDING booking)

    User->>PC: POST /api/payments/create-intent { bookingId }
    PC->>DB: Load PENDING unexpired booking
    PC->>Stripe: paymentIntents.create (or reuse active intent)
    PC->>DB: Save stripePaymentIntentId
    PC-->>User: 201 Created { paymentIntentId, clientSecret, amount, currency }

    User->>Stripe: Confirm card payment (client-side)
    Stripe->>PC: POST /api/payments/webhook (payment_intent.succeeded, rawBody + stripe-signature)
    PC->>PC: stripe.webhooks.constructEvent(...)
    PC->>DB: BEGIN TX -> SELECT Booking FOR UPDATE
    alt Booking is PENDING
        PC->>DB: UPDATE status=CONFIRMED, paymentStatus=SUCCEEDED
        PC->>DB: COMMIT TX
        PC->>MQ: Post-commit enqueue send-booking-confirmation (jobId: booking-confirmation-{id})
        PC-->>Stripe: 200 { received: true }
    else Booking already CONFIRMED (duplicate webhook)
        PC->>DB: COMMIT TX (idempotent no-op)
        PC-->>Stripe: 200 { received: true }
    end

    MQ->>MP: Process send-booking-confirmation
    MP->>DB: Load Booking + User + Event + TicketTier
    MP->>MP: signTicketCode(ticketCode, QR_SIGNING_SECRET) + generateQrBuffer()
    MP->>SMTP: Send HTML/text email with inline PNG (cid:ticket-qr)
```

### 3.2 Unified Cancellation & Two-Layer Race-Condition Refund Flow

All Stripe calls (`paymentIntents.cancel`, `paymentIntents.retrieve`, `refunds.create`) run **outside** `DataSource.transaction`. Failed Stripe calls throw `502 BadGatewayException`, leaving PostgreSQL untouched.

```mermaid
sequenceDiagram
    autonumber
    actor Caller as Owner / Organizer / Admin
    participant BS as BookingsService
    participant PS as PaymentsService
    participant Stripe
    participant DB as PostgreSQL
    participant MQ as BullMQ (mail)

    Caller->>BS: PATCH /api/bookings/:id/cancel
    BS->>DB: Read Booking + Event
    BS->>BS: assertCanCancelBooking (role, not CANCELLED/EXPIRED, !checkedInAt, startDate cutoff for owner)

    alt Booking is PENDING and has stripePaymentIntentId (Layer 1)
        BS->>PS: cancelPaymentIntent(piId)
        PS->>Stripe: paymentIntents.cancel(piId)
        alt Cancel failed -> retrieve PI
            PS->>Stripe: paymentIntents.retrieve(piId)
            Stripe-->>PS: status == succeeded -> already_succeeded
        end
    end

    opt Booking is CONFIRMED or Layer 1 reported already_succeeded
        BS->>PS: createRefund(piId, idempotencyKey: "refund-" + booking.id)
        PS->>Stripe: refunds.create (outside DB tx)
        Stripe-->>PS: { refundId }
    end

    BS->>DB: BEGIN TX -> SELECT Booking FOR UPDATE
    BS->>BS: Re-run assertCanCancelBooking
    alt Concurrent webhook confirmed mid-flight and !refundId
        BS-->>Caller: 409 ConflictException (retry safely triggers refund path)
    else Safe to cancel
        BS->>DB: SELECT TicketTier FOR UPDATE -> restore availableQuantity
        BS->>DB: UPDATE status=CANCELLED, cancelledAt, cancelledBy (+ REFUNDED metadata if refundId)
        BS->>DB: COMMIT TX
        BS->>MQ: Post-commit enqueue send-booking-cancellation (jobId: booking-refund-{id} or booking-cancellation-{id})
        BS-->>Caller: 200 OK (updated Booking)
    end

    Note over Stripe,MQ: Layer 2 — Late payment_intent.succeeded arriving after CANCELLED or EXPIRED
    Stripe->>PS: Webhook payment_intent.succeeded
    PS->>DB: BEGIN TX -> SELECT Booking FOR UPDATE -> status is CANCELLED/EXPIRED & !REFUNDED
    PS->>DB: Save stripePaymentIntentId + paymentStatus=SUCCEEDED & COMMIT TX
    PS->>Stripe: refunds.create(piId, idempotencyKey: "auto-refund-" + booking.id)
    PS->>DB: BEGIN TX -> SELECT Booking FOR UPDATE -> backfill REFUNDED, stripeRefundId, refundedAt (inventory untouched) & COMMIT TX
    PS->>MQ: Post-commit enqueue send-booking-cancellation (jobId: booking-refund-{id})
```

---

## 4. Subsystem Breakdown

### 4.1 Authentication, Sessions & RBAC (`src/auth/`, `src/users/`)
- **Password & Token Security:** Registration hashes passwords with `bcrypt` (cost `12`). Access tokens (`JWT_ACCESS_SECRET`, default `900s`) are returned in the JSON body; refresh tokens (`JWT_REFRESH_SECRET`, default `604800s`) are signed, SHA-256 hashed before DB storage (`User.hashedRefreshToken`, `select: false`), and delivered via HTTP-only `refresh_token` cookies (`SameSite=Strict`, `secure` in production, `path=/api/auth`).
- **Refresh Token Rotation & Reuse Detection:** `POST /api/auth/refresh` compares the incoming cookie's SHA-256 digest with `hashedRefreshToken`. A mismatch revokes the session (`hashedRefreshToken = null`) and throws `403 ForbiddenException` (`Refresh token reuse detected`).
- **Google OAuth 2.0:** `GoogleStrategy` delegates `/api/auth/google` and `/api/auth/google/callback` to `AuthService.loginWithGoogle`, linking existing accounts by lowercase email or creating new accounts without requiring a password.
- **RBAC:** `JwtAuthGuard` validates Bearer JWTs (`JwtAccessStrategy`), `@Roles(...)` attaches metadata, and `RolesGuard` enforces `Role.USER`, `Role.ORGANIZER`, and `Role.ADMIN`.

### 4.2 Events & Ticket Tiers (`src/events/`)
- Organizers and Admins create events in `DRAFT` (or specified initial status) alongside nested `TicketTier` rows (`cascade: true`), enforcing `startDate > now` and `endDate > startDate`.
- Public discovery (`GET /api/events`) filters exclusively on `EventStatus.PUBLISHED` with case-insensitive `ILIKE` search (`title`, `description`, `venue`), `city`, `category`, date range (`fromDate`, `toDate`), and pagination (`page`, `limit`).
- Organizers can manage only their own events (`verifyOwnership`), while `ADMIN` can manage any event. Publishing requires at least one `TicketTier` and a non-`CANCELLED` status.

### 4.3 Bookings, Pessimistic Locking & QR Check-In (`src/bookings/`)
- **Concurrency-Safe Reservation:** `BookingsService.create` locks the target `TicketTier` with `pessimistic_write` (`SELECT ... FOR UPDATE`), validates `PUBLISHED` status, future `startDate`, and `availableQuantity >= quantity`, deducts inventory, generates a unique `TKT-...` code, sets a 10-minute `expiresAt`, and schedules a delayed `expire-booking` job on the `bookings` BullMQ queue post-commit.
- **Automated Expiration:** `BookingsProcessor` locks both `Booking` and `TicketTier` (`pessimistic_write`); if the booking is still `PENDING`, it restores `availableQuantity` and sets `status = EXPIRED`.
- **Signed QR Tickets & Check-In:** `src/bookings/utils/ticket-qr.util.ts` signs `ticketCode` using HMAC-SHA256 (`${ticketCode}.${base64urlSignature}`) and verifies tokens in constant time (`crypto.timingSafeEqual`). `GET /api/bookings/:id/qr` returns `qrToken` + PNG data URL only when `status === CONFIRMED`. `POST /api/bookings/check-in` verifies ownership (`ORGANIZER` of event or `ADMIN`), `PUBLISHED` event, `now <= event.endDate`, `status === CONFIRMED`, and absence of `checkedInAt` inside a `pessimistic_write` transaction before stamping `checkedInAt` and `checkedInBy`.

### 4.4 Stripe Payments, Refunds & Webhook Reconciliation (`src/payments/`)
- **PaymentIntent Reuse:** `createPaymentIntent` verifies ownership, `PENDING` status, and unexpired `expiresAt`. If `stripePaymentIntentId` already exists in a payable state (`requires_payment_method`, `requires_confirmation`, `requires_action`), it returns the existing intent instead of creating duplicates.
- **Signature Verification:** `src/main.ts` enables `{ rawBody: true }` on `NestFactory.create`; `PaymentsController.handleWebhook` requires `req.rawBody` and `stripe-signature` header for `stripe.webhooks.constructEvent`.
- **Webhook Events Handled:**
  - `payment_intent.succeeded`: Confirms `PENDING` bookings (and enqueues QR email), ignores `CONFIRMED` duplicates, or executes Layer 2 auto-refund for `CANCELLED`/`EXPIRED` bookings.
  - `payment_intent.payment_failed`: Logs a warning with PaymentIntent ID and booking metadata.
  - `charge.refunded`: Full refunds (`charge.refunded && charge.amount_refunded >= charge.amount`) cancel `CONFIRMED` bookings, restore inventory under locks, record `REFUNDED` metadata, and enqueue the refund email. Already `CANCELLED`/`EXPIRED` bookings receive metadata-only backfill without touching inventory or re-enqueueing emails. Partial/incomplete refunds (`!charge.refunded || charge.amount_refunded < charge.amount`) are logged as warnings and ignored.

### 4.5 Asynchronous Mailing & Templates (`src/mail/`)
- **Queue Reliability:** `MailService` enqueues `send-booking-confirmation` and `send-booking-cancellation` jobs onto the `mail` BullMQ queue (`attempts: 3`, exponential backoff `5000ms`, `removeOnComplete: true`, `removeOnFail: false`) strictly **after** DB transactions commit.
- **Deterministic `jobId`s:**
  - `booking-confirmation-${bookingId}` (attaches inline QR PNG via `cid:ticket-qr`).
  - `booking-cancellation-${bookingId}` (unpaid cancellation notice).
  - `booking-refund-${bookingId}` (refund receipt — distinct from unpaid cancellation so an earlier unpaid cancellation job never blocks a Layer 2 auto-refund receipt).
- **Worker Eligibility:** `MailProcessor.handleConfirmationEmail` requires `status === CONFIRMED`. `MailProcessor.handleCancellationEmail` permits `status === CANCELLED` or (`status === EXPIRED && paymentStatus === REFUNDED`), deriving `isRefunded = booking.paymentStatus === PaymentStatus.REFUNDED`.
- **HTML/Text Safety:** Both `booking-confirmation.template.ts` and `booking-cancellation.template.ts` escape dynamic strings via `escapeHtml` and render UTC timestamps via `formatEventDate` from `template.utils.ts`.

### 4.6 Global Response Envelope, Exception Handling & Swagger (`src/common/`, `src/main.ts`)
- **`TransformInterceptor`:** Wraps all successful responses in `{ success: true, statusCode, data, timestamp }` (or `{ success: true, statusCode, data, meta, timestamp }` when `{ data, meta }` is returned by paginated endpoints).
- **`AllExceptionsFilter`:** Formats all errors into `{ success: false, statusCode, message, errors?, path, timestamp }`, extracting `class-validator` error arrays into `errors` with `message: 'Validation failed'`.
- **Swagger:** Exposed at `/api/docs` with Bearer auth and `ApiStandardResponse` / `ApiStandardErrorResponse` schema decorators.

---

## 5. Complete API Endpoint Reference

All routes are prefixed with `/api`.

| Module | Method & Path | Auth / Roles | Purpose |
| :--- | :--- | :--- | :--- |
| **Health** | `GET /api` | Public | Health check (`"Hello World!"`) |
| **Docs** | `GET /api/docs` | Public | Swagger / OpenAPI UI |
| **Auth** | `POST /api/auth/register` | Public | Register user, set `refresh_token` cookie, return `{ user, accessToken }` |
| **Auth** | `POST /api/auth/login` | Public | Login with email/password, rotate refresh cookie, return `{ user, accessToken }` |
| **Auth** | `POST /api/auth/refresh` | `JwtRefreshGuard` (cookie) | Rotate refresh token (reuse detection revokes session) |
| **Auth** | `POST /api/auth/logout` | `JwtAuthGuard` | Clear `hashedRefreshToken` in DB and clear cookie |
| **Auth** | `GET /api/auth/google` | `GoogleAuthGuard` | Initiate Google OAuth 2.0 consent redirect |
| **Auth** | `GET /api/auth/google/callback` | `GoogleAuthGuard` | Handle Google OAuth callback, issue tokens & cookie |
| **Users** | `GET /api/users/me` | `JwtAuthGuard` | Get authenticated user profile |
| **Users** | `PATCH /api/users/me` | `JwtAuthGuard` | Update `fullName`, `phone`, or `avatarUrl` |
| **Users** | `GET /api/users/:id` | `JwtAuthGuard`, `ADMIN` | Get any user by UUID |
| **Events** | `POST /api/events` | `JwtAuthGuard`, `ORGANIZER` \| `ADMIN` | Create event with nested `ticketTiers` |
| **Events** | `GET /api/events` | Public | List `PUBLISHED` events with search, filters, and pagination |
| **Events** | `GET /api/events/my-events` | `JwtAuthGuard`, `ORGANIZER` \| `ADMIN` | List events created by current user |
| **Events** | `GET /api/events/:id` | Public | Get event details with tiers and organizer summary |
| **Events** | `PATCH /api/events/:id` | `JwtAuthGuard`, `ORGANIZER` \| `ADMIN` | Update event (owner or `ADMIN`) |
| **Events** | `PATCH /api/events/:id/publish` | `JwtAuthGuard`, `ORGANIZER` \| `ADMIN` | Publish `DRAFT` event (requires >= 1 tier, not `CANCELLED`) |
| **Events** | `PATCH /api/events/:id/cancel` | `JwtAuthGuard`, `ORGANIZER` \| `ADMIN` | Mark event as `CANCELLED` (owner or `ADMIN`) |
| **Events** | `POST /api/events/:id/tiers` | `JwtAuthGuard`, `ORGANIZER` \| `ADMIN` | Add a new ticket tier to an event (owner or `ADMIN`) |
| **Bookings** | `POST /api/bookings` | `JwtAuthGuard` | Reserve 1–10 tickets under `pessimistic_write` lock + 10m TTL job |
| **Bookings** | `GET /api/bookings/my-bookings` | `JwtAuthGuard` | List caller's bookings with optional `status` filter & pagination |
| **Bookings** | `GET /api/bookings/event/:eventId` | `JwtAuthGuard`, `ORGANIZER` \| `ADMIN` | List all bookings for an event (event owner or `ADMIN`) |
| **Bookings** | `POST /api/bookings/check-in` | `JwtAuthGuard`, `ORGANIZER` \| `ADMIN` | Verify HMAC QR token and check in `CONFIRMED` booking |
| **Bookings** | `GET /api/bookings/:id/qr` | `JwtAuthGuard` | Get signed `qrToken` + PNG data URL for `CONFIRMED` booking (owner or `ADMIN`) |
| **Bookings** | `GET /api/bookings/:id` | `JwtAuthGuard` | Get booking details by UUID (owner or `ADMIN`) |
| **Bookings** | `PATCH /api/bookings/:id/cancel` | `JwtAuthGuard` | Canonical cancel & Stripe full refund (owner, event `ORGANIZER`, or `ADMIN`) |
| **Payments** | `POST /api/payments/create-intent` | `JwtAuthGuard` | Create or reuse Stripe `PaymentIntent` for `PENDING` booking |
| **Payments** | `POST /api/payments/webhook` | Stripe Signature (`rawBody`) | Handle `payment_intent.succeeded`, `payment_intent.payment_failed`, `charge.refunded` |

---

## 6. Database Schema Overview (PostgreSQL / TypeORM)

```mermaid
erDiagram
    USERS ||--o{ EVENTS : "organizes (organizerId)"
    USERS ||--o{ BOOKINGS : "owns (userId)"
    EVENTS ||--|{ TICKET_TIERS : "defines (eventId)"
    EVENTS ||--o{ BOOKINGS : "for (eventId)"
    TICKET_TIERS ||--o{ BOOKINGS : "reserves (ticketTierId)"

    USERS {
        uuid id PK
        varchar email UK
        varchar password "nullable, select: false"
        varchar googleId UK "nullable"
        varchar fullName
        varchar phone "nullable"
        varchar avatarUrl "nullable"
        enum role "USER | ORGANIZER | ADMIN"
        text hashedRefreshToken "nullable, select: false"
        timestamp createdAt
        timestamp updatedAt
    }

    EVENTS {
        uuid id PK
        varchar title
        text description
        varchar venue
        varchar city
        varchar category
        timestamptz startDate
        timestamptz endDate
        varchar bannerUrl "nullable"
        enum status "DRAFT | PUBLISHED | CANCELLED | COMPLETED"
        uuid organizerId FK
        timestamp createdAt
        timestamp updatedAt
    }

    TICKET_TIERS {
        uuid id PK
        varchar name
        text description "nullable"
        decimal price "10,2"
        int totalQuantity
        int availableQuantity
        uuid eventId FK
        timestamp createdAt
        timestamp updatedAt
    }

    BOOKINGS {
        uuid id PK
        uuid userId FK
        uuid eventId FK
        uuid ticketTierId FK
        int quantity
        decimal totalAmount "10,2"
        enum status "PENDING | CONFIRMED | CANCELLED | EXPIRED"
        varchar ticketCode UK
        timestamptz expiresAt
        varchar stripePaymentIntentId "nullable"
        enum paymentStatus "INITIATED | SUCCEEDED | FAILED | REFUNDED (nullable)"
        varchar stripeRefundId "nullable"
        timestamptz cancelledAt "nullable"
        uuid cancelledBy "nullable"
        timestamptz refundedAt "nullable"
        timestamptz checkedInAt "nullable"
        uuid checkedInBy "nullable"
        timestamp createdAt
        timestamp updatedAt
    }
```

---

## 7. Testing & CI Architecture

- **Linter & Build:** `oxlint` (`oxlint.json`) via `npm run lint` and TypeScript build via `npm run build`.
- **Test Pyramid:**
  - **Unit Tests (`npm test`):** 11 suites (90 tests) in `src/**/*.spec.ts` testing services, processors, guards, interceptors, filters, and QR utilities in isolation with mocked repositories/queues/Stripe/Nodemailer.
  - **Integration Tests (`npm run test:int`):** `test/bookings.int-spec.ts` (5 tests) running against real PostgreSQL 16 and Redis 7 (`.env.test`) to verify `pessimistic_write` concurrency under simultaneous booking attempts, delayed BullMQ job scheduling, expiration processing, cancellation inventory restoration, and pagination.
  - **End-to-End Tests (`npm run test:e2e`):** `test/app.e2e-spec.ts` (3 tests) booting the full `AppModule` + `configureApp` HTTP pipeline against PostgreSQL and Redis to verify response/error envelopes and the complete register -> refresh -> RBAC -> event -> publish -> booking -> cancel -> logout lifecycle.
- **CI Pipeline (`.github/workflows/ci.yml`):** Runs on `master` pushes and pull requests using **Node.js 24** (required by Jest 30 for native `require(esm)` loading of NestJS 12 ESM packages) with `postgres:16-alpine` and `redis:7-alpine` service containers.
