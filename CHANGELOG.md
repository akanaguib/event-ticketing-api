# Changelog

All notable changes to the **Event Ticketing & Booking API** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [v1.1.0] - 2026-12-04

### Added
- **HMAC-Signed QR Tickets & Venue Check-In (`BookingsModule`):**
  - Pure HMAC-SHA256 QR utility (`src/bookings/utils/ticket-qr.util.ts`) with `signTicketCode`, constant-time `verifyQrToken` (`timingSafeEqual`), `generateQrDataUrl`, and `generateQrBuffer` (`qrcode`).
  - `GET /api/bookings/:id/qr` endpoint returning `{ bookingId, ticketCode, qrToken, qrCodeDataUrl, checkedInAt }` strictly for `CONFIRMED` bookings (owner or `ADMIN`).
  - `POST /api/bookings/check-in` endpoint (`ORGANIZER` owning the event or `ADMIN`) accepting `CheckInBookingDto` (`qrToken`), verifying signature, event status (`PUBLISHED`), event end time (`endDate`), booking status (`CONFIRMED`), and duplicate check-ins (`409 ConflictException`) inside a `pessimistic_write` transaction.
  - Added `checkedInAt` (`timestamptz`, nullable) and `checkedInBy` (`uuid`, nullable) columns on `Booking`.
  - Added `QR_SIGNING_SECRET` to `.env.example` and `.github/workflows/ci.yml`.
- **Asynchronous Transactional Mailing (`MailModule`):**
  - Added `MailModule`, `MailService`, and `MailProcessor` backed by BullMQ (`mail` queue) and `nodemailer` SMTP transport (`attempts: 3`, exponential backoff `5000ms`, `removeOnComplete: true`, `removeOnFail: false`).
  - Added HTML + plaintext email builders with shared `escapeHtml` and UTC `formatEventDate` helpers (`src/mail/templates/template.utils.ts`):
    - `booking-confirmation.template.ts`: Confirmation email with inline PNG QR attachment (`cid:ticket-qr`) and manual `ticketCode` fallback.
    - `booking-cancellation.template.ts`: Dual-mode cancellation template supporting unpaid reservation notices (`isRefunded: false`) and full refund receipts (`isRefunded: true`, displaying refund amount, `stripeRefundId`, and `refundedAt`).
  - Added `mailpit` (`axllent/mailpit:latest`) service to `docker-compose.yml` and `MAIL_*` variables to `.env.example` and `.github/workflows/ci.yml`.
