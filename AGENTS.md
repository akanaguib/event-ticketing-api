# AGENTS.md — Event Ticketing & Booking API

## 1. Tech Stack & Architecture
- **Framework:** NestJS (TypeScript)
- **Database & ORM:** PostgreSQL 16 + TypeORM (`src/config/database.config.ts`)
- **Queue & Cache:** Redis 7 + BullMQ
- **Payments:** Stripe (`PaymentIntents` & signature-verified Webhooks)
- **Validation & Docs:** `class-validator`, `class-transformer`, Swagger (`/docs`)
- **Linter & Testing:** `oxlint` (`oxlint.json`), Jest (Unit `*.spec.ts`, Integration `test/*.int-spec.ts`, E2E `test/*.e2e-spec.ts`)

## 2. Core Project Structure
- `src/auth/`: JWT access/refresh token rotation (HTTP-only cookies), Google OAuth 2.0, `JwtAuthGuard`, `RolesGuard`.
- `src/users/`: User entity & profile management (`USER`, `ORGANIZER`, `ADMIN` roles).
- `src/events/`: `Event` and `TicketTier` entities, filtering, and CRUD endpoints.
- `src/bookings/`: Reservation lifecycle (`PENDING` -> `CONFIRMED` | `EXPIRED` | `CANCELLED`), `BookingsProcessor` (BullMQ 10-min expiration worker).
- `src/payments/`: Stripe `PaymentIntent` creation and idempotent Webhook handler.
- `src/common/`: Global `TransformInterceptor`, `AllExceptionsFilter`, `@CurrentUser()`, `@Roles()`, Swagger response decorators, shared enums.

## 3. Non-Negotiable Engineering Rules
1. **Database Schema:** TypeORM uses `autoLoadEntities: true` and `synchronize: NODE_ENV !== 'production'` in `src/config/database.config.ts`. Keep entity changes backward-compatible and provide sensible defaults or `nullable: true` for new columns.
2. **Concurrency & Inventory:** Any modification to `TicketTier` inventory MUST run inside `dataSource.transaction` using row-level pessimistic locking (`lock: { mode: 'pessimistic_write' }`).
3. **No External I/O Inside Transactions:** NEVER call Stripe, SMTP/Mail, or file system writes inside a database `transaction` block. Commit first, then execute external calls or enqueue a BullMQ job.
4. **Background Jobs:** Asynchronous tasks (reservation expiration, sending confirmation emails with QR codes) MUST be offloaded to BullMQ queues backed by Redis.
5. **Input Validation & Sanitization:** All incoming payloads MUST use strict DTOs with `class-validator` and `class-transformer` trimming/sanitization. Never bypass the global `ValidationPipe`.
6. **Response Envelope:** Rely on the global `TransformInterceptor` and `AllExceptionsFilter` in `src/common/`. Do not wrap controller responses manually in `{ data, statusCode }` objects.
7. **Testing & Linting:** Any new feature or service modification must include corresponding unit tests (`*.spec.ts`) and pass `npx oxlint` and `npm test`.

## 4. Upcoming Roadmap (Current Scope)
- **Mailing & Ticket QR:** Add `MailModule` (`nodemailer` + `qrcode`) integrated with a BullMQ queue to generate a ticket QR code and send booking confirmation emails after Stripe webhook confirmation, plus a check-in verification endpoint for `ORGANIZER`.
- **Local File Uploads:** Add `StorageModule` using local disk storage (`uploads/`) served statically, supporting image validation (MIME type & file size limits) for event banner uploads (`ORGANIZER` role).
- **Seeding:** Add idempotent database seed scripts for initial `ADMIN` and sample events/tiers.