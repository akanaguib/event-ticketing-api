# Changelog

All notable changes to the **Event Ticketing & Booking API** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [v1.0.0] - 2026-12-04

Initial production-ready baseline release of the **Event Ticketing & Booking API**.

### Added
- **Project Bootstrap & Infrastructure:**
  - NestJS 12 TypeScript API with `ConfigModule` (`.env` / `.env.test`), PostgreSQL 16 + TypeORM (`autoLoadEntities: true`, `synchronize: NODE_ENV !== 'production'`), and Redis 7 + BullMQ (`bookings` and `mail` queues).
  - `docker-compose.yml` for local PostgreSQL 16, Redis 7, and Mailpit (`axllent/mailpit:latest`) containers.
  - `src/app.setup.ts` (`configureApp`) configuring global `/api` prefix, `helmet`, `cookie-parser`, CORS (`credentials: true`), and global `ValidationPipe` (`whitelist: true`, `forbidNonWhitelisted: true`, `transform: true`).
  - Global rate limiting via `@nestjs/throttler` (`ThrottlerGuard`, skipped when `NODE_ENV=test`).
  - Health endpoint (`GET /api`) and Swagger UI (`/api/docs`) with `ApiStandardResponse`, `ApiStandardErrorResponse`, `PaginationMetaDto`, and `ApiErrorResponseDto`.
  - Documented all environment variables in `.env.example` (Database, Redis, JWT, Google OAuth, Stripe, `QR_SIGNING_SECRET`, and `MAIL_*`).
- **Users & Authentication (`UsersModule`, `AuthModule`):**
  - `User` entity (`USER`, `ORGANIZER`, `ADMIN` roles) with `bcrypt` password hashing (cost 12), `googleId`, and `select: false` protection on `password` and `hashedRefreshToken`.
  - Endpoints: `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/refresh`, `POST /api/auth/logout`, `GET /api/auth/google`, `GET /api/auth/google/callback`, `GET /api/users/me`, `PATCH /api/users/me`, and `GET /api/users/:id` (`ADMIN` only).
  - Short-lived JWT access tokens + HTTP-only `refresh_token` cookie rotation (`SameSite=Strict`, `path=/api/auth`, SHA-256 hash stored in DB) with token-reuse detection (`403 ForbiddenException` + session revocation).
  - `JwtAuthGuard`, `JwtRefreshGuard`, `GoogleAuthGuard`, `RolesGuard`, `@CurrentUser()`, and `@Roles()`.
- **Events & Ticket Tiers (`EventsModule`):**
  - `Event` (`DRAFT`, `PUBLISHED`, `CANCELLED`, `COMPLETED`) and `TicketTier` entities (`decimal(10,2)` price transformer, `totalQuantity`, `availableQuantity`).
  - Endpoints: `POST /api/events`, `GET /api/events` (public search/city/category/date filtering & pagination), `GET /api/events/my-events`, `GET /api/events/:id`, `PATCH /api/events/:id`, `PATCH /api/events/:id/publish`, `PATCH /api/events/:id/cancel`, and `POST /api/events/:id/tiers` with organizer ownership / `ADMIN` enforcement.
- **Bookings, Automated Expiration & QR Check-In (`BookingsModule`):**
  - `Booking` entity (`PENDING`, `CONFIRMED`, `CANCELLED`, `EXPIRED`) with unique `TKT-...` code, 10-minute `expiresAt` timestamp, single-record payment/refund columns (`stripePaymentIntentId`, `paymentStatus`, `stripeRefundId`, `refundedAt`), cancellation audit columns (`cancelledAt`, `cancelledBy`), and check-in audit columns (`checkedInAt`, `checkedInBy`).
  - `POST /api/bookings` using `DataSource.transaction` + `pessimistic_write` (`SELECT ... FOR UPDATE`) lock on `TicketTier` to prevent overselling, followed by post-commit scheduling of a 10-minute delayed `expire-booking` BullMQ job.
  - `BookingsProcessor` worker on `bookings` queue releasing `TicketTier.availableQuantity` and transitioning expired `PENDING` reservations to `EXPIRED`.
  - Pure HMAC-SHA256 QR utility (`src/bookings/utils/ticket-qr.util.ts`) with `signTicketCode`, constant-time `verifyQrToken` (`timingSafeEqual`), `generateQrDataUrl`, and `generateQrBuffer` (`qrcode`).
  - `GET /api/bookings/my-bookings` (filtered & paginated), `GET /api/bookings/event/:eventId` (Event Owner/`ADMIN`), `GET /api/bookings/:id`, `GET /api/bookings/:id/qr` (`CONFIRMED` bookings only), and `POST /api/bookings/check-in` (`ORGANIZER` owning event or `ADMIN`, verified inside a `pessimistic_write` transaction).
