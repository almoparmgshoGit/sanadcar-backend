# Sanad Car — Backend API

The API for the Sanad Car app (customer + trader), built with **NestJS 12** (ESM), **Prisma 7**, and **PostgreSQL (Neon)**.

## Setup

```bash
cd backend
npm install                 # also runs prisma generate
cp .env.example .env        # then fill in the secrets (see the comments in the file)
npm run db:deploy           # apply the migrations
npm run db:seed             # categories (+ an admin account if ADMIN_PHONE/ADMIN_PASSWORD are set)
npm run start:dev           # http://localhost:4000/api/v1  (3000 is used by sanad-admin)
```

| Command | Purpose |
|---|---|
| `npm run start:dev` | Development with auto-reload |
| `npm run build && npm run start:prod` | Production (runs with `--disable-proto=throw`) |
| `npm run db:migrate` | Create a new migration after changing `schema.prisma` |
| `npm test` | Unit tests (Vitest) |
| `npm run lint` / `npm run typecheck` | Lint / type check |
| `npm run audit` | Scan production dependencies for vulnerabilities |
| `npm run test:security` | Attack tests against a **development** server (see the header of `test/security-smoke.mjs`) |

> The app uses Neon's pooled URL (`DATABASE_URL`). Migrations use the direct URL (`DIRECT_DATABASE_URL`). TLS is set to `sslmode=verify-full`.

## Endpoints (`/api/v1`)

Every route requires `Authorization: Bearer <accessToken>` unless marked 🌐 (public).

**Auth**
| | Route | Notes |
|---|---|---|
| 🌐 | `POST /auth/register` | `{accountType: individual\|business, name, phone, region, governorate, password}` → 202 always |
| 🌐 | `POST /auth/register/verify` | `{phone, code, password}` → tokens |
| 🌐 | `POST /auth/otp/resend` | `{phone, purpose: register\|reset_password}` → a new WhatsApp challenge |
| 🌐 | `GET/POST /whatsapp/webhook` | Meta Cloud API webhook (verify-token handshake / signed inbound messages) |
| 🌐 | `POST /auth/login` | `{phone, password}` → `{accessToken, refreshToken, expiresIn}` |
| 🌐 | `POST /auth/refresh` | `{refreshToken}` → a new token pair (the old one is invalidated) |
| | `POST /auth/logout`, `POST /auth/logout-all` | |
| | `GET /auth/sessions`, `DELETE /auth/sessions/:id` | Manage devices |
| 🌐 | `POST /auth/password/forgot` → `/password/verify` → `/password/reset` | Reset via WhatsApp OTP |
| | `POST /auth/password/change` | Signs out the other devices |

**Customer**: `GET/PATCH /me` · `GET /categories` 🌐 · `GET /shops` 🌐 (`categoryId, q, lat, lng, radiusKm, sort, openNow, verified, page, limit`) · `GET /shops/:id` 🌐 · `GET/POST /shops/:id/reviews` · `GET /invoices`, `GET /invoices/:id` · `POST /payments` (header `Idempotency-Key: <uuid>`, body `{invoiceIds, method}`) · `GET /payments/:id` · `GET /notifications`, `/unread-count`, `POST /notifications/:id/read`, `/read-all` · `POST /shops/:id/reviews/:reviewId/report` `{reason: abuse|fake|competitor|off-topic, note}` · `GET /config` 🌐 (support channels, policies, enabled payment methods) · `GET /auth/sessions`, `POST /auth/password/change`

**Trader** (`TRADER`): `GET/PUT /trader/shop` · `POST /trader/shop/submit` · `POST /trader/shop/photos` (multipart, field `photo`) · `DELETE /trader/shop/photos/:id` · `GET/POST /trader/invoices` · `GET /trader/invoices/:id` · `POST /trader/invoices/:id/cancel` · `GET /trader/invoices/summary` · `GET /trader/payouts` · `PUT /trader/payouts/bank-account` `{iban, accountHolder, password}` (re-auth; payouts pause 24 h after a change)

