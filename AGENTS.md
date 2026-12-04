# AGENTS.md — Event Ticketing & Booking API

## 1. Tech Stack & Runtime
- **Framework:** NestJS 12 (TypeScript) with global `/api` prefix (`src/app.setup.ts`), `helmet`, `cookie-parser`, CORS (`credentials: true`), and `ThrottlerGuard` (skipped when `NODE_ENV=test`).
- **Database & ORM:** PostgreSQL 16 + TypeORM (`src/config/database.config.ts`, `autoLoadEntities: true`, `synchronize: NODE_ENV !== 'production'`).
- **Queue & Cache:** Redis 7 + BullMQ (`bookings` queue for reservation expiration; `mail` queue for transactional emails).
- **Payments:** Stripe SDK (`PaymentIntents`, `Refunds`, and signature-verified Webhooks).
- **Mail & QR Tickets:** `nodemailer` (SMTP / Mailpit in dev) + `qrcode` + HMAC-SHA256 signed ticket tokens (`QR_SIGNING_SECRET`).
- **Validation & Docs:** `class-validator`, `class-transformer` via global `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })`, Swagger (`/api/docs`).
- **Linter & Testing:** `oxlint` (`oxlint.json`), Jest 30 (Unit `*.spec.ts`, Integration `test/*.int-spec.ts`, E2E `test/*.e2e-spec.ts`). CI runs on **Node.js 24** (`.github/workflows/ci.yml`), which is required by Jest 30 for loading NestJS 12 ESM dependencies via native `require(esm)`.

## 2. Project Structure & Module Dependencies
- `src/app.module.ts` & `src/app.setup.ts`: Root wiring, `ConfigModule` (`.env` or `.env.test` when `NODE_ENV=test`), `ThrottlerModule`, `TypeOrmModule`, `BullModule`, and global app setup (`configureApp`).
- `src/auth/`: JWT access/refresh token rotation (HTTP-only cookies), Google OAuth 2.0, `JwtAuthGuard`, `RolesGuard`.
- `src/users/`: `User` entity & profile management (`USER`, `ORGANIZER`, `ADMIN` roles).
- `src/events/`: `Event` and `TicketTier` entities, filtering, publishing, and CRUD endpoints.
- `src/bookings/`:
  - `entities/booking.entity.ts`: `Booking` entity (reservation lifecycle, payment/refund status, cancellation & check-in audit fields).
  - `bookings.controller.ts` & `bookings.service.ts`: Reservation creation, listing, QR retrieval (`GET /api/bookings/:id/qr`), check-in (`POST /api/bookings/check-in`), and canonical cancellation/refund (`PATCH /api/bookings/:id/cancel`).
  - `bookings.processor.ts`: BullMQ worker on `bookings` queue handling 10-minute `expire-booking` jobs (`PENDING` -> `EXPIRED` + inventory release).
  - `utils/ticket-qr.util.ts`: Pure HMAC-SHA256 signing/verification (`signTicketCode`, `verifyQrToken`) and QR PNG generation (`generateQrDataUrl`, `generateQrBuffer`).
- `src/payments/`: Stripe `PaymentIntent` creation (`POST /api/payments/create-intent`), signature-verified Webhook handler (`POST /api/payments/webhook`), payment cancellation, and idempotent refunds (`PaymentsService`).
- `src/mail/`:
  - `mail.module.ts`, `mail.service.ts`, `mail.processor.ts`: BullMQ producer/consumer on the `mail` queue via `nodemailer`.
  - `templates/booking-confirmation.template.ts`, `templates/booking-cancellation.template.ts`, `templates/template.utils.ts`: HTML + plaintext email builders with shared `escapeHtml` and UTC `formatEventDate` helpers.
- `src/common/`: Global `TransformInterceptor`, `AllExceptionsFilter`, `@CurrentUser()`, `@Roles()`, Swagger response decorators, shared enums (`BookingStatus`, `EventStatus`, `PaymentStatus`, `Role`).
- `test/`: Integration (`test/bookings.int-spec.ts`) and E2E (`test/app.e2e-spec.ts`) suites.
- `CHANGELOG.md`, `docs/architecture.md`, & `docs/adr/`: Living release history, visual Mermaid system architecture, and numbered Architecture Decision Records (`001`–`005`).

