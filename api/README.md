# @codex-orchestrator/api

Node 22 + Fastify 5 + Drizzle + TypeScript backend for the Codex Orchestrator.

Serves the fleet API, SvelteKit admin SPA and inference gateway surfaces for
Codex (`cdx`), Claude (`clx`), Grok (`cgx`) and Kimi Code (`ckx`). The active contracts are
[API](../docs/interface-api.md), [database](../docs/interface-db.md) and
[MCP](../docs/MCP.md). Admin password checks still accept bcrypt and phpass
hashes from older installations and rehash them to argon2id at the next
sign-in.

## Layout

- `src/server.ts` — acquires storage/database ownership, hydrates current state, composes services, registers Fastify plugins/routes and starts maintenance.
- `src/control-plane/` — sole API owner, command serialization, receipts/outbox, connection presence, bounded current state and protected response completion.
- `src/ops/` — boot/migrations, owner maintenance obligations, provider usage, retention and shutdown. Quota refresh runs in the API owner; the standalone quota writer is retired.
- `src/db/schema.ts` — Drizzle mirror of the current schema; idempotent SQL under `src/db/migrations/` is applied by the migration runner, not `drizzle-kit push`. See [database operations](src/db/README.md).
- `src/security/` — secret-box (libsodium, `sbox:v1` compat), password (bcrypt/phpass/argon2), keyring.
- `src/http/envelope/` — three envelope formatters (standard / openai / anthropic).
- `src/http/plugins/` — auth preflights, request-id, CORS.
- `src/routes/` — resource-group routes mounted by `src/routes/index.ts`.
- `src/services/` — domain facades and cohesive service slices, including engine accounts/auth, policy/config, messaging, workflows, projects, secrets and wrapper delivery.
- `src/ws/` — admin WebSocket server (`/admin/ws`) + event publisher.

Current state is hydrated under a database-specific MySQL named lock and a
shared-storage kernel lock. Durable commands commit before publishing state or
acknowledging results; ownership loss fences the process. Read
[owner architecture](../docs/control-plane-owner.md) and
[cutover/recovery](../docs/owner-cutover.md) before changing persistence or rollout.

## Local dev

```sh
cd api
npm ci
npm ci --ignore-scripts --prefix ../slop-worker/vendor/slop-detector
node --env-file=../.env --import tsx --watch src/server.ts

# In a separate shell, from api/
npm test
npm run typecheck
npm run build    # esbuild -> dist/server.js
```

## Tests and coverage

`npm test` is the fast database-free tier. Real-MySQL suites are collected but
skip unless `TEST_USE_DB=1` is set. CI runs typecheck, lint and the build in one
job. The complete suite, this tier included, runs against MySQL 8.4 in four
shards, and a last job enforces coverage on the merged result.

The API tests import the vendored Slop scanner. Install its locked dependencies
with the second `npm ci` command above, as CI does. Some tests read or import frontend
sources, but none require `frontend/node_modules` or a generated
`frontend/.svelte-kit/`: `vitest.config.ts` passes esbuild a fixed
`tsconfigRaw` (the esbuild-relevant fields of `api/tsconfig.json`), so Vite
never resolves `frontend/tsconfig.json` and its `./.svelte-kit/tsconfig.json`
base. No `svelte-kit sync` is needed in a clean checkout or in CI.

For the complete coverage gate, configure `DB_HOST`, `DB_PORT`, `DB_DATABASE`,
`DB_USERNAME`, `DB_PASSWORD` and `ENCRYPTION_ACTIVE_KEY` for a disposable MySQL
server and an account that may create databases, then run from `api/`:

```sh
npm run test:coverage
```

`test:coverage` enables real-DB tests. Every test worker creates a database of
its own, named after `DB_DATABASE`, and the run drops them at the end, so files
run in parallel and several runs may use one server. Files on the same worker
share its database: a suite that changes the schema must restore it, and a MySQL
lock name must derive from `testDatabaseName()`, because locks are server-wide.
The coverage floors are in `vitest.config.ts`, just under the measured values. Use `npm run test:db` for the integration tier alone. Never point
these commands at a production database. Fixtures prepare the current schema
through the migration runner; tests for historical migrations deliberately
construct their old schema and must restore the current schema afterward.

The TypeScript emit target is ES2022, matching the test transformer; the ES2024
library declarations remain available for the supported Node 22 runtime.

## Environment

The server validates `process.env` in `src/env.ts`; it does not load `.env`
itself. Docker Compose injects configuration; the local command above explicitly
loads the parent `.env`. `npm run dev` uses the already supplied environment.
Provide the `DB_*` connection values and `ENCRYPTION_ACTIVE_KEY` (or the legacy
`AUTH_ENCRYPTION_KEY` alias). Keep the encryption key consistent with stored data.
`LISTEN_PORT` defaults to 8080 and `LISTEN_HOST` to `0.0.0.0`; `LOG_LEVEL`,
`LOG_PRETTY` and `STATIC_ROOT` control logging and the admin asset directory
(default `public/admin` under the repository root). See
[installation configuration](../docs/INSTALL.md) for the full environment setup.
