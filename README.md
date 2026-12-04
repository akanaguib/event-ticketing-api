# Event Ticketing & Booking API (`v1.1.0`)

A production-ready backend API for an event ticketing and reservation platform built with **NestJS 12**, **PostgreSQL 16 (TypeORM)**, **Redis 7 (BullMQ)**, **Stripe**, and **Nodemailer**. Engineered to prevent ticket overselling under high concurrency, expire unpaid reservations automatically, handle payment/cancellation race conditions cleanly, and deliver signed QR tickets via asynchronous email queues.

---

## Key Features

- **Authentication & Session Security:** Short-lived JWT access tokens paired with HTTP-only `refresh_token` cookie rotation (`SameSite=Strict`, SHA-256 hashed in PostgreSQL) with automatic reuse detection and session revocation, plus **Google OAuth 2.0** account linking.
- **Role-Based Access Control (RBAC):** Fine-grained route and ownership enforcement across `USER`, `ORGANIZER`, and `ADMIN` roles via `JwtAuthGuard` and `RolesGuard`.
- **Events & Ticket Tiers:** Full event lifecycle (`DRAFT`, `PUBLISHED`, `CANCELLED`, `COMPLETED`), multi-tier ticket pricing, and public search/filtering/pagination.
- **Overselling Prevention & Auto-Expiration:** Ticket reservations (`POST /api/bookings`) run inside PostgreSQL transactions using row-level pessimistic locking (`SELECT ... FOR UPDATE` via TypeORM `pessimistic_write`) on `TicketTier`, backed by 10-minute delayed **BullMQ** `expire-booking` jobs in Redis to release unpaid inventory.
- **Stripe Payments, Webhooks & Two-Layer Refund Defense:**
  - `PaymentIntent` creation and active-intent reuse (`POST /api/payments/create-intent`).
  - Raw-body `stripe-signature` verified webhook handler (`POST /api/payments/webhook`) for `payment_intent.succeeded`, `payment_intent.payment_failed`, and `charge.refunded`.
  - Canonical `PATCH /api/bookings/:id/cancel` endpoint supporting unpaid (`PENDING`) cancellations and paid (`CONFIRMED`) full Stripe refunds with deterministic idempotency keys outside DB transactions, strict `checkedInAt` guard for all roles, and `ADMIN`/`ORGANIZER` `startDate` override.
  - Two-layer race-condition defense: **Layer 1** cancels/inspects pending `PaymentIntent`s on cancel (falling through to refund if already succeeded), and **Layer 2** automatically refunds late `payment_intent.succeeded` webhooks arriving on `CANCELLED`/`EXPIRED` bookings without double-restoring inventory.
- **Asynchronous Mailing & Inline QR Tickets:** Post-commit **BullMQ** `mail` queue sending HTML/plaintext confirmation emails with inline HMAC-SHA256 QR PNG attachments (`cid:ticket-qr`) and dual-mode cancellation/refund receipts (captured in **Mailpit** locally) using separate deterministic `jobId`s.
- **QR Ticket Retrieval & Venue Check-In:** Constant-time HMAC-SHA256 token verification (`QR_SIGNING_SECRET`) via `GET /api/bookings/:id/qr` and `POST /api/bookings/check-in` (`ORGANIZER`/`ADMIN`).
- **Standardized API Contract & Hardening:** Global `/api` prefix, `TransformInterceptor` (`{ success, statusCode, data, meta?, timestamp }`), `AllExceptionsFilter`, strict `ValidationPipe`, `helmet`, `cookie-parser`, CORS, and `ThrottlerGuard`.

---

## Tech Stack & Requirements

- **Runtime:** Node.js **24+** (required by Jest 30 for native `require(esm)` loading of NestJS 12 ESM dependencies)
- **Framework:** NestJS 12 (TypeScript)
- **Database & ORM:** PostgreSQL 16, TypeORM (`autoLoadEntities: true`, `synchronize: NODE_ENV !== 'production'`)
- **Queue & Cache:** Redis 7, BullMQ (`bookings` and `mail` queues)
- **Payments:** Stripe SDK (`PaymentIntents`, `Refunds`, Webhooks)
- **Mail & QR Tickets:** `nodemailer` (SMTP / Mailpit in development), `qrcode`, Node `crypto` HMAC-SHA256
- **Validation, Security & Docs:** `class-validator`, `class-transformer`, `helmet`, `cookie-parser`, `@nestjs/throttler`, Swagger / OpenAPI (`/api/docs`)
- **Linting & Testing:** `oxlint`, Jest 30, Supertest
- **Infrastructure:** Docker & Docker Compose

---

## Documentation & Architecture

- **[System Architecture (`docs/architecture.md`)](docs/architecture.md):** Visual Mermaid diagrams (system/module dependencies, booking/payment/check-in state machine, payment and two-layer refund sequence flows), complete API endpoint reference, and PostgreSQL ER schema.
- **[Architecture Decision Records (`docs/adr/`)](docs/adr/README.md):** Numbered ADRs (`001`–`005`) explaining database locking, JWT rotation/RBAC, Stripe concurrency defense, async mailing/QR decoupling, and the API envelope/testing pyramid.
- **[Changelog (`CHANGELOG.md`)](CHANGELOG.md):** Release history across `v1.0.0` and `v1.1.0`.
- **[Agent & Engineering Guide (`AGENTS.md`)](AGENTS.md):** Architectural invariants, module rules, and verification guide.

