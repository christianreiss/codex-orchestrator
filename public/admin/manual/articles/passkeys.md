---
title: Passkeys and passwords
section: Admin access and identity
order: 430
summary: Registering and managing passkeys, passwords, and what to do when you are locked out.
sources: api/src/services/admin-passkey.ts, api/src/services/admin-auth.ts, api/src/services/admin-password.ts, api/src/services/mailer.ts, api/src/routes/admin/auth/index.ts, api/src/db/schema.ts, api/src/security/password.ts, frontend/src/routes/account/+page.svelte, frontend/src/lib/components/account/PasswordForm.svelte, frontend/src/lib/components/account/PasskeyList.svelte, frontend/src/lib/constants/password.ts, frontend/src/lib/components/users/userSchema.ts
---

Passkeys (WebAuthn) are the preferred way to sign in. Password auth exists but is second-class: there is no self-service reset by default, passwords enforce minimum requirements, and any user with a registered passkey is locked out of password login.

## The account section

Signed-in admins manage their credentials on one **Account** page (`/account`, in the sidebar footer; the old `/account/password`, `/account/passkeys`, `/account/theme` and `/account/devices` pages are now sections of it). A header above the sections shows who is signed in (name, role, username and email, read only). It has three sections:

- **Security** (`/account#security`) — **Passkeys** first (register and manage WebAuthn credentials), then **Change password** (and the reset-email link when the server can send mail). While you have a passkey, a sentence above the password form says: "Password sign-in is off while you have a passkey. Removing your last passkey turns it back on." The form stays, because you need the password again once the last passkey is gone.
- **Appearance** (`/account#appearance`) — theme settings
- **Companion devices** (`/account#devices`)

The user menu links straight to `#security`, `#appearance`, and `#devices`. The page is served by the SvelteKit SPA; the back end is the `/admin/auth/*` and `/admin/passkeys/*` routes registered in `api/src/routes/admin/auth/index.ts`.

## Registering a passkey

1. The **Add passkey** button in the Passkeys block of the Account page's Security section calls `POST /admin/auth/passkey/register/options`.
2. The server delegates to `AdminPasskeyService.beginRegistration` (`api/src/services/admin-passkey.ts`), which stores a challenge in `admin_webauthn_challenges` and returns `PublicKeyCredentialCreationOptions`.
3. The browser runs the WebAuthn ceremony and POSTs the attestation to `POST /admin/auth/passkey/register`.
4. `AdminPasskeyService.completeRegistration` verifies the attestation, stores the credential in `admin_passkeys`, and returns the new row.
5. The browser immediately prompts the user to name the new passkey via a PasskeyNameDialog; if the dialog is cancelled the passkey persists unnamed. For the first passkey the confirmation says that password sign-in is now off for the account.

If WebAuthn is not supported by the browser, the page shows a warning alert and the **Add passkey** button is unavailable.

The relying-party metadata comes from `ADMIN_WEBAUTHN_RP_ID`, `ADMIN_WEBAUTHN_ORIGIN`, and `ADMIN_WEBAUTHN_RP_NAME` (env-validated in `api/src/env.ts` — `RP_ID` set without `ORIGIN` fails fast). If you are seeing "invalid origin" errors, set these explicitly.

## Logging in with a passkey

1. User types their username; the login form calls `POST /admin/auth/login/method` which lists `"passkey"` once any user has one. The answer is the same for every name; a user without a passkey chooses **Use your password instead**.
2. The client calls `POST /admin/auth/passkey/login/options`; `beginAuthentication` returns a `PublicKeyCredentialRequestOptions` and stores a challenge.
3. Browser produces an assertion; client POSTs it to `POST /admin/auth/passkey/login`.
4. `completeAuthentication` verifies the assertion (signature, challenge, counter), then delegates to `AdminAuthService.createSession` which sets the session cookie.

If the user has *any* registered passkey, the correct password is refused with HTTP 403 (`passkey_required`). If they have none, password login is allowed.

## Managing passkeys

The Passkeys block of the Account page's Security section (`/account#security`) renders a table of registered passkeys with the columns **Name**, **Created**, and **Last used**, plus a per-row actions menu. Created and Last used display relative time with an absolute timestamp tooltip (Last used reads *Never* for an unused passkey).

- **Rename** in the row menu opens an inline input in the Name cell with save and cancel buttons.
- **Remove** in the row menu opens a confirmation dialog before calling `DELETE /admin/passkeys/{id}`. For your last passkey the dialog adds that you will sign in with your password again.

When no passkeys are registered, an empty state reading *No passkeys registered* is shown in place of the table; **Add passkey** stays available above it.

