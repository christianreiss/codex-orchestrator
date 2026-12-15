---
title: Roles and capabilities
section: Admin access and identity
order: 410
summary: Console roles and the capabilities behind them, and the authorization mode that applies them.
sources: api/src/services/admin-auth.ts, api/src/services/admin-users.ts, api/src/control-plane/state/admin.ts, api/src/http/plugins/auth-admin.ts, api/src/http/plugins/capabilities.ts, api/src/security/capabilities.ts, api/src/security/route-capabilities.ts, api/src/security/authorization-mode.ts, api/src/routes/admin/auth/index.ts, api/src/routes/admin/users/index.ts, api/src/routes/admin/settings/index.ts, api/src/db/migrations/0022_set_authorization_mode.sql, frontend/src/lib/auth/capabilities.ts, frontend/src/lib/components/users/PeopleSection.svelte, frontend/src/lib/components/users/userSchema.ts, frontend/src/lib/components/policies/AuthorizationPolicy.svelte, frontend/src/lib/api/types.ts
---

Authorization is a **default-deny capability layer**, not a session check. `app.requireAdmin` (`api/src/http/plugins/auth-admin.ts`) only *authenticates*: it resolves the session cookie and requires an active `admin_users` row. What decides whether the caller may proceed is `api/src/security/route-capabilities.ts`, which assigns exactly one capability to every route under `/admin/*`, and `api/src/http/plugins/capabilities.ts`, which attaches the matching guard as each route is registered. A route missing from that inventory is a **startup failure** — the plugin collects every governed route it cannot find and throws at `onReady`, so a new endpoint cannot ship session-only by omission.

## Role labels

Constants declared in `api/src/services/admin-auth.ts`; `VALID_ACCESS_LEVELS` is the whitelist and any other string fails validation on create/update:

- `ROLE_OWNER = 'owner'` — holds every capability. The first-run claim at `/admin/setup/owner` always creates one of these.
- `ROLE_ADMIN = 'admin'` — also holds every capability. Owner and admin differ in user management, which the user service (`api/src/services/admin-users.ts`) enforces because each rule depends on the *target* row, so no capability of the caller can express it:
  - Owner rows belong to owners (`guardOwnerAuthority` in `api/src/control-plane/state/admin.ts`). Changing or deleting an account whose role is `owner` (role, active, password, name, email or username) and granting `owner` through create or update need an active owner as caller. An admin gets `403 owner_required`. The one exception: while no account is an active owner, an active admin may grant `owner`.
  - Only an owner may delete every other account (the wipe path below).
  - For both: the last active owner or admin cannot be demoted, deactivated or deleted (`guardLastOwner`, `409 last_admin`), and the last active owner cannot step down while only admins would remain (`409 last_owner`).
- Only an `owner` account's room messages carry `author_role: "owner"`, which agents treat as the fleet owner's instruction. An installation needs an owner for that. An update makes the only active admin the owner when there is none (migration 0193). With several admins nothing changes and the People page asks for a choice: edit the person and set the role to Owner. Any admin can do this while no active owner exists.
- `ROLE_FLEET = 'fleet_operator'` — runs the fleet: hosts, insecure windows, global settings, canonical credentials, Git Director arbitration, and the file-transfer pool. Holds no account management and no reveal of any kind.
- `ROLE_TRUSTED = 'trusted_user'` — the reads plus `hosts.activate_insecure`, `workflows.run` and `plans.review`. Fleet operators also hold workflow execution controls and plan review; template management and plan management remain with owner/admin. Every role reads plans, but a plan's decrypted verbatim order is shown only to owner and admin (`plans.manage`) and to the console user who requested the plan; everyone else sees it redacted.
- `ROLE_VIEWER = 'viewer'` and the legacy `ROLE_USER = 'user'` — read-only.

## The role → capability matrix

`api/src/security/capabilities.ts` is the only place a role name is compared against anything; no route or component re-derives policy from `access_level`. The same table is generated into `docs/ADMIN.md` and checked by `api/test/unit/security/capability-docs.test.ts`.

| Capability | `owner` | `admin` | `fleet_operator` | `trusted_user` | `viewer` / `user` |
|---|---|---|---|---|---|
| `admin.read`, `account.self_manage`, `users.read`, `hosts.read`, `settings.read`, `auth.read_metadata`, `content.read`, `memory.read`, `projects.read`, `secrets.read_metadata`, `agent_portal.read`, `agent_messaging.read`, `git_director.read`, `transfers.read`, `audit.read` | yes | yes | yes | yes | yes |
| `hosts.activate_insecure`, `projects.participate` | yes | yes | yes | yes | — |
| `hosts.manage`, `settings.manage`, `auth.manage`, `git_director.manage`, `transfers.manage` | yes | yes | yes | — | — |
| `users.manage`, `hosts.security_transition`, `security.manage_authorization`, `keys.manage`, `content.manage`, `memory.write`, `projects.manage`, `secrets.reveal`, `secrets.manage`, `agent_portal.reveal_link`, `agent_portal.reveal_transcript`, `agent_portal.manage`, `agent_messaging.reveal_content`, `agent_messaging.manage`, `transfers.download` | yes | yes | — | — | — |

