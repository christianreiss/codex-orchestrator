---
title: Admin login and access
section: Admin access and identity
order: 420
summary: How operators sign in to the console: the passkey-first login flow, the session cookie, password change and reset, and sign-in limits.
sources: api/src/http/plugins/auth-admin.ts, api/src/security/authorization-mode.ts, api/src/http/plugins/client-ip.ts, api/src/services/admin-auth.ts, api/src/services/admin-auth-throttle.ts, api/src/services/admin-passkey.ts, api/src/services/admin-password.ts, api/src/services/mailer.ts, api/src/routes/admin/auth/index.ts, api/src/routes/admin/pages/static.ts, api/src/env.ts, caddy/Caddyfile, frontend/src/routes/login/+page.svelte
---

The admin surface has one gate: a session cookie, enforced once at least one admin user exists. Transport security is whatever your proxy provides. This server does not issue, request or verify client certificates.

## Client certificates

The bundled `caddy` profile terminates TLS and reverse-proxies every path to the API with one rule. It does not request client certificates, and there is no `/admin*` certificate gate any more — the previous one lived in a separate Caddy fragment, generated its own CA and client certificate at install time, and enforced nothing the admin session did not already enforce.

A proxy *you* run may still terminate mTLS; the API reads no `X-MTLS-*` header it forwards.

## When session gating is active

`AdminAuthService.isEnforced()` returns true the moment `countAdmins(true)` is greater than zero. Until then you are on the first-run path: the admin UI lets you create the initial admin without a session. After that, every gated admin endpoint requires a valid session cookie.

The enforcement lives in the Fastify decorator `app.requireAdmin` (added by `api/src/http/plugins/auth-admin.ts`). Routes that do not attach `requireAdmin` are explicitly public — typically the auth endpoints themselves:

- `GET /admin/auth/status`
- `POST /admin/auth/login`
- `POST /admin/auth/login/method`
- `POST /admin/auth/password/request`
- `POST /admin/auth/password/reset`
- `POST /admin/auth/passkey/login/options`
- `POST /admin/auth/passkey/login`

Everything else under `/admin/*` demands a session via `requireAdmin`, including:

- `POST /admin/auth/logout`
- `POST /admin/auth/password/change`
- `POST /admin/auth/passkey/register/options`
- `POST /admin/auth/passkey/register`
- `GET /admin/passkeys`
- `POST /admin/passkeys/:id/name`
- `DELETE /admin/passkeys/:id`

## The session cookie

- Name: `ADMIN_SESSION_COOKIE`, default `codex_admin_session`.
- TTL: `ADMIN_SESSION_TTL_MINUTES`, default 43200 (30 days). The cookie's `expires` attribute is set once, at login, from `AdminAuthService.sessionTtlSeconds()` (`api/src/services/admin-auth.ts`), which clamps the configured minutes to between 5 minutes and 7 days — so with the default config the cookie the browser receives expires 7 days after login. `applySessionCookie` is only called from the login routes, so the cookie is never reissued afterward.
- Stored as `sha256(token)` in `admin_sessions`. The plain token lives only in the user's cookie and never hits the database.
- Every request that passes through `requireAdmin`/`resolveAdmin` touches `lastSeenAt` and pushes the **database row's** `expires_at` forward, using a separate clamp defined in `api/src/http/plugins/auth-admin.ts` (5 minutes to 30 days). This extends the stored row but not the browser's cookie, so for the shipped SPA the 7-day cookie lifetime set at login is the effective session limit in practice. If the row is past `expires_at`, the row is filtered out and the request is treated as unauthenticated — this normally only matters if a caller replays the raw token outside the cookie the browser already expired.

## The SPA bootstrap

The API serves the SvelteKit SPA's HTML shell via `adminSpaHtmlPreHandler` (`api/src/routes/admin/pages/static.ts`) for any `/admin/*` GET that advertises `Accept: text/html`. Once the page is loaded, the client hydrates by calling `GET /admin/auth/status`; that endpoint returns:

```json
{
  "enforced": <bool>,
  "authenticated": <bool>,
  "user": { "id": …, "username": …, "name": …, "access_level": … } | null,
  "has_users": <bool>,
  "admin_count": <number>,
  "capabilities": [ "admin.read", … ],
  "authorization_mode": "compatible" | "strict",
  "passkeys_registered": <number>,
  "passkey_login_available": <bool>
}
```

- `has_users` — whether any admin accounts exist yet (used to gate the first-run flow).
- `admin_count` — number of active `owner`/`admin` accounts; `enforced` is `admin_count > 0`.
- `capabilities` — the caller's row of the role → capability matrix, evaluated under the fleet's current enforcement mode (empty when unauthenticated). The console uses it to disable controls a `403` would meet; the server re-checks every request regardless. See [Roles and capabilities](/admin/manual/roles).
- `authorization_mode` — `compatible` or `strict`; the console shows the posture under *Settings → Agents → Role checks* (`/settings#agents`).
- `passkeys_registered` — number of passkeys registered to the currently authenticated user.
- `passkey_login_available` — true if any passkey is registered across all users.

The SvelteKit router then decides what to render. There is no server-rendered `window.__adminBootstrap` blob anymore.

## The login flow (passkey first)

The login page is a three-phase state machine: `username` → `password` or `passkey`.

### Auto-passkey on mount

When the login page loads, if the browser supports `PublicKeyCredential` and the user is not already signed in and the username field is empty, the page immediately calls `submitPasskey(true)`. This sends an empty-username `POST /admin/auth/passkey/login/options`. Server-side, `AdminPasskeyService.beginAuthentication` (`api/src/services/admin-passkey.ts`) treats a blank username as "the only active admin user": it succeeds only when exactly one active row exists in `admin_users` (any typed name then means that user too), and builds `allowCredentials` from that user's registered passkeys. This is a normal, non-resident WebAuthn ceremony scoped server-side to one account — passkeys are registered with `authenticatorSelection.residentKey: 'discouraged'`, not as discoverable/username-less credentials. Once a second admin user is active, the blank-username lookup always fails and the page silently reverts to the `username` phase with no error shown; the same silent revert happens if the browser prompt is dismissed or the ceremony fails for any other reason. In practice, this means users are often authenticated before typing anything only on installs with a single active admin account.

### Phase: username

Shows a username input and a **Continue** button. On submit, `POST /admin/auth/login/method` is called. The server returns `{ methods }`, the same for every name: `["password"]`, or `["passkey", "password"]` once any user has a passkey. The page continues with the passkey if the browser supports it, else with the password. Each step has a button for the other one.

### Phase: password

Shows a password input, a **Sign in** button, and a **Use a different username** back-link. If the browser supports passkeys, an additional **Use a passkey instead** outline button is also rendered; clicking it switches directly to the `passkey` phase without re-querying the server.

On successful sign-in, `POST /admin/auth/login` is called with `{ username, password }`. The server verifies the password using `api/src/security/password.ts`, which understands argon2, bcrypt, and legacy phpass hashes; if a legacy hash verifies, it is silently rehashed to argon2 on the same login. On success the server returns `{ user, expires_at }` and sets the session token as a cookie via `applySessionCookie`. **The token is not present in the response body.** The audit event written is `admin.auth.login`.

### Phase: passkey

Shows descriptive text identifying the user, an **Authenticate with passkey** button (fingerprint icon) and **Use your password instead**. A name without a passkey gets options that no device can answer, so the page does not reveal who has one. The client requests WebAuthn options from `POST /admin/auth/passkey/login/options`, performs the assertion ceremony in the browser, then submits the result to `POST /admin/auth/passkey/login`. On success the server returns `{ user, expires_at }` and sets the session cookie. **The token is not present in the response body.** The audit event written is `admin.auth.passkey.login`. After the ceremony the frontend calls `authActions.refresh()` (re-fetches `/admin/auth/status`) rather than the standard login action used by the password path.

## Password change

Authenticated admins can change their own password via `POST /admin/auth/password/change` (requires a valid session). The request body is `{ current_password, new_password, confirm_password }`. The endpoint delegates to `AdminPasswordService.changePassword` and returns `{ user }` on success. It ends the user's other sessions, open reset links, paired companion devices and connector grants; a reset link and a password set by another admin do the same (a reset also removes passkeys). The account page says so above the form.

