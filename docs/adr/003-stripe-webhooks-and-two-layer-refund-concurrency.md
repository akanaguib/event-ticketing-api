# ADR 003: Single-Table Booking Payment State, Unified Cancellation & Two-Layer Stripe Refund Defense

- **Status:** Accepted
- **Date:** 2026-12-04
- **Related Files:** `src/bookings/entities/booking.entity.ts`, `src/bookings/bookings.service.ts`, `src/payments/payments.service.ts`, `src/payments/payments.controller.ts`

## Context (المشكلة)

When integrating Stripe `PaymentIntents`, cancellations, and refunds into a concurrent reservation system, several failure modes arise:
1. Splitting payment/refund state across a separate `Payment` table creates extra joins and synchronization overhead for 1:1 booking-to-payment lifecycles.
2. Splitting unpaid (`PENDING`) cancellation and paid (`CONFIRMED`) refund into separate endpoints forces clients to guess payment state during race windows.
3. Executing Stripe HTTP calls inside PostgreSQL transactions holds row locks during unpredictable network I/O and risks committing partial state or double-charging/double-refunding on retries.
4. A user (or 10-minute expiration worker) can cancel/expire a `PENDING` booking at the exact millisecond Stripe captures payment and delivers `payment_intent.succeeded`, potentially stranding a paid booking in `CANCELLED`/`EXPIRED` without a refund—or letting a `charge.refunded` dashboard refund fall out of sync with ticket inventory.

## Decision (القرار)

1. **Single-Record Payment/Refund Model on `Booking`:**
   - Payment and refund fields (`stripePaymentIntentId`, `paymentStatus`, `stripeRefundId`, `cancelledAt`, `cancelledBy`, `refundedAt`) live directly on `Booking` as nullable columns (no separate `Payment` table).
2. **Single Canonical Endpoint (`PATCH /api/bookings/:id/cancel`):**
   - `BookingsService.cancel` handles both `PENDING` cancellations and `CONFIRMED` full Stripe refunds, restoring `TicketTier.availableQuantity` and enqueueing the appropriate email.
   - **Authorization & Policy (`assertCanCancelBooking`):** Allowed for booking owner, `ADMIN`, or the event's `ORGANIZER` (`event.organizerId === user.sub`). Already `CANCELLED`/`EXPIRED` bookings fail with `400`. `checkedInAt` blocks cancellation for **all roles** (including `ADMIN` and `ORGANIZER`) to prevent refunding already-used tickets. The `event.startDate` cutoff blocks regular owners after the event starts, while `ADMIN` and the event's `ORGANIZER` bypass `startDate` to support last-minute event cancellations/rainouts.
3. **External Stripe Calls Strictly Outside DB Transactions with Deterministic Idempotency Keys:**
   - `PaymentsService.cancelPaymentIntent` and `PaymentsService.createRefund` run **before** opening `DataSource.transaction`.
   - `createRefund` passes deterministic Stripe idempotency keys (`refund-${booking.id}` for manual cancel, `auto-refund-${booking.id}` for late webhooks). Any failed Stripe refund/cancel raises `502 BadGatewayException`, leaving PostgreSQL untouched.
   - Inside the subsequent `pessimistic_write` transaction, `assertCanCancelBooking` is re-evaluated; if a concurrent webhook moved the booking to `CONFIRMED` mid-flight without a `refundId`, the transaction throws `409 ConflictException` so the caller can safely retry.
4. **Two-Layer Race-Condition Defense & `charge.refunded` Reconciliation:**
   - **Layer 1 (On `PENDING` Cancel):** If `stripePaymentIntentId` is set, `cancelPaymentIntent` attempts `stripe.paymentIntents.cancel` and retrieves the intent on error; if Stripe reports `already_succeeded`, `BookingsService.cancel` falls through to `createRefund` (`refund-${booking.id}`).
   - **Layer 2 (Late `payment_intent.succeeded` Webhook):** If `confirmBookingPayment` locks a `Booking` already in `CANCELLED` or `EXPIRED` (and not yet `REFUNDED`), it records `stripePaymentIntentId` + `paymentStatus = SUCCEEDED`, commits, issues `createRefund` outside the transaction (`auto-refund-${booking.id}`), backfills `REFUNDED` metadata in a second locked transaction **without** modifying `TicketTier.availableQuantity`, and enqueues the refund email post-commit.
   - **`charge.refunded` Reconciliation (`handleChargeRefunded`):** Full refunds (`charge.refunded && charge.amount_refunded >= charge.amount`) on `CONFIRMED` bookings atomically cancel the booking, restore `TicketTier.availableQuantity`, record `REFUNDED` metadata (with `cancelledBy = null`), and enqueue the refund email. On already `CANCELLED`/`EXPIRED` bookings, it backfills missing refund metadata only (no double inventory restore or duplicate email). Partial/incomplete refunds (`!charge.refunded || charge.amount_refunded < charge.amount`) are logged as warnings and ignored.

## Alternatives Rejected

- **Separate `Payment` / `Refund` Entities:** Adds cross-table join and locking complexity for a strictly 1:1 booking-to-PaymentIntent model where Stripe already retains full ledger/attempt history.
- **Separate `/cancel` vs. `/refund` Endpoints:** Breaks down when a `PENDING` booking transitions to `CONFIRMED` concurrently during cancellation.
- **Calling Stripe Inside `DataSource.transaction`:** Holds PostgreSQL `FOR UPDATE` row locks across external HTTPS round-trips and cannot roll back an external Stripe charge/refund if the DB commit fails.
- **Cancelling Tickets on Partial Refunds:** Partial goodwill refunds (e.g., partial fee adjustment from Stripe Dashboard) should not invalidate valid attendee tickets or release inventory.

## Consequences (النتيجة)

- **Positive:** Eliminates orphaned captured payments during `PENDING` cancel/expire vs. webhook races; guarantees idempotent Stripe refunds and DB state; ensures PostgreSQL transactions stay fast and lock-safe; keeps Stripe Dashboard full refunds synchronized with inventory.
- **Negative / Trade-offs:** Requires careful orchestration between pre-transaction Stripe checks and in-transaction `pessimistic_write` re-validation (`409 ConflictException` retry semantics in edge races), and assumes one `PaymentIntent` + full refund model per booking (partial refunds are intentionally unsupported).