Three endpoints are wired into this UI:

- `GET /admin/passkeys` — list the current user's credentials (id, name, created-at, last-used-at).
- `POST /admin/passkeys/{id}/name` — rename a passkey; body: `{ name }`.
- `DELETE /admin/passkeys/{id}` — delete a passkey.

All three require an active session and operate on the session user implicitly; you cannot touch another admin's passkeys through these endpoints.

## Passwords

Password requirements differ between the backend and the frontend forms that create/change one:

- The backend (`AdminAuthService.validatePasswordOrThrow`) enforces only a minimum length, `PASSWORD_MIN_LENGTH = 12` — no digit, symbol, or character-class check. This is the only rule applied to `POST /admin/auth/password/change`, `POST /admin/auth/password/reset`, and `POST /admin/users` (create/update).
- The frontend applies one shared client-side rule (`frontend/src/lib/constants/password.ts`) to both the Password form on the Account page and the **People** (admin users) create/edit form (`frontend/src/lib/components/users/userSchema.ts`): 12+ characters plus at least two of {lowercase, uppercase, digit, symbol} — see [Roles and capabilities](/admin/manual/roles). The earlier, stricter digit-and-symbol rule on the self-service page is gone.

The Password form on the Account page displays a live rule checklist that updates as the user types. Hashes are argon2 (via `api/src/security/password.ts`); legacy bcrypt and phpass hashes verify transparently and are rehashed to argon2 on the next successful login.

### Changing your password

The **Change password** form in the Password block of the Account page's Security section has three fields:

- Current password
- New password
- Confirm new password

Submit calls `POST /admin/auth/password/change` with body `{ current_password, new_password, confirm_password }`. Validation failures return HTTP 422 with a structured error that the SPA surfaces as inline form errors.

### Resetting a password by email

When email is set up, the form has **Lost access? Reset by email**, which opens a *Send password reset?* confirmation dialog with a **Send reset email** button; on confirm the page calls `POST /admin/auth/password/request` using the current signed-in username automatically — no email input is shown. The endpoint accepts `{ username }` or `{ email }`.

Delivering the email needs `SMTP_HOST` set (`api/src/services/mailer.ts`); the other `SMTP_*` vars are optional with fallbacks. Without `SMTP_HOST` the button is not shown, because no link could arrive.

`POST /admin/auth/password/reset` consumes the reset token. Tokens live in `admin_password_resets`.

If SMTP isn't configured, the recovery path is: another owner opens **People** (`/people`), sets a temporary password, the target admin signs in with it and changes it immediately. This keeps the account's passkeys, so it helps only an account without one.

## Locked out of every passkey?

With email set up, **Lost your passkey?** on the sign-in page sends a reset link; using it sets a new password and removes the account's passkeys. Without email, an owner runs `bin/install.sh reset-owner-password [--admin-user NAME]` on the server: it sets a new password, removes that owner's passkeys and sessions, and needs no other owner. Register a new passkey after signing in.

## Counter drift and cloned authenticators

WebAuthn credentials carry a monotonically increasing signature counter. `@simplewebauthn/server`'s `verifyAuthenticationResponse` (called from `completeAuthentication`) rejects the assertion whenever the incoming counter is not strictly greater than the stored one (an exact repeat included, not just a decrease) — unless both are `0`, which signals an authenticator that doesn't support counters at all. A rejection here means the credential has likely been cloned or the authenticator is misbehaving. This is standard WebAuthn defence-in-depth; users with non-compliant hardware may occasionally need their passkey removed and re-registered.

## Source references

- api/src/services/admin-passkey.ts (registration, authentication, management, counter-drift check via @simplewebauthn/server)
- api/src/services/admin-auth.ts (session creation, requiresPasskey, backend password-length-only validation)
- api/src/services/admin-password.ts (password change + reset flows; requestReset only looks up by username)
- api/src/services/mailer.ts (NoopMailer vs SmtpMailer, SMTP_HOST-gated delivery)
- api/src/security/password.ts (argon2 hashing + bcrypt/phpass legacy verify)
- api/src/routes/admin/auth/index.ts (every /admin/auth/* and /admin/passkeys/* route)
- api/src/db/schema.ts (admin_passkeys, admin_webauthn_challenges, admin_password_resets)
- frontend/src/lib/components/account/PasswordForm.svelte, frontend/src/lib/components/account/PasskeyList.svelte (Account page Security section: password form, passkey table)
- frontend/src/lib/constants/password.ts (shared client password rule: length + 2-of-4 classes)
- frontend/src/lib/components/users/userSchema.ts (People form password schema)