## Sign-out

`POST /admin/auth/logout` (`AdminAuthService.logoutByToken`) requires a valid session (the route attaches `requireAdmin`). It deletes the session row by token hash and clears the cookie. The client-side handler is wired to the **Sign out** item in the account menu.

## Password reset

`/admin/auth/password/request` emails a one-hour, single-use link to `/admin/password/reset`. Delivering it needs `SMTP_HOST` set (`api/src/services/mailer.ts`); `SMTP_PORT`/`SMTP_USERNAME`/`SMTP_PASSWORD`/`SMTP_FROM` are optional with fallbacks.

Without `SMTP_HOST` no link can arrive, so the sign-in page does not offer one. `/admin/auth/status` and `/admin/auth/login/method` report `password_reset: "unavailable"` (the same for every account), and **Forgot password?** / **Lost your passkey?** then names the two paths that work:

- Another owner sets a new password under **People**. That keeps the account's passkeys, and password sign-in stays off while one exists.
- On the server, `bin/install.sh reset-owner-password [--admin-user NAME]` sets a new password for an owner. It stops the API for a moment, ends that owner's sessions and open reset links, removes their passkeys and starts the API again. It has no HTTP route; see [Install](/admin/manual/install) or `docs/INSTALL.md`.

## Sign-in limits

Sign-in routes without a session are limited per client address: 60 requests a minute, 30 failed attempts in 15 minutes, 10 of them on one account. After 50 failures on one account from anywhere, each address gets 3 on it, so other people's attempts never lock an operator out. Behind a reverse proxy that is not trusted (`TRUSTED_PROXY_CIDRS`), every client has the proxy's address; a request that carries forwarded headers then skips the two per-address limits and keeps the 10 per account, and `bin/install.sh doctor` names the fix. Every failure is on the **Logs** page as `admin.login_failed`, with the address and, if the account exists, its name.

A user has at most 3 open reset links. Further requests answer the same but send no mail; the last link still works.

## Failure modes you will see

- **429 Too many attempts from your address** — wait for the time shown, or sign in from another address. The limit is in memory, so an API restart clears it. If everybody is refused at once, the API sees your proxy instead of the clients: set `TRUST_X_FORWARDED` and `TRUSTED_PROXY_CIDRS`.

- **401 Admin session required** — session cookie missing or expired, and the route is gated by `requireAdmin`. Note that `/admin/auth/logout` is also gated; calling it without a valid session returns 401.
- **403 `admin_role_required`** — the session is valid but its role lacks the capability the route names; the response carries `required_capability`. See [Roles and capabilities](/admin/manual/roles).
- **403 Passkey login required for this user** — the password was right, but the user has at least one registered passkey and cannot fall back to password. Remove the passkey from *Account → Security → Passkeys* (`/account#security`) if you need to restore password access.

## Source references

- api/src/http/plugins/auth-admin.ts (requireAdmin decorator, resolveAdmin, cookie validation, session-row rolling clamp)
- api/src/http/plugins/client-ip.ts (client IP resolution from proxy-forwarded headers, gated on TRUSTED_PROXY_CIDRS)
- api/src/services/admin-auth.ts (login, sessions, session-cookie TTL clamp, password verification + rehash)
- api/src/services/admin-auth-throttle.ts (sign-in limits)
- api/src/services/admin-passkey.ts (WebAuthn registration + assertion, residentKey: 'discouraged', single-active-user lookup)
- api/src/services/admin-password.ts (password reset token lifecycle)
- api/src/services/mailer.ts (NoopMailer vs SmtpMailer, SMTP_HOST-gated delivery)
- api/src/routes/admin/auth/index.ts (every /admin/auth/* route; `capabilities` and `authorization_mode` on the status payload)
- api/src/security/authorization-mode.ts (`compatible` / `strict` enforcement modes)
- api/src/routes/admin/pages/static.ts (SPA shell preHandler)
- api/src/env.ts (ADMIN_SESSION_TTL_MINUTES default)
- caddy/Caddyfile (TLS termination and reverse proxy; no client-certificate gate)
- frontend/src/routes/login/+page.svelte (login page state machine, auto-passkey, phase transitions)
