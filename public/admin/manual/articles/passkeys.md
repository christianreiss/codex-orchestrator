---
title: Passkeys and passwords
section: Admin access and identity
order: 430
summary: Registering and managing passkeys, passwords, and what to do when you are locked out.
sources: api/src/services/admin-passkey.ts, api/src/services/admin-auth.ts, api/src/services/admin-password.ts, api/src/services/mailer.ts, api/src/routes/admin/auth/index.ts, api/src/db/schema.ts, api/src/security/password.ts, frontend/src/routes/account/+page.svelte, frontend/src/lib/components/account/PasswordForm.svelte, frontend/src/lib/components/account/PasskeyList.svelte, frontend/src/lib/constants/password.ts, frontend/src/lib/components/users/userSchema.ts
---

Passkeys (WebAuthn) are the preferred way to sign in. Password auth exists but is second-class: there is no self-service reset by default, passwords enforce minimum requirements, and any user with a registered passkey is locked out of password login.

## The account section

You manage your own credentials on the **My account** page (`/account`, in the account menu at the foot of the sidebar and in Settings; the old `/account/password`, `/account/passkeys`, `/account/theme` and `/account/devices` addresses lead to its sections). It shows who is signed in and has three groups:

- **Sign-in** (`/account#security`): **Passkeys** first, one row per passkey, then **Password**, a row that opens its form. While you have a passkey the password row says *Off while you have a passkey. Without one it works again.* The form stays, because you need the password again once the last passkey is gone.
- **Appearance** (`/account#appearance`): System, Light or Dark. This browser changes at once. The server also keeps the choice, as one value for the whole console.
- **Companion devices** (`/account#devices`)

The account menu links straight to **Password & passkeys** and **Companion devices**. The page is served by the SvelteKit SPA; the back end is the `/admin/auth/*` and `/admin/passkeys/*` routes registered in `api/src/routes/admin/auth/index.ts`.

## Registering a passkey

1. **Add passkey** in the Sign-in group of the Account page calls `POST /admin/auth/passkey/register/options`.
2. The server delegates to `AdminPasskeyService.beginRegistration` (`api/src/services/admin-passkey.ts`), which stores a challenge in `admin_webauthn_challenges` and returns `PublicKeyCredentialCreationOptions`.
3. The browser runs the WebAuthn ceremony and POSTs the attestation to `POST /admin/auth/passkey/register`.
4. `AdminPasskeyService.completeRegistration` verifies the attestation, stores the credential in `admin_passkeys`, and returns the new row.
5. The new passkey's row opens at once with its name field. A name is optional: without one the row reads *Unnamed passkey*. For the first passkey the confirmation says that password sign-in is now off.

Closing the browser's prompt adds nothing, and the page says so. A browser without WebAuthn gets a line that names browsers which have it, and **Add passkey** is unavailable.

The relying-party metadata comes from `ADMIN_WEBAUTHN_RP_ID`, `ADMIN_WEBAUTHN_ORIGIN`, and `ADMIN_WEBAUTHN_RP_NAME` (env-validated in `api/src/env.ts` — `RP_ID` set without `ORIGIN` fails fast). If you are seeing "invalid origin" errors, set these explicitly.

## Logging in with a passkey

1. User types their username; the login form calls `POST /admin/auth/login/method` which lists `"passkey"` once any user has one. The answer is the same for every name; a user without a passkey chooses **Use your password instead**.
2. The client calls `POST /admin/auth/passkey/login/options`; `beginAuthentication` returns a `PublicKeyCredentialRequestOptions` and stores a challenge.
3. Browser produces an assertion; client POSTs it to `POST /admin/auth/passkey/login`.
4. `completeAuthentication` verifies the assertion (signature, challenge, counter), then delegates to `AdminAuthService.createSession` which sets the session cookie.

If the user has *any* registered passkey, the correct password is refused with HTTP 403 (`passkey_required`). If they have none, password login is allowed.

## Managing passkeys

Each passkey is a row in the Sign-in group (`/account#security`) with its name, when it was added and when it was last used (*Never used* for an unused one).

- Open the row to change its name. A half-typed name stays when you close the row, and leaving the page asks first.
- **Remove** (the bin icon in the row) asks before it calls `DELETE /admin/passkeys/{id}`. For your last passkey the question adds that you will sign in with your password again.

Three endpoints are wired into this UI:

- `GET /admin/passkeys` — list the current user's credentials (id, name, created-at, last-used-at).
- `POST /admin/passkeys/{id}/name` — rename a passkey; body: `{ name }`.
- `DELETE /admin/passkeys/{id}` — delete a passkey.

All three require an active session and operate on the session user implicitly; you cannot touch another admin's passkeys through these endpoints.

## Passwords

Password requirements differ between the backend and the frontend forms that create/change one:

- The backend (`AdminAuthService.validatePasswordOrThrow`) enforces only a minimum length, `PASSWORD_MIN_LENGTH = 12` — no digit, symbol, or character-class check. This is the only rule applied to `POST /admin/auth/password/change`, `POST /admin/auth/password/reset`, and `POST /admin/users` (create/update).
- The frontend applies one shared client-side rule (`frontend/src/lib/constants/password.ts`) to both the password form on the Account page and the form for a person on the **People** page (`frontend/src/lib/components/users/userSchema.ts`): 12+ characters plus at least two of {lowercase, uppercase, digit, symbol} (see [People and roles](/admin/manual/roles)).

Both forms tick off the rules while you type. Hashes are argon2 (via `api/src/security/password.ts`); legacy bcrypt and phpass hashes verify transparently and are rehashed to argon2 on the next successful login.

### Changing your password

The **Password** row of the Account page opens a form with the current password, the new one and its repetition. **Change password** calls `POST /admin/auth/password/change` with body `{ current_password, new_password, confirm_password }`; what is wrong is said in the form, and what you typed stays. Your other sessions, paired phones and connected apps are signed out.

### Resetting a password by email

When email is set up, the form has **Forgot it? Reset by email**, which asks *Reset your password by email?*; **Send reset email** calls `POST /admin/auth/password/request` using the current signed-in username automatically — no email input is shown. The endpoint accepts `{ username }` or `{ email }`.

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
- frontend/src/lib/components/account/PasswordForm.svelte, frontend/src/lib/components/account/PasskeyList.svelte (Account page, Sign-in group: password form, passkey rows)
- frontend/src/lib/constants/password.ts (shared client password rule: length + 2-of-4 classes)
- frontend/src/lib/components/users/userSchema.ts (People form password schema)
