# ADR 002: Short-Lived JWT Access Tokens, HTTP-Only Refresh Token Rotation & RBAC

- **Status:** Accepted
- **Date:** 2026-11-22
- **Related Files:** `src/auth/auth.controller.ts`, `src/auth/auth.service.ts`, `src/auth/strategies/*`, `src/auth/guards/*`, `src/users/entities/user.entity.ts`

## Context (المشكلة)

The platform needs stateless authentication for standard API requests alongside revocable sessions, theft/replay protection for long-lived sessions, social sign-in (Google OAuth 2.0), and clear role separation between ticket buyers (`USER`), event creators/scanners (`ORGANIZER`), and platform operators (`ADMIN`). Storing long-lived tokens in browser `localStorage` exposes them to XSS, while unrotated refresh tokens cannot detect token theft.

## Decision (القرار)

1. **Short-Lived Bearer Access Token + HTTP-Only Refresh Cookie:**
   - Access tokens (`JWT_ACCESS_SECRET`, default `900s` TTL) are returned in the JSON response body and extracted via `Authorization: Bearer <token>` (`JwtAccessStrategy`).
   - Refresh tokens (`JWT_REFRESH_SECRET`, default `604800s` TTL) are set in an `httpOnly`, `sameSite: 'strict'`, `path: '/api/auth'` cookie (`secure: true` in production) and extracted by `JwtRefreshStrategy`.
2. **Refresh Token Rotation & Reuse Detection:**
   - Only a **SHA-256 hash** of the active refresh token is stored in `User.hashedRefreshToken` (`select: false`).
   - Calling `POST /api/auth/refresh` verifies the incoming cookie digest against `User.hashedRefreshToken`. On match, both tokens are rotated and the new hash overwrites the old one. On mismatch (indicating reuse of an already-rotated token), `hashedRefreshToken` is immediately cleared (`null`) and `403 ForbiddenException` (`Refresh token reuse detected`) is thrown.
   - `POST /api/auth/logout` clears `hashedRefreshToken` in PostgreSQL and clears the `refresh_token` cookie.
3. **Google OAuth 2.0 Account Linking:**
   - `GoogleStrategy` delegates to `AuthService.loginWithGoogle`, matching by `googleId` or lowercase `email` (linking `googleId` and optional `avatarUrl` to existing accounts) and issuing the same JWT + refresh cookie pair.
4. **Declarative RBAC (`JwtAuthGuard` + `RolesGuard` + `@Roles()`):**
   - Route handlers declare allowed roles (`Role.USER`, `Role.ORGANIZER`, `Role.ADMIN`) via `@Roles(...)` and enforce them with `RolesGuard`, while resource-level ownership (`event.organizerId === user.sub`, `booking.userId === user.sub`) is enforced in services with `ADMIN` override where appropriate.

## Alternatives Rejected

- **Single Long-Lived JWT Access Token:** Cannot be revoked on logout or token compromise without introducing a token blacklist on every request.
- **Returning Refresh Token in JSON Body:** Forces frontend clients to store refresh tokens in `localStorage`/`sessionStorage`, increasing XSS exposure.
- **Server-Side Express Sessions in Redis for All Requests:** Adds session-store lookup overhead to every authenticated API call instead of limiting DB state checks to `/api/auth/refresh` and `/api/auth/logout`.

## Consequences (النتيجة)

- **Positive:** Stateless access verification for high-throughput endpoints, XSS-resistant refresh cookie storage, automatic compromise containment via reuse detection, and seamless Google OAuth integration.
- **Negative / Trade-offs:** Compromised short-lived access tokens remain valid until `JWT_ACCESS_TTL` expires (default 15 minutes), and single-device-per-user `hashedRefreshToken` means logging in on a second client invalidates the prior client's refresh token.