Points worth knowing:

- `hosts.security_transition` covers exactly four routes — `POST /admin/hosts/register`, `DELETE /admin/hosts/{id}`, `POST /admin/hosts/{id}/engines`, and `POST /admin/hosts/{id}/secure` — because each can atomically revoke or generation-fence live Agent Messaging work. Registering a host is therefore owner/admin even though `hosts.manage` (installer re-mint, toggles, overrides, `POST /admin/hosts/quick-register`) is a fleet-operator action.
- Reveals are separate from reads because each returns bearer material or private content: `secrets.reveal` (a plaintext credential), `agent_portal.reveal_link` (a reusable permanent portal link), `agent_portal.reveal_transcript` (session message bodies), `agent_messaging.reveal_content` (a decrypted message body), and `transfers.download` (the bytes an agent uploaded). A `fleet_operator` may replace the fleet credential or empty the transfer pool but never read either back out.
- `account.self_manage` is held by every role: signing out, changing your own password, and managing your own passkeys must not depend on a grant an operator can lose.
- Login enforcement (`AdminAuthService.isEnforced()`) counts active `owner` and `admin` rows only, so a roster made entirely of viewers never switches login on.

## What a denial looks like

1. No session → `401` with code `admin_required`.
2. Session for an inactive user → `403` with code `admin_disabled`.
3. Session whose role lacks the route's capability → `403` with code `admin_role_required` and a `required_capability` field naming what was missing.

`GET /admin/auth/status` returns the caller's row of the matrix as `capabilities` (plus the fleet's `authorization_mode`). The console reads it through `frontend/src/lib/auth/capabilities.ts` and the `can()` helper on `authStore` to disable the controls a `403` would meet; the tooltip names the missing capability. That is presentation only — the server re-checks every request.

## Enforcement modes: compatible and strict

Before this layer, every admin route not covered by one of six hand-written gates was open to any authenticated, active user. Enforcing the matrix on accounts created in that world would lock operators out, so enforcement has a mode (`api/src/security/authorization-mode.ts`):

| Mode | Who may do what |
|---|---|
| `compatible` | The pre-matrix rules for every route that existed then (`PRE_MATRIX_ROUTES`): `owner` and `admin` may do everything; every other role is refused only the routes in `LEGACY_OWNER_ADMIN_ROUTES` and admitted to the rest. A route added since is enforced as under `strict`. |
| `strict` | The matrix above. |

Migration `0022_set_authorization_mode.sql` writes `compatible` on an installation that already had users and `strict` on a fresh one (`DEFAULT_AUTHORIZATION_MODE` is `strict`), so that upgrade changed nobody's access and a new install is secure from first boot. Since 1.0.0 every route added after the matrix is held to it in both modes: it had no earlier caller to keep. Three capabilities are enforced under **both** modes (`ALWAYS_ENFORCED`): `security.manage_authorization`, `agent_portal.reveal_transcript`, and `agent_portal.manage`.

While a fleet runs in `compatible`, every request the matrix *would* have refused is recorded. **Settings → Agents → Role checks** (authorization mode; `AuthorizationPolicy`, at `/settings#agents`) reads `GET /admin/authorization` and, while the mode is compatible, lists those distinct role / capability / route triples under *Requests strict mode would refuse* with their last-seen time, so "what breaks if I switch" is answered by your own traffic. Picking **Strict: enforce capabilities** asks once and names how many recorded request patterns strict mode would refuse; **Compatible: legacy role rules** saves at once. Either posts `{ mode }` to `POST /admin/authorization`; the selector needs `security.manage_authorization` (owner and admin only) and is read-only otherwise. Instances cache the mode for up to 30 seconds, so a multi-instance deployment converges within that window without a restart.

## First-run path

`AdminAuthService.isEnforced()` returns false until at least one active `owner` or `admin` exists. While `admin_users` is empty, `/admin/setup/owner` and the legacy `POST /admin/users` bootstrap path enter the same serialized zero-user claim: it locks the installation bootstrap point, rechecks inside the lock, creates a fixed active `owner`, and rejects every concurrent or later unauthenticated claim. A successful `/admin/setup/owner` claim immediately issues the normal session cookie.

## Managing users in the UI

The roster lives on the **People** page (admin users; `/people`, in Access & Settings). Any role may open it (`users.read`); the **Add person** button, the per-row **Edit** and **Delete** menu items, and the active switch render only when the caller holds `users.manage`, so a viewer sees a read-only table rather than buttons that would `403`. An admin sees an owner's row as **Owner only**, with no Edit or Delete and the active switch off limits, because only an owner can change an owner. The *Danger zone* at the bottom of the page (collapsed) renders for an owner only.

