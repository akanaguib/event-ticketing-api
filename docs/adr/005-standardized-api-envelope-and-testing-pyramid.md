# ADR 005: Standardized API Response/Error Envelope, Oxlint & Three-Tier Testing Pyramid

- **Status:** Accepted
- **Date:** 2026-11-24
- **Related Files:** `src/app.setup.ts`, `src/common/interceptors/transform.interceptor.ts`, `src/common/filters/all-exceptions.filter.ts`, `src/common/swagger/api-response.decorator.ts`, `.github/workflows/ci.yml`

## Context (المشكلة)

Without a shared HTTP contract, controllers drift toward inconsistent response shapes, ad-hoc error payloads, and missing Swagger documentation for wrapped payloads. Additionally, pure unit tests with mocked repositories cannot prove PostgreSQL `FOR UPDATE` locking or Redis BullMQ delayed jobs actually behave correctly at runtime—especially on NestJS 12, whose ESM packages require Node.js 24+ native `require(esm)` support in Jest 30.

## Decision (القرار)

1. **Global Response & Exception Envelope (`configureApp` in `src/app.setup.ts`):**
   - `TransformInterceptor` wraps every controller return value into `{ success: true, statusCode, data, timestamp }` (hoisting `{ data, meta }` into `{ success: true, statusCode, data, meta, timestamp }` for paginated endpoints).
   - `AllExceptionsFilter` catches all errors and emits `{ success: false, statusCode, message, errors?, path, timestamp }`, mapping `class-validator` error arrays onto `errors` with `message: 'Validation failed'`.
   - `ApiStandardResponse` and `ApiStandardErrorResponse` mirror this exact envelope in Swagger (`/api/docs`).
   - Shared `configureApp(app)` wires the `/api` prefix, `helmet`, `cookie-parser`, CORS, global `ValidationPipe`, interceptor, and filter identically for both production (`src/main.ts`) and E2E tests (`test/app.e2e-spec.ts`).
2. **Fast Static Analysis with `oxlint`:**
   - `npm run lint` executes `oxlint src/ test/` using `oxlint.json` (`@typescript-eslint/no-floating-promises: warn`, `no-explicit-any: off`) for sub-100ms lint feedback.
3. **Three-Tier Testing Pyramid on Node.js 24:**
   - **Unit (`*.spec.ts`, 11 suites / 90 tests):** Fast isolated tests for services, processors, guards, filters, interceptors, and HMAC QR utilities.
   - **Integration (`test/bookings.int-spec.ts`, 5 tests):** Runs against real PostgreSQL 16 and Redis 7 (`.env.test`) to verify `pessimistic_write` concurrency, BullMQ delayed job scheduling, expiration processing, cancellation, and pagination.
   - **E2E (`test/app.e2e-spec.ts`, 3 tests):** Boots the full HTTP pipeline via `configureApp` and `supertest` to verify standardized envelopes and the end-to-end auth -> RBAC -> event -> publish -> booking -> cancel -> logout journey.
   - CI (`.github/workflows/ci.yml`) pins **Node.js 24** with PostgreSQL 16 and Redis 7 service containers.

## Alternatives Rejected

- **Manual Envelope Wrapping Inside Each Controller:** Repetitive, error-prone, and easily broken when exceptions are thrown from guards or pipes.
- **Mock-Only Test Suite (No Real PostgreSQL/Redis Integration Tests):** Cannot catch SQL locking bugs, TypeORM query builder/lock syntax issues, or BullMQ serialization/delay behavior.
- **SQLite In-Memory DB for Integration Tests:** Does not support PostgreSQL `enum` types, `timestamptz`, or `SELECT ... FOR UPDATE` pessimistic locking semantics accurately.

## Consequences (النتيجة)

- **Positive:** Uniform client contract across all endpoints and Swagger schemas; zero test-vs-production app bootstrap drift (`configureApp`); real concurrency verification against PostgreSQL and Redis in CI.
- **Negative / Trade-offs:** Local Jest execution requires **Node.js 24+** (`require(esm)` for NestJS 12 packages), and integration/E2E suites require running PostgreSQL 16 and Redis 7 instances configured via `.env.test`.