### Module Dependency Rules (No Circular Dependencies)
- `BookingsModule` imports `MailModule` and `PaymentsModule`.
- `PaymentsModule` imports `MailModule`.
- `MailModule` imports **only** `TypeOrmModule.forFeature([Booking])` and `BullModule.registerQueue({ name: 'mail' })`. **Do NOT import `BookingsModule` into `MailModule`**; `MailProcessor` generates QR tokens and PNG buffers directly using `ticket-qr.util.ts` + `ConfigService` (`QR_SIGNING_SECRET`).

## 3. Booking Entity & Schema (`src/bookings/entities/booking.entity.ts`)
- **Single-Record Payment/Refund Model:** Payment and refund state live directly on the `Booking` entity — there is no separate `Payment` table or entity.
- **Core Lifecycle Fields:**
  - `status`: `BookingStatus` enum (`PENDING`, `CONFIRMED`, `CANCELLED`, `EXPIRED`; default `PENDING`).
  - `ticketCode`: Unique `TKT-...` string. Intentionally preserved on `CANCELLED` (and `EXPIRED`) bookings for audit and email reference; QR retrieval (`GET /api/bookings/:id/qr`) and check-in (`POST /api/bookings/check-in`) are strictly gated by `booking.status === BookingStatus.CONFIRMED`.
  - `expiresAt`: `timestamptz` (10 minutes from creation).
  - `stripePaymentIntentId`: `nullable: true`.
- **Nullable Audit, Refund & Check-In Columns:**
  - `paymentStatus`: `PaymentStatus` enum (`INITIATED`, `SUCCEEDED`, `FAILED`, `REFUNDED`), `nullable: true`.
  - `stripeRefundId`: `varchar`, `nullable: true`.
  - `cancelledAt`: `timestamptz`, `nullable: true`.
  - `cancelledBy`: `uuid`, `nullable: true` (UUID of the acting user who cancelled the booking; remains `null` for automated `charge.refunded` webhook cancellations).
  - `refundedAt`: `timestamptz`, `nullable: true`.
  - `checkedInAt`: `timestamptz`, `nullable: true`.
  - `checkedInBy`: `uuid`, `nullable: true` (UUID of the `ORGANIZER` or `ADMIN` who scanned the ticket).

## 4. Canonical Cancellation & Refund Flow (`PATCH /api/bookings/:id/cancel`)
`PATCH /api/bookings/:id/cancel` is the single canonical endpoint for cancelling both unpaid reservations (`PENDING`) and paid bookings (`CONFIRMED`, issuing a full Stripe refund), restoring `TicketTier.availableQuantity`, and enqueueing the cancellation/refund email.

### Authorization & Policy Rules (`BookingsService.assertCanCancelBooking`)
- **Allowed Actors:** Booking owner (`booking.userId === user.sub`), `ADMIN` (`user.role === Role.ADMIN`), or the event's `ORGANIZER` (`user.role === Role.ORGANIZER && event.organizerId === user.sub`). All other callers receive `403 ForbiddenException`.
- **Terminal-State Guard:** Already `CANCELLED` or `EXPIRED` bookings are rejected with `400 BadRequestException`.
- **`checkedInAt` Guard:** Strictly enforced for **all roles** (including `ADMIN` and `ORGANIZER`). Already-scanned tickets (`booking.checkedInAt` is set) cannot be cancelled or refunded (`400 BadRequestException`).
- **`event.startDate` Cutoff:** Enforced for regular booking owners (`new Date(event.startDate) <= new Date()` throws `400 BadRequestException`), while `ADMIN` and the event's `ORGANIZER` may bypass `startDate` (e.g., last-minute event cancellation or rainout).
- **In-Transaction Re-Validation:** Policy checks run before external Stripe calls and are re-verified inside `DataSource.transaction` under a `pessimistic_write` lock on `Booking`. If a concurrent webhook confirmed the booking mid-flight without a refund having been issued, the transaction throws `409 ConflictException` so the caller can safely retry.

## 5. Stripe Integration, Concurrency & Two-Layer Race-Condition Defense
All Stripe SDK calls (`paymentIntents.create`, `paymentIntents.retrieve`, `paymentIntents.cancel`, `refunds.create`) MUST execute **outside** `DataSource.transaction`.