---

## Quick Start

### 1. Clone & Install (Node.js 24+)

```bash
git clone https://github.com/akanaguib/event-ticketing-api.git
cd event-ticketing-api
npm install
```

### 2. Configure Environment Variables

Copy `.env.example` to `.env` (and create `.env.test` for running integration and E2E tests against a dedicated test database/Redis DB):

```bash
cp .env.example .env
```

Key variable groups in [`.env.example`](.env.example):
- **App:** `PORT`, `NODE_ENV`
- **Database & Redis:** `DB_HOST`, `DB_PORT`, `DB_USERNAME`, `DB_PASSWORD`, `DB_NAME`, `REDIS_HOST`, `REDIS_PORT`, `REDIS_DB`
- **Auth & OAuth:** `JWT_ACCESS_SECRET`, `JWT_ACCESS_EXPIRES_IN`, `JWT_ACCESS_TTL`, `JWT_REFRESH_SECRET`, `JWT_REFRESH_EXPIRES_IN`, `JWT_REFRESH_TTL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_CALLBACK_URL`
- **Stripe & QR Signing:** `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `QR_SIGNING_SECRET`
- **Mail (SMTP / Mailpit):** `MAIL_HOST`, `MAIL_PORT`, `MAILPIT_UI_PORT`, `MAIL_SECURE`, `MAIL_USER`, `MAIL_PASS`, `MAIL_FROM`

### 3. Start Infrastructure Services (Docker Compose)

[`docker-compose.yml`](docker-compose.yml) provisions PostgreSQL 16, Redis 7, and Mailpit:

```bash
docker compose up -d
```

- **PostgreSQL 16:** `localhost:5432`
- **Redis 7:** `localhost:6379`
- **Mailpit SMTP / Web UI:** `localhost:1025` (SMTP) and `http://localhost:8025` (Web inbox for local confirmation & cancellation/refund emails)

### 4. Run the Application

```bash
# Development (watch mode)
npm run start:dev

# Production build & run
npm run build
npm run start:prod
```

- **API Base URL:** `http://localhost:3000/api`
- **Swagger / OpenAPI Docs:** `http://localhost:3000/api/docs`

*(Optional)* Forward Stripe webhook events locally using the Stripe CLI:

```bash
stripe listen --forward-to localhost:3000/api/payments/webhook
```

---

## Verification, Linting & Tests

Ensure **Node.js 24+** is active (e.g., `fnm use 24`). Integration and E2E suites require PostgreSQL and Redis running with `.env.test` configured.

```bash
# Static analysis (oxlint)
npm run lint

# TypeScript build
npm run build

# Unit tests (11 suites, 90 tests)
npm test

# Integration tests (PostgreSQL pessimistic locking + Redis BullMQ, 1 suite, 5 tests)
npm run test:int

# End-to-end HTTP tests (full API envelope & lifecycle, 1 suite, 3 tests)
npm run test:e2e
```

---

## Project Structure

```text
.
├── .github/workflows/ci.yml      # GitHub Actions CI (Node 24, Postgres 16, Redis 7)
├── docs/
│   ├── architecture.md           # System diagrams, API endpoints & ER schema
│   └── adr/                      # Architecture Decision Records (001–005 + README)
├── src/
│   ├── auth/                     # JWT rotation, Google OAuth 2.0, guards & strategies
│   ├── bookings/                 # Reservations, 10m BullMQ expiration, QR & check-in
│   │   └── utils/                # Pure HMAC-SHA256 signing & QR PNG utilities
│   ├── common/                   # Envelope interceptor, exception filter, enums, Swagger
│   ├── config/                   # TypeORM PostgreSQL configuration
│   ├── events/                   # Event & TicketTier management, filtering & publishing
│   ├── mail/                     # BullMQ mail queue, worker & HTML/text templates
│   │   └── templates/            # Confirmation (inline QR) & cancellation/refund builders
│   ├── payments/                 # Stripe PaymentIntents, refunds & webhook handler
│   ├── users/                    # User entity & profile management
│   ├── app.module.ts             # Root NestJS module wiring
│   ├── app.setup.ts              # Shared app middleware, CORS, pipes & filters
│   └── main.ts                   # Bootstrap & Swagger setup (/api/docs)
├── test/
│   ├── bookings.int-spec.ts      # PostgreSQL + Redis integration tests
│   └── app.e2e-spec.ts           # Full HTTP E2E tests
├── AGENTS.md                     # Engineering rules & agent onboarding guide
├── CHANGELOG.md                  # Release history (v1.0.0 & v1.1.0)
├── docker-compose.yml            # Local Postgres, Redis & Mailpit stack
└── .env.example                  # Documented environment variable template
```