- **Unified Cancellation, Full Stripe Refunds & Race-Condition Defense (`BookingsService` & `PaymentsService`):**
  - Added nullable payment/refund/cancellation audit columns on `Booking`: `paymentStatus` (`PaymentStatus`), `stripeRefundId`, `cancelledAt`, `cancelledBy`, and `refundedAt`.
  - Extended `PATCH /api/bookings/:id/cancel` as the single canonical endpoint for both unpaid (`PENDING`) cancellations and paid (`CONFIRMED`) full Stripe refunds, supporting booking owners, `ADMIN`, and the event's `ORGANIZER`.
  - Enforced `checkedInAt` cancellation block across all roles and `event.startDate` cutoff for regular booking owners (allowing `ADMIN` and the event's `ORGANIZER` to bypass `startDate`).
  - Added `PaymentsService.cancelPaymentIntent` and `PaymentsService.createRefund` executing outside `DataSource.transaction` with deterministic Stripe idempotency keys (`refund-${booking.id}`, `auto-refund-${booking.id}`) and `502 BadGatewayException` error mapping.
  - Added Layer 1 defense (`PENDING` cancel checks/cancels existing `stripePaymentIntentId` and falls through to refund if Stripe reports `already_succeeded`) and Layer 2 defense (late `payment_intent.succeeded` webhook arriving for `CANCELLED` or `EXPIRED` bookings triggers an automatic idempotent refund, backfills refund metadata without touching `TicketTier.availableQuantity`, and enqueues the refund email).
  - Added `charge.refunded` webhook reconciliation (`PaymentsService.handleChargeRefunded`) handling full refunds on `CONFIRMED` bookings, metadata-only backfills on `CANCELLED`/`EXPIRED` bookings, and warning-only no-ops on partial/incomplete refunds.
- **Test Suites & Living Documentation:**
  - Added unit test suites `ticket-qr.util.spec.ts`, `mail.service.spec.ts`, `mail.processor.spec.ts`, and expanded `bookings.service.spec.ts` and `payments.service.spec.ts` (bringing unit tests to 11 suites / 90 tests).
  - Updated `test/bookings.int-spec.ts` to wire `MailModule` and `PaymentsModule` alongside PostgreSQL and Redis.
  - Added `AGENTS.md`, `docs/architecture.md` (visual Mermaid diagrams, endpoint reference, and PostgreSQL schema), and `docs/adr/` (`README.md` index plus ADRs `001`–`005`).

### Changed
- Decoupled `MailModule` from `BookingsModule` (eliminating circular dependencies): `MailModule` imports only `TypeOrmModule.forFeature([Booking])` and BullMQ `mail` queue; `MailProcessor` generates QR tokens and PNG buffers directly via `ticket-qr.util.ts` + `ConfigService`.
- Separated deterministic BullMQ mail `jobId`s (`booking-confirmation-${bookingId}`, `booking-cancellation-${bookingId}`, `booking-refund-${bookingId}`) so an unpaid cancellation notice never blocks a subsequent Layer 2 auto-refund receipt.
- Allowed `MailProcessor.handleCancellationEmail` to process `send-booking-cancellation` for both `CANCELLED` bookings and `EXPIRED` bookings with `paymentStatus === PaymentStatus.REFUNDED`.
- Preserved `Booking.ticketCode` across `CANCELLED` and `EXPIRED` states for audit and email reference while keeping QR retrieval and check-in strictly gated by `status === BookingStatus.CONFIRMED`.
- Updated `PaymentsService.confirmBookingPayment` to enqueue confirmation/refund emails strictly post-commit and record `paymentStatus = PaymentStatus.SUCCEEDED`.

### Fixed
- Prevented race conditions between `PENDING` booking cancellation/expiration and late Stripe `payment_intent.succeeded` webhooks via in-transaction `pessimistic_write` re-validation (`409 ConflictException` fallback) and two-layer Stripe cancellation/auto-refund handling.
- Prevented double-restoration of `TicketTier.availableQuantity` when `charge.refunded` or Layer 2 late `payment_intent.succeeded` webhooks arrive for already `CANCELLED` or `EXPIRED` bookings.

## [v1.0.0] - 2026-11-24

### Added
- **Project Bootstrap & Infrastructure:**
  - NestJS 12 TypeScript API with `ConfigModule` (`.env` / `.env.test`), PostgreSQL 16 + TypeORM (`autoLoadEntities: true`, `synchronize: NODE_ENV !== 'production'`), and Redis 7 + BullMQ.
  - `docker-compose.yml` for local PostgreSQL and Redis containers.
  - `src/app.setup.ts` (`configureApp`) configuring global `/api` prefix, `helmet`, `cookie-parser`, CORS (`credentials: true`), and global `ValidationPipe` (`whitelist: true`, `forbidNonWhitelisted: true`, `transform: true`).
  - Global rate limiting via `@nestjs/throttler` (`ThrottlerGuard`, skipped when `NODE_ENV=test`).
  - Health endpoint (`GET /api`) and Swagger UI (`/api/docs`) with `ApiStandardResponse`, `ApiStandardErrorResponse`, `PaginationMetaDto`, and `ApiErrorResponseDto`.
- **Users & Authentication (`UsersModule`, `AuthModule`):**
  - `User` entity (`USER`, `ORGANIZER`, `ADMIN` roles) with `bcrypt` password hashing (cost 12), `googleId`, and `select: false` protection on `password` and `hashedRefreshToken`.
  - Endpoints: `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/refresh`, `POST /api/auth/logout`, `GET /api/auth/google`, `GET /api/auth/google/callback`, `GET /api/users/me`, `PATCH /api/users/me`, and `GET /api/users/:id` (`ADMIN` only).
  - Short-lived JWT access tokens + HTTP-only `refresh_token` cookie rotation (`SameSite=Strict`, `path=/api/auth`, SHA-256 hash stored in DB) with token-reuse detection (`403 ForbiddenException` + session revocation).
  - `JwtAuthGuard`, `JwtRefreshGuard`, `GoogleAuthGuard`, `RolesGuard`, `@CurrentUser()`, and `@Roles()`.
- **Events & Ticket Tiers (`EventsModule`):**
  - `Event` (`DRAFT`, `PUBLISHED`, `CANCELLED`, `COMPLETED`) and `TicketTier` entities (`decimal(10,2)` price transformer, `totalQuantity`, `availableQuantity`).
  - Endpoints: `POST /api/events`, `GET /api/events` (public search/city/category/date filtering & pagination), `GET /api/events/my-events`, `GET /api/events/:id`, `PATCH /api/events/:id`, `PATCH /api/events/:id/publish`, `PATCH /api/events/:id/cancel`, and `POST /api/events/:id/tiers` with organizer ownership / `ADMIN` enforcement.
- **Bookings & Automated Expiration (`BookingsModule`):**
  - `Booking` entity (`PENDING`, `CONFIRMED`, `CANCELLED`, `EXPIRED`) with unique `TKT-...` code and 10-minute `expiresAt` timestamp.
  - `POST /api/bookings` using `DataSource.transaction` + `pessimistic_write` (`SELECT ... FOR UPDATE`) lock on `TicketTier` to prevent overselling, followed by post-commit scheduling of a 10-minute delayed `expire-booking` BullMQ job.
  - `BookingsProcessor` worker on `bookings` queue releasing `TicketTier.availableQuantity` and transitioning expired `PENDING` reservations to `EXPIRED`.
  - Endpoints: `GET /api/bookings/my-bookings` (filtered & paginated), `GET /api/bookings/event/:eventId` (Event Owner/`ADMIN`), `GET /api/bookings/:id`, and `PATCH /api/bookings/:id/cancel`.
- **Stripe Payments & Webhooks (`PaymentsModule`):**
  - `POST /api/payments/create-intent` creating (or reusing existing pending) Stripe `PaymentIntent`s for `PENDING`, unexpired bookings.
  - `POST /api/payments/webhook` (`rawBody: true`, `stripe-signature` verification) processing `payment_intent.succeeded` inside a `pessimistic_write` transaction with idempotency for duplicate deliveries.
- **API Contract, Quality & CI:**
  - Global `TransformInterceptor` (`{ success, statusCode, data, meta?, timestamp }`) and `AllExceptionsFilter` (`{ success: false, statusCode, message, errors?, path, timestamp }`).
  - `oxlint` (`oxlint.json`) and Jest 30 test suites: unit tests (`*.spec.ts`), PostgreSQL/Redis integration suite (`test/bookings.int-spec.ts`), and full HTTP E2E suite (`test/app.e2e-spec.ts`).
  - GitHub Actions workflow (`.github/workflows/ci.yml`) on `master` running Node.js 24 with PostgreSQL 16 and Redis 7 service containers.