### Stripe Refund & Cancellation Safeguards (`PaymentsService`)
- **Deterministic Idempotency Keys:** `PaymentsService.createRefund` passes explicit Stripe idempotency keys:
  - `refund-${booking.id}` for `PATCH /api/bookings/:id/cancel`.
  - `auto-refund-${booking.id}` for Layer 2 late-webhook automatic refunds.
- **Failure Handling:** Failed `stripe.refunds.create` or unrecoverable `stripe.paymentIntents.cancel` calls throw `502 BadGatewayException`, leaving the PostgreSQL database completely untouched.

### Two-Layer Race-Condition Defense (`PENDING` Cancel vs. `payment_intent.succeeded`)
1. **Layer 1 (On `PENDING` Cancel in `BookingsService.cancel`):**
   - If `booking.stripePaymentIntentId` exists when cancelling a `PENDING` booking, call `PaymentsService.cancelPaymentIntent` before opening the DB transaction.
   - `cancelPaymentIntent` calls `stripe.paymentIntents.cancel`; on error it retrieves the `PaymentIntent` to check whether it is already `canceled` or `succeeded`.
   - If Stripe reports `already_succeeded`, `BookingsService.cancel` falls through to the full refund path (`createRefund` with `refund-${booking.id}`), then atomically cancels the booking, restores `TicketTier.availableQuantity`, and records `REFUNDED` metadata inside the transaction.
2. **Layer 2 (Late `payment_intent.succeeded` Webhook in `PaymentsService.confirmBookingPayment`):**
   - Inside a `pessimistic_write`-locked transaction on `Booking`:
     - `CONFIRMED`: idempotent no-op.
     - `PENDING`: transitions to `CONFIRMED`, sets `paymentStatus = SUCCEEDED`, saves `stripePaymentIntentId`, commits, and enqueues the confirmation email post-commit.
     - `CANCELLED` or `EXPIRED`: if already `paymentStatus === REFUNDED`, idempotent no-op; otherwise records `stripePaymentIntentId` and `paymentStatus = SUCCEEDED`, commits, then outside the transaction calls `createRefund(paymentIntentId, 'auto-refund-' + booking.id)`. Afterward, a second locked transaction backfills `paymentStatus = REFUNDED`, `stripeRefundId`, and `refundedAt` **without** modifying `TicketTier.availableQuantity` (already released when cancelled/expired), and enqueues the refund receipt email post-commit.

### `charge.refunded` Webhook Reconciliation (`PaymentsService.handleChargeRefunded`)
- **Full Refunds (`charge.refunded && charge.amount_refunded >= charge.amount`):**
  - On `CONFIRMED` bookings: atomically transitions `CONFIRMED -> CANCELLED`, sets `paymentStatus = REFUNDED`, `stripeRefundId`, `cancelledAt` (preserving if already set), and `refundedAt`, restores `TicketTier.availableQuantity` under `pessimistic_write` locks on `Booking` and `TicketTier`, and enqueues the refund receipt email post-commit.
  - On already `CANCELLED` or `EXPIRED` bookings: only backfills missing refund metadata (`paymentStatus = REFUNDED`, `stripeRefundId`, `refundedAt`) without double-restoring inventory or re-enqueueing duplicate emails.
- **Partial or Incomplete Refunds (`!charge.refunded || charge.amount_refunded < charge.amount`):** Logged as warnings and ignored without cancelling tickets or altering inventory.

## 6. Mailing & BullMQ Architecture (`src/mail/`)
- **Post-Commit Enqueuing:** All mail jobs (`send-booking-confirmation`, `send-booking-cancellation` on the `mail` queue) are enqueued strictly **after** database transactions commit (`attempts: 3`, exponential backoff `5000ms`, `removeOnComplete: true`, `removeOnFail: false`).
- **Deterministic `jobId`s:**
  - Confirmation with inline QR PNG (`cid:ticket-qr`): `booking-confirmation-${bookingId}`.
  - Unpaid cancellation notice (`isRefunded` falsy): `booking-cancellation-${bookingId}`.
  - Refund receipt (`isRefunded: true`): `booking-refund-${bookingId}` — using a distinct `jobId` guarantees an earlier unpaid cancellation email never deduplicates/blocks a subsequent Layer 2 auto-refund receipt.
