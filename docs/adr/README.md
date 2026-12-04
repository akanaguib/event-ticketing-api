# Architecture Decision Records (ADRs)

This directory captures the major architectural trade-offs and design decisions made in the **Event Ticketing & Booking API**. Each ADR documents the problem context, chosen decision, rejected alternatives, and resulting engineering consequences.

## Index

| ADR | Title | Status | Date |
| :--- | :--- | :--- | :--- |
| [001](001-database-locking-and-booking-expiration.md) | Pessimistic Database Locking & 10-Minute BullMQ Reservation Expiration | Accepted | 2026-11-24 |
| [002](002-jwt-refresh-token-rotation-and-rbac.md) | Short-Lived JWT Access Tokens, HTTP-Only Refresh Token Rotation & RBAC | Accepted | 2026-11-22 |
| [003](003-stripe-webhooks-and-two-layer-refund-concurrency.md) | Single-Table Booking Payment State, Unified Cancellation & Two-Layer Stripe Refund Defense | Accepted | 2026-12-04 |
| [004](004-async-mailing-inline-qr-and-post-commit-queues.md) | Post-Commit BullMQ Mail Queue, Deterministic Job IDs & Decoupled QR Generation | Accepted | 2026-12-04 |
| [005](005-standardized-api-envelope-and-testing-pyramid.md) | Standardized API Response/Error Envelope, Oxlint & Three-Tier Testing Pyramid | Accepted | 2026-11-24 |
