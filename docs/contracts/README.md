# Interface Contracts

Machine-readable JSON schemas for the shared host API used by `cdx`, `clx`,
`cgx` and `ckx`. The fixture suite below seeds a Codex/Claude host. Each
engine’s interface contract describes its auth and configuration differences.

Current schemas:
- `auth-retrieve.schema.json` - `POST /auth` retrieve (`command=retrieve` or omitted): `data.status` = `valid|upload_required|outdated|missing`; a failed canonical is `outdated` without an `auth` blob; a Grok or Kimi `metadata_only` probe answers `available|missing` without `auth` or `canonical_digest`
- `auth-store.schema.json` - `POST /auth` store (`command=store`): `data.status` = `updated|valid|outdated`; every status carries authoritative `auth`
- `versions.schema.json` - `GET /versions`
- `sync-status.schema.json` - `POST /sync/status` (`api/src/services/host-sync.ts` with `bootstrap=false`)
- `sync-bootstrap.schema.json` - `POST /sync/bootstrap` (`api/src/services/host-sync.ts` with `bootstrap=true`), including the guarded candidate-rejection replacement signal

Contract guardrails:
- `api/test/contract/contract.test.ts` replays the recorded fixtures under `api/test/contract/fixtures/` — one per schema above — through the host-api app on the db-fake and asserts the response shape stays consistent with the captured baseline.
- The same suite takes its inventory from this directory — every `*.schema.json` here is compiled with Ajv in strict JSON Schema 2020-12 mode, must map to exactly one fixture, and must appear both in the `Current schemas:` list above and in the `Published schema` column of `api/test/contract/README.md`, so a new schema file cannot land unguarded or undocumented.
- `api/test/integration/host-api/*` exercises the live host-facing routes (`/auth`, `/sync/status`, `/sync/bootstrap`, `/versions`) on the db-fake, so the checks below run under a plain `npm test` with no database.
- Every schema is checked against a representative live response body via `assertContract` (`api/test/helpers/contract-schema.ts`):
  - `auth-retrieve.schema.json`, `auth-store.schema.json` — `auth-store.test.ts`
  - `sync-bootstrap.schema.json` — `sync-bootstrap.test.ts`
  - `sync-status.schema.json` — `sync-bootstrap.test.ts`
  - `sync-bootstrap.schema.json`, `sync-status.schema.json` — `auth-store.test.ts`
  - `auth-retrieve.schema.json`, `auth-store.schema.json`, `sync-bootstrap.schema.json`, `sync-status.schema.json` — `claude-usage-snapshot.test.ts`
  - `versions.schema.json` — `versions.test.ts`
  - `auth-retrieve.schema.json` — `login-rejection.test.ts`
- `api/test/unit/contract/contracts-doc-schema-assertions.test.ts` reads the list above and holds it both ways: every suite named there must exist under `api/test/integration/host-api/` and carry the `assertContract` call it is credited with, every schema in this directory must be listed, and every `assertContract` call site under `api/test/integration/` must be attributed to its file here — so a dropped call or a renamed suite cannot leave a schema documented as live-checked with nothing checking it.