- **Cancellation Email Variants (`booking-cancellation.template.ts` & `template.utils.ts`):**
  - **Unpaid cancellation notice (`isRefunded: false`):** Informs the user the reservation was cancelled and no charge was captured.
  - **Full refund receipt (`isRefunded: true`):** Includes refund amount (`totalAmount`), `stripeRefundId` (`Refund Reference`), and `refundedAt` (`Refunded At`), formatted with shared `escapeHtml` and UTC `formatEventDate` utilities in `template.utils.ts`.
- **Worker Eligibility (`MailProcessor.handleCancellationEmail`):** Processes `send-booking-cancellation` when `booking.status === BookingStatus.CANCELLED` OR (`booking.status === BookingStatus.EXPIRED && booking.paymentStatus === PaymentStatus.REFUNDED`), deriving `isRefunded = booking.paymentStatus === PaymentStatus.REFUNDED`.

## 7. Non-Negotiable Engineering Rules
1. **Database Schema:** Keep entity changes backward-compatible (`nullable: true` or sensible defaults) since `synchronize` runs in non-production environments.
2. **Concurrency & Inventory:** Any modification to `TicketTier.availableQuantity` (or booking status transitions tied to payments/refunds/check-in) MUST run inside `dataSource.transaction` using row-level pessimistic locking (`lock: { mode: 'pessimistic_write' }` / `.setLock('pessimistic_write')`).
3. **No External I/O Inside Transactions:** NEVER call Stripe, SMTP/Mail, BullMQ queue operations, or file system writes inside a database `transaction` block. Commit first, then execute external calls or enqueue BullMQ jobs.
4. **Background Jobs:** Asynchronous work (10-minute reservation expiration, confirmation/cancellation/refund emails) MUST be offloaded to BullMQ queues backed by Redis.
5. **Input Validation & Sanitization:** All incoming payloads MUST use strict DTOs with `class-validator` and `class-transformer`. Never bypass the global `ValidationPipe`.
6. **Response Envelope:** Rely on the global `TransformInterceptor` and `AllExceptionsFilter` in `src/common/`. Do not wrap controller responses manually in `{ success, data, statusCode }` objects.
7. **Testing & Linting:** Any new feature or service modification must include corresponding unit tests (`*.spec.ts`) and pass `npm run lint` (`npx oxlint src/ test/`), `npm run build`, and the test suites.
8. **Living Documentation:** Whenever new features, endpoints, schema changes, or architectural decisions are introduced, keep `CHANGELOG.md`, `docs/architecture.md`, and `docs/adr/` (new or updated ADRs indexed in `docs/adr/README.md`) synchronized with the codebase, and update `README.md` whenever major user-facing features, setup steps, or top-level docs change.

## 8. Verification Commands & Current Test Suites
Run with Node.js 24+ (and PostgreSQL + Redis running with `.env.test` configured for integration/E2E tests):
- **Lint:** `npm run lint` (runs `oxlint src/ test/`)
- **Build:** `npm run build` (runs `nest build`)
- **Unit Tests:** `npm test` — 11 suites (`src/**/*.spec.ts`, 90 tests total: `app.controller`, `auth.service`, `roles.guard`, `bookings.service`, `ticket-qr.util`, `all-exceptions.filter`, `transform.interceptor`, `events.service`, `mail.processor`, `mail.service`, `payments.service`)
- **Integration Tests:** `npm run test:int` — 1 suite (`test/bookings.int-spec.ts`, 5 tests covering PostgreSQL pessimistic locking, Redis delayed expiration, cancellation, and pagination)
- **E2E Tests:** `npm run test:e2e` — 1 suite (`test/app.e2e-spec.ts`, 3 tests covering response/error envelopes and full auth -> event -> booking -> cancel -> logout flow)

## 9. Remaining Upcoming Roadmap
- **Local File Uploads (`StorageModule`):** Local disk storage (`uploads/`) served statically, supporting image validation (MIME type & file size limits) for event banner uploads (`ORGANIZER` role, populating `Event.bannerUrl`).
- **Database Seeding:** Idempotent database seed scripts for initial `ADMIN` user and sample events/ticket tiers.