- **Stripe Payments, Unified Cancellation & Two-Layer Refund Defense (`PaymentsModule` & `BookingsService`):**
  - `POST /api/payments/create-intent` creating (or reusing existing active) Stripe `PaymentIntent`s for `PENDING`, unexpired bookings.
  - `POST /api/payments/webhook` (`rawBody: true`, `stripe-signature` verification) handling `payment_intent.succeeded`, `payment_intent.payment_failed`, and `charge.refunded`.
  - Canonical `PATCH /api/bookings/:id/cancel` endpoint handling both unpaid (`PENDING`) cancellations and paid (`CONFIRMED`) full Stripe refunds for booking owners, `ADMIN`, and the event's `ORGANIZER` (strictly blocking `checkedInAt` tickets across all roles and enforcing `event.startDate` cutoff for regular owners while allowing `ADMIN`/`ORGANIZER` bypass).
  - External Stripe calls (`cancelPaymentIntent`, `createRefund`) executed outside `DataSource.transaction` with deterministic idempotency keys (`refund-${booking.id}`, `auto-refund-${booking.id}`) and `502 BadGatewayException` error mapping.
  - Two-layer race-condition defense: Layer 1 (`PENDING` cancel checks/cancels `stripePaymentIntentId` and falls through to refund if Stripe reports `already_succeeded`) and Layer 2 (late `payment_intent.succeeded` arriving for `CANCELLED`/`EXPIRED` bookings triggers an automatic idempotent refund, backfills refund metadata without touching `TicketTier.availableQuantity`, and enqueues the refund email).
  - `charge.refunded` webhook reconciliation handling full refunds on `CONFIRMED` bookings, metadata-only backfills on `CANCELLED`/`EXPIRED` bookings, and warning-only no-ops on partial/incomplete refunds.
- **Asynchronous Transactional Mailing (`MailModule`):**
  - `MailModule`, `MailService`, and `MailProcessor` backed by BullMQ (`mail` queue) and `nodemailer` SMTP transport (`attempts: 3`, exponential backoff `5000ms`, `removeOnComplete: true`, `removeOnFail: false`), enqueued strictly post-commit.
  - Separate deterministic BullMQ `jobId`s (`booking-confirmation-${bookingId}`, `booking-cancellation-${bookingId}`, `booking-refund-${bookingId}`) so an unpaid cancellation notice never blocks a subsequent Layer 2 auto-refund receipt.
  - HTML + plaintext email templates (`booking-confirmation.template.ts` with inline `cid:ticket-qr` PNG attachment, dual-mode `booking-cancellation.template.ts` for unpaid cancellations vs. full refund receipts, and shared `escapeHtml`/`formatEventDate` helpers in `template.utils.ts`).
- **API Contract, Testing, CI & Living Documentation:**
  - Global `TransformInterceptor` (`{ success, statusCode, data, meta?, timestamp }`) and `AllExceptionsFilter` (`{ success: false, statusCode, message, errors?, path, timestamp }`).
  - `oxlint` (`oxlint.json`) and Jest 30 test suites: 11 unit test suites (90 tests in `src/**/*.spec.ts`), PostgreSQL/Redis integration suite (`test/bookings.int-spec.ts`, 5 tests), and full HTTP E2E suite (`test/app.e2e-spec.ts`, 3 tests).
  - GitHub Actions workflow (`.github/workflows/ci.yml`) on `master` running Node.js 24 with PostgreSQL 16 and Redis 7 service containers.
  - Living documentation suite: `AGENTS.md`, `CHANGELOG.md`, `docs/architecture.md` (with Mermaid diagrams, endpoint table, and schema overview), and `docs/adr/` (`README.md` + ADRs `001`–`005`).

### Changed
- Decoupled `MailModule` from `BookingsModule` (eliminating circular dependencies) by importing only `TypeOrmModule.forFeature([Booking])` and BullMQ `mail` queue and invoking pure QR utilities directly in `MailProcessor`.
- Preserved `Booking.ticketCode` across `CANCELLED` and `EXPIRED` states for audit and email reference while keeping QR retrieval and check-in strictly gated by `status === BookingStatus.CONFIRMED`.
- Allowed `MailProcessor.handleCancellationEmail` to process `send-booking-cancellation` for both `CANCELLED` bookings and `EXPIRED` bookings with `paymentStatus === PaymentStatus.REFUNDED`.

### Fixed
- Eliminated race conditions between `PENDING` booking cancellation/expiration and late Stripe `payment_intent.succeeded` webhooks via in-transaction `pessimistic_write` re-validation (`409 ConflictException` fallback) and two-layer Stripe cancellation/auto-refund handling.
- Prevented double-restoration of `TicketTier.availableQuantity` when `charge.refunded` or Layer 2 late `payment_intent.succeeded` webhooks arrive for already `CANCELLED` or `EXPIRED` bookings.
