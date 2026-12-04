# ADR 001: Pessimistic Database Locking & 10-Minute BullMQ Reservation Expiration

- **Status:** Accepted
- **Date:** 2026-11-24
- **Related Files:** `src/bookings/bookings.service.ts`, `src/bookings/bookings.processor.ts`, `src/events/entities/ticket-tier.entity.ts`

## Context (المشكلة)

High-demand ticket drops create intense write contention on the same `TicketTier` row. If multiple users concurrently attempt to reserve the last remaining tickets, naive read-modify-write logic allows overselling (`availableQuantity < 0`). Additionally, users who initiate checkout but abandon payment would indefinitely lock ticket inventory unless unpaid reservations expire automatically.

## Decision (القرار)

1. **Row-Level Pessimistic Locking (`SELECT ... FOR UPDATE`):**
   - `BookingsService.create` executes inside `DataSource.transaction` and acquires a `pessimistic_write` lock on the target `TicketTier` row (`setLock('pessimistic_write')`) before validating availability and decrementing `availableQuantity`.
   - All subsequent mutations to `TicketTier.availableQuantity` or `Booking` lifecycle states (cancellation, expiration, webhook confirmation, check-in) also execute inside `DataSource.transaction` with `pessimistic_write` locks.
2. **10-Minute Delayed BullMQ Expiration Job:**
   - Immediately **after** the reservation transaction commits, `BookingsService.create` enqueues a delayed `expire-booking` job on the Redis-backed `bookings` BullMQ queue (`delay: 10 * 60 * 1000`, `removeOnComplete: true`, `removeOnFail: true`).
   - `BookingsProcessor` acquires `pessimistic_write` locks on both `Booking` and `TicketTier`. Only if `booking.status === BookingStatus.PENDING` does it restore `availableQuantity` and transition the booking to `BookingStatus.EXPIRED`.

## Alternatives Rejected

- **Optimistic Locking (`@VersionColumn`):** Under flash-sale contention, optimistic locking causes high retry churn and frequent `409 Conflict` failures for legitimate buyers when inventory is still available. Pessimistic row locks serialize concurrent reservations cleanly for the exact tier being purchased.
- **Database Polling Cron Job (e.g., `@Cron` every minute):** Periodic polling introduces unnecessary DB scan load and imprecise expiration delays, whereas Redis/BullMQ delayed jobs trigger per-booking expiration reliably across horizontally scaled workers.
- **Redis-Only Inventory Counters:** Splitting source-of-truth inventory between Redis and PostgreSQL introduces cache-database drift risks during crashes or partial failures.

## Consequences (النتيجة)

- **Positive:** Zero overselling under concurrent requests (verified in `test/bookings.int-spec.ts` with 5 concurrent reservations competing for 2 tickets); abandoned `PENDING` reservations automatically release inventory after 10 minutes without cron polling.
- **Negative / Trade-offs:** Concurrent requests for the *same* `TicketTier` serialize briefly on PostgreSQL row locks, and Redis must remain available alongside PostgreSQL for delayed expiration scheduling.
- **Mitigation:** Lock scope is kept minimal inside transactions (no external Stripe, SMTP, or queue calls inside DB transactions), preventing long-held locks.