**Dashboard** (staff accounts, separate tokens; each route needs the section permission): overview, activity · shops (list, details, `review`, `suspension`, `verified`) · customers (`suspension`, `notify`) · invoices (`notice`) · `GET/POST /admin/staff`, `PATCH /admin/staff/:id`, `POST /admin/staff/:id/suspension`, `POST /admin/staff/:id/password` · `POST/PATCH/DELETE /admin/roles` · `GET/POST /admin/categories`, `PATCH/DELETE /admin/categories/:id`, `PUT /admin/categories/order` · `GET/PATCH /admin/settings` · `GET/POST /admin/payouts`, `GET /admin/payouts/shops/:id/bank` (audited), `POST /admin/payouts/shops/:id/hold` · `GET /admin/reports`, `POST /admin/reports/:id/resolve`

**Conventions**: amounts are always **integer halalas** (VAT 15% is computed by the server). The status `overdue` is derived from the due date. The phone number is local, 9 digits starting with 5 (Arabic digits are accepted).

## Security measures

| Area | What's implemented |
|---|---|
| **Injection** (SQLi, NoSQLi, Command, LDAP, XPath, SSTI, EL) | Prisma only, with parameterised queries (`$queryRaw` as a tagged template only). No shell, templates, LDAP or XPath. Every input goes through a strict Zod schema with length limits |
| **XSS / HTML / CRLF / Log injection** | Text fields reject `< >`, control characters, CR/LF and bidi-override characters. Responses are JSON only, with `nosniff` and a CSP of `default-src 'none'`. Logs strip control characters and never include bodies or query strings |
| **XXE / XML / Content-Type** | Only `application/json` is accepted (multipart only on the upload route). Anything else → 415 |
| **Prototype Pollution / HPP** | The JSON parser rejects `__proto__`/`constructor`/`prototype`. Flat query strings only. Duplicate parameters → 400. In production Node runs with `--disable-proto=throw` |
| **Mass Assignment / BOPLA / Excessive Data Exposure** | `strictObject` rejects unknown fields (`role`, `status`, `verified`, `total`…). Every response uses an explicit `select` (never `passwordHash`, `crNumber`, or the owner's details) |
| **Authentication** | Argon2id (OWASP settings), password policy (8+ characters, letters + digits, not a common password, doesn't contain the phone number). Login errors use one shared message, with a dummy hash to equalise timing (no user/account enumeration). Lockout for 15 minutes after 5 failures |
| **OTP (reverse, WhatsApp)** | `register` / `forgot` / `resend` return a challenge, never a code: a 160-bit CSPRNG token (HMAC-stored, 10 min, single use, bound to phone + purpose). The user sends it to our WhatsApp number; Meta's signed webhook (`X-Hub-Signature-256`) tells us the sender, and the token is accepted only from the number it is bound to. Only then is an OTP issued and sent back as a free-form reply in that chat (24 h service window, no template). Webhook retries are deduped by message id; replies are capped per sender. The OTP itself: CSPRNG, HMAC + pepper, 5-minute lifetime, 5 attempts, single use, 60 s between codes and max 5 per hour. Responses are identical whether or not the number exists. The dashboard's development mode skips WhatsApp and prints codes in the server console, honoured only where the environment allows mock providers |
| **JWT** | HS256 pinned server-side (no `none` / algorithm confusion). `kid/jku/jwk/x5u` are ignored. `typ=at+jwt`, `iss`, `aud`, `exp`, `iat`, `jti` are verified, with ±5 s clock tolerance. 15-minute lifetime. The role is **not** in the token; it is read from the database on every request. The secret is at least 64 characters, checked at startup. Tokens are read from the header only (never from the URL) |
| **Refresh tokens / sessions** | Opaque, stored as SHA-256 hashes, rotated on every use. Reuse (theft or a race) revokes the whole session. Absolute 30-day lifetime. Real revocation on logout, password change or password reset. Maximum 10 sessions per user |
| **Access control** (BOLA/IDOR/BFLA/PE) | A global guard denies by default (`@Public()` is the only exception). `@Roles()` uses the role from the database. Ownership checks are part of the `WHERE` clause (someone else's resource → 404). Random UUIDs. Admins can't be created through the API |
| **Business logic** | Totals and VAT are computed server-side. Quantities and prices are positive with upper limits. The shop is a state machine (DRAFT→PENDING→APPROVED…) with atomic transitions. Changing the name or CR of an approved shop sends it back for review |
| **Payments / Race / TOCTOU / Replay** | The invoice is reserved with an atomic `UPDATE … WHERE status='UNPAID'` (tested: 3 concurrent payments → exactly 1 succeeds). `Idempotency-Key` makes retries safe. The amount comes from the database. The status is set by the server/provider only. Payments stuck longer than 15 minutes are released |
| **Reviews** | Only from a paid invoice for the same shop, one review per invoice (unique constraint). The reviewer's name is shortened |
| **File uploads** | Client name and type are ignored. Magic-byte check (JPEG/PNG/WebP only). Re-encoded with sharp to a new JPEG (strips EXIF/GPS and payloads). Pixel limit (decompression bomb). 5MB. A random UUID name with `wx` (no overwrite). Path checked against traversal. Unapproved shops' photos are visible only to the owner or an admin |
| **Resource consumption** | Rate limiting per IP (global + strict on auth/OTP/payments), body ≤ 100KB, pagination ≤ 50 items, bounded search, ≤ 20 invoices per payment, DB `statement_timeout`, HTTP timeouts (slowloris) |
| **Config / headers / errors** | Helmet (HSTS, CSP, frame-deny, no-referrer), `X-Powered-By` disabled, `Cache-Control: no-store` (cache deception/poisoning). CORS is off unless exact origins are set. Uniform errors with no stack/SQL (a `requestId` is logged instead). Environment variables are validated at startup. Production refuses mock providers. No Swagger and no debug endpoints. Source maps are disabled |
| **Host header / SSRF / Open redirect** | Links are relative and built from IDs; the `Host` header is never used. The server never fetches external URLs and has no redirects |
| **Supply chain** | `package-lock.json` plus npm 11 `allowScripts`: install scripts run only for approved packages (argon2, prisma, esbuild) |

### Not applicable to the current design
GraphQL, WebSocket, XML, OAuth, MFA, server-rendered templates and cookies are not used, so their vulnerabilities (and CSRF) have no attack surface. If any of them is added later, it will need its own protections.

## Identifiers
No sequential identifiers anywhere: primary keys are random UUIDs; invoice numbers are `INV-` + 14 CSPRNG digits, payout references `PO-` + 12 digits; roles/categories created from the dashboard get `r_`/`c_` + 24 random hex characters. All have unique constraints with retry on collision.

## Money & payouts
- Commission rate comes from platform settings (dashboard); each payout stores the rate used.
- A payout locks the shop's unsettled paid invoices (`FOR UPDATE`) and links them in one transaction → an invoice is settled exactly once. Staff confirm the exact net amount; a changed amount → 409.
- IBANs are encrypted at rest (AES-256-GCM, `DATA_ENCRYPTION_KEY`, row-bound AAD); only the last 4 digits are stored in clear. Viewing a full IBAN in the dashboard is audited.
- Changing the bank account requires the trader's password, notifies them, and pauses payouts for 24 hours.

## Background jobs
Payment reminders run daily at 10:00 (Asia/Riyadh): due-within-24h once, then overdue every 3 days (max 4). Each reminder is claimed with a conditional UPDATE, so several instances never send duplicates. Toggle from dashboard settings.

## Before production
1. **WhatsApp Cloud API keys** (`WHATSAPP_*` in `.env`; webhook `https://<api-host>/api/v1/whatsapp/webhook` subscribed to `messages`), with the dashboard's WhatsApp development mode turned OFF; and **a payment gateway** (Moyasar/HyperPay/Tap…) in `src/payments/payment-gateway.ts`, with webhook signature verification.
2. **Redis for the rate limiter** if you run more than one instance (the per-account limits already live in the database).
3. Run behind HTTPS (a reverse proxy) and set `TRUST_PROXY` correctly.
4. New secrets for production, different from development, and a rotated database password.
5. Persistent storage for `uploads/` (or S3 via `@nestjs/storage`).