The page provides:

- A notice while no active account is the owner.
- A debounced search box matching name, username, email, and role.
- A sortable table (Person, Role, Status, Last sign-in; Person ascending by default). Sorting by role uses the API's own privilege order — `owner`, `admin`, `viewer`, `fleet_operator`, `trusted_user`, `user` (`USER_ROLES` in `frontend/src/lib/api/types.ts`) — with unknown values last.
- **Add person** — opens `UserFormDialog` in create mode.
- Per-row **Edit** — opens `UserFormDialog` in edit mode.
- Per-row **Delete** — opens a *Delete person* confirmation.
- **Delete every other admin account…** (owner only) — names how many accounts would go and opens `WipeUsersDialog`, which asks you to type `WIPE`. It is disabled when yours is the only account. The toast reports how many accounts the server removed.

### Creating or editing a user

`UserFormDialog` accepts username, password, role, and active status. `ROLE_OPTIONS` (`frontend/src/lib/components/users/userSchema.ts`) lists all six roles — Owner, Admin, Viewer, Fleet Operator, Trusted User, User. The dialog offers Owner to an owner, and to an admin only while no active owner exists. The frontend enforces a stricter password policy than the backend: minimum 12 characters and at least two character classes (lowercase, uppercase, digit, symbol); the backend checks length only (`PASSWORD_MIN_LENGTH = 12`).

The form shows one line under the chosen role, and People ends with **What each role may do**: one line per role and, behind **Show the full table**, the capability matrix. Both come from `GET /admin/users/roles` (`users.read`), generated by `renderRoleDocs` (`api/src/security/role-docs.ts`) from `ROLE_CAPABILITIES`, so the page cannot differ from what the server enforces. The table is the Strict-mode matrix; on a fleet still on Compatible role checks it says so.

Submitting calls `POST /admin/users` (create) or `POST /admin/users/{id}` (update), both `users.manage`. `AdminUserService.update` validates the role against `VALID_ACCESS_LEVELS`, refuses a non-owner changing an owner or granting `owner` (`403 owner_required`), and refuses any change that would leave zero active `owner`/`admin` rows.

### Deleting a single user

The *Delete person* confirmation calls `DELETE /admin/users/{id}` (`users.manage`). Deleting an owner needs an owner, and `guardLastOwner` prevents deleting the last active owner or admin.

## The wipe path

`POST /admin/users/wipe` deletes every user **except the currently authenticated caller**, other owners included; the caller's identity comes from `req.admin.user.id` and there is no option to include it. Only an active owner may call it: the route needs `users.manage`, and the user service refuses everyone else (an admin) with `403 owner_required`, so an admin cannot remove the owners. The body must be `{ confirm: 'WIPE' }` and the answer is `{ removed }`. Afterwards every other session, passkey and password reset is gone and an `admin.user.wipe` event is written. Because the caller is preserved, `isEnforced()` stays true and the bootstrap path does not reopen.

## Source references

- api/src/security/capabilities.ts (the closed capability vocabulary and `ROLE_CAPABILITIES`)
- api/src/security/route-capabilities.ts (one capability per admin route)
- api/src/http/plugins/capabilities.ts (guard attachment, `admin_role_required`, startup failure on a missing route)
- api/src/security/authorization-mode.ts (`compatible`/`strict`, `LEGACY_OWNER_ADMIN_ROUTES`, `ALWAYS_ENFORCED`)
- api/src/security/pre-matrix-routes.ts (`PRE_MATRIX_ROUTES`, the routes `compatible` keeps)
- api/src/db/migrations/0022_set_authorization_mode.sql (upgrade lands in `compatible`, fresh installs in `strict`)
- api/src/services/admin-auth.ts (role constants, `VALID_ACCESS_LEVELS`, `isEnforced`)
- api/src/services/admin-users.ts (create/update/delete/wipe)
- api/src/control-plane/state/admin.ts (`guardOwnerAuthority`, `guardLastOwner`)
- api/src/http/plugins/auth-admin.ts (`requireAdmin` — authentication only)
- api/src/routes/admin/auth/index.ts (`capabilities` and `authorization_mode` on `/admin/auth/status`)
- api/src/routes/admin/users/index.ts (user CRUD, zero-user bootstrap)
- api/src/routes/admin/settings/index.ts (`GET`/`POST /admin/authorization`)
- frontend/src/lib/auth/capabilities.ts (mirrored capability names, `can()` predicate, tooltip reason)
- frontend/src/lib/components/users/PeopleSection.svelte (role sort order; controls hidden without `users.manage`)
- frontend/src/lib/components/users/userSchema.ts (`ROLE_OPTIONS`, password character-mix rule)
- frontend/src/lib/components/policies/AuthorizationPolicy.svelte (Settings → Agents → Role checks)
- frontend/src/lib/api/types.ts (`USER_ROLES`)
