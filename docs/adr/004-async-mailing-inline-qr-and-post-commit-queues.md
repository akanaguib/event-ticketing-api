# ADR 004: Post-Commit BullMQ Mail Queue, Deterministic Job IDs & Decoupled QR Generation

- **Status:** Accepted
- **Date:** 2026-12-04
- **Related Files:** `src/mail/mail.module.ts`, `src/mail/mail.service.ts`, `src/mail/mail.processor.ts`, `src/bookings/utils/ticket-qr.util.ts`, `src/mail/templates/*`

## Context (المشكلة)

Sending confirmation emails with QR ticket attachments and cancellation/refund receipts synchronously inside HTTP or webhook handlers couples response latency and availability to SMTP server health—and doing so inside DB transactions risks sending emails for rolled-back transactions. Furthermore, `BookingsModule` needs `MailModule` to enqueue cancellation emails while confirmation emails need HMAC-signed QR PNG buffers, creating a potential circular dependency (`BookingsModule <-> MailModule`). Finally, if an unpaid cancellation email and a subsequent Layer 2 auto-refund email shared the same BullMQ `jobId`, BullMQ deduplication would drop the refund receipt.

## Decision (القرار)

1. **Dedicated BullMQ `mail` Queue Enqueued Strictly Post-Commit:**
   - All transactional emails (`send-booking-confirmation`, `send-booking-cancellation`) are enqueued to Redis via `MailService` only **after** `DataSource.transaction` commits, with `attempts: 3`, exponential backoff (`5000ms`), `removeOnComplete: true`, and `removeOnFail: false`.
2. **Module Decoupling via Pure QR Utilities:**
   - `MailModule` imports **only** `TypeOrmModule.forFeature([Booking])` and `BullModule.registerQueue({ name: 'mail' })`. It does **not** import `BookingsModule`.
   - HMAC-SHA256 signing (`signTicketCode`) and PNG generation (`generateQrBuffer`) live as pure functions in `src/bookings/utils/ticket-qr.util.ts`, allowing `MailProcessor` to generate inline `cid:ticket-qr` PNG attachments directly using `ConfigService` (`QR_SIGNING_SECRET`).
3. **Distinct Deterministic `jobId`s:**
   - Confirmation: `booking-confirmation-${bookingId}`.
   - Unpaid cancellation notice (`isRefunded` falsy): `booking-cancellation-${bookingId}`.
   - Refund receipt (`isRefunded: true`): `booking-refund-${bookingId}`.
   - Using separate `jobId` prefixes guarantees idempotency within each notification type while ensuring a prior unpaid cancellation notice never deduplicates/blocks a later Layer 2 auto-refund receipt.
4. **Worker Eligibility & Preserved `ticketCode`:**
   - `MailProcessor.handleCancellationEmail` accepts bookings with `status === CANCELLED` or (`status === EXPIRED && paymentStatus === REFUNDED`), deriving `isRefunded = booking.paymentStatus === PaymentStatus.REFUNDED` to render either the unpaid cancellation notice or the full refund receipt (`totalAmount`, `stripeRefundId`, `refundedAt`).
   - `Booking.ticketCode` is intentionally preserved on `CANCELLED` and `EXPIRED` rows for audit and email reference, while `GET /api/bookings/:id/qr` and `POST /api/bookings/check-in` strictly require `status === CONFIRMED`.

## Alternatives Rejected

- **Sending Emails Synchronously in Controllers/Webhooks:** Slows Stripe webhook responses (risking webhook timeouts/retries) and loses emails on transient SMTP outages.
- **`forwardRef(() => BookingsModule)` inside `MailModule`:** Introduces brittle circular module coupling solely to call two helper methods.
- **Single `booking-cancellation-${bookingId}` `jobId` for Both Cancel and Refund:** Causes BullMQ to ignore a Layer 2 auto-refund receipt whenever an unpaid cancellation job with the same ID was previously queued/retained.
- **Clearing `ticketCode` on Cancellation:** Breaks email reference codes and historical audit trails without security benefit, because QR issuance and check-in already enforce `status === CONFIRMED`.

## Consequences (النتيجة)

- **Positive:** Zero circular NestJS module dependencies; fast webhook/API responses with automatic SMTP retry; guaranteed delivery of refund receipts after Layer 2 race conditions; XSS-safe HTML templates (`escapeHtml` + UTC `formatEventDate`).
- **Negative / Trade-offs:** Email delivery is eventually consistent (asynchronous via Redis worker) and requires monitoring failed jobs (`removeOnFail: false`) in production.
