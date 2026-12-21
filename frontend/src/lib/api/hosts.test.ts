import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

import type { QueryClient } from "@tanstack/svelte-query";
import type { HostFilterId } from "./hosts";
import type { HostListItem } from "./types";

// `hosts.ts` pulls in svelte-query (whose entry point re-exports `.svelte`
// files node cannot load) and the real API client; both are only touched
// inside the query/mutation factories, so bare stubs are enough to reach the
// pure helpers at the bottom of the module.
const QUERY_STUB = "stub:svelte-query";
const CLIENT_STUB = "stub:api-client";

const queryStubSource = `
export function createQuery(options) {
  return options();
}
export function createMutation(options) {
  return options();
}
`;

const clientStubSource = `
export class ApiError extends Error {}
export const calls = [];
export const api = {
  post(path, body) {
    calls.push({ method: "POST", path, body });
    return Promise.resolve({});
  },
};
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@tanstack/svelte-query") return { url: QUERY_STUB, shortCircuit: true };
    if (specifier === "../constants/engines") return nextResolve("../constants/engines.ts", context);
    if (specifier === "./insecure-window") return nextResolve("./insecure-window.ts", context);
    if (specifier === "./client") return { url: CLIENT_STUB, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === QUERY_STUB) {
      return { format: "module", shortCircuit: true, source: queryStubSource };
    }
    if (url === CLIENT_STUB) {
      return { format: "module", shortCircuit: true, source: clientStubSource };
    }
    return nextLoad(url, context);
  },
});

// `node --test` strips types but resolves specifiers verbatim, so the runtime
// import needs the ".ts" extension that TypeScript rejects on a static import;
// hiding it behind a variable keeps both happy. Types come from the cast.
const hostsModule: string = "./hosts.ts";
const {
  withPresenceReceipt,
  hostCxxWrapperState,
  hostEngines,
  hostHasRequiredAuth,
  hostLastSeen,
  hostInstalled,
  hostLastSeenFallback,
  hostLastSeenMs,
  hostMatchesFilter,
  hostStatusKind,
  HOST_STATUS_PILL,
  hostStatusLabel,
  isInsecureWindowActive,
  createHostEnginesMutation,
  createSecureToggleMutation,
  createGrokVersionMutation,
  createKimiVersionMutation,
  createModelOverrideMutation,
  parseSecretScopeDraft,
} = (await import(hostsModule)) as typeof import("./hosts");

const attentionModule: string = "../components/hosts/hostAttention.ts";
const { hostAttention, attentionCount } = (await import(attentionModule)) as typeof import("../components/hosts/hostAttention");
const engineInfoModule: string = "../components/hosts/hostEngineInfo.ts";
const { hostEngineInfo, engineRowNote } = (await import(engineInfoModule)) as typeof import("../components/hosts/hostEngineInfo");

const clientModule: string = CLIENT_STUB;
const { calls } = (await import(clientModule)) as {
  calls: Array<{ method: string; path: string; body: unknown }>;
};

/** Fixed reference point for the assertions that drive the online window themselves. */
const NOW = Date.parse("2026-07-29T12:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();

/** A healthy codex-only host, seen just now. Tests override what they exercise. */
function makeHost(overrides: Partial<HostListItem> = {}): HostListItem {
  const readiness = { state: "inactive", reasons: ["not_assigned"], cli_version: null, cli_target: null, wrapper_version: null, wrapper_target: null } as const;
  return {
    id: 1,
    fqdn: "host.example.com",
    status: "ok",
    presence: "online",
    presence_heartbeat_at: new Date().toISOString(),
    last_contact_at: new Date().toISOString(),
    engine_readiness: { codex: { ...readiness, state: "ready", reasons: [] }, claude: { ...readiness, reasons: [...readiness.reasons] }, grok: { ...readiness, reasons: [...readiness.reasons] }, kimi: { ...readiness, reasons: [...readiness.reasons] } },
    last_refresh: null,
    claude_last_refresh: null,
    grok_last_refresh: null,
    kimi_last_refresh: null,
    updated_at: new Date().toISOString(),
    created_at: "2026-07-01T00:00:00.000Z",
    client_version: null,
    claude_client_version: null,
    grok_client_version: null,
    kimi_client_version: null,
    client_version_override: null,
    claude_client_version_override: null,
    grok_client_version_override: null,
    kimi_client_version_override: null,
    wrapper_version: null,
    claude_wrapper_version: null,
    grok_wrapper_version: null,
    kimi_wrapper_version: null,
    api_calls: 0,
    ip4: null,
    ip6: null,
    allow_roaming_ips: false,
    secure: true,
    vip: false,
    insecure_enabled_until: null,
    insecure_grace_until: null,
    insecure_window_minutes: null,
    curl_insecure: false,
    browseros_mcp_enabled: false,
    wrapper_canary: false,
    last_cron_check: null,
    reverse_dns_mode: null,
    lane_preference: null,
    model_override: null,
    reasoning_effort_override: null,
    claude_model_override: null,
    claude_reasoning_effort_override: null,
    grok_model_override: null,
    kimi_model_override: null,
    grok_reasoning_effort_override: null,
    kimi_reasoning_effort_override: null,
    engines: "codex",
    engines_list: ["codex"],
    auto_update_override: null,
    launch_picker_override: null,
    cxx_update: null,
    canonical_digest: "sha256:codex",
    claude_canonical_digest: null,
    grok_canonical_digest: null,
    kimi_canonical_digest: null,
    recent_digests: [],
    claude_recent_digests: [],
    grok_recent_digests: [],
    kimi_recent_digests: [],
    authed: true,
    auth_outdated: false,
    config_version: 0,
    installer_used_at: null,
    installer_expires_at: null,
    ...overrides,
  };
}

describe("Agent Messaging host control", () => {
  it("refreshes Agent Messaging when host security or engine eligibility changes", async () => {
    calls.length = 0;
    const invalidations: unknown[][] = [];
    const qc = {
      invalidateQueries({ queryKey }: { queryKey: unknown[] }) {
        invalidations.push(queryKey);
        return Promise.resolve();
      },
    } as unknown as QueryClient;
    const secure = createSecureToggleMutation(qc) as unknown as {
      mutationFn: (vars: { id: number; value: boolean }) => Promise<unknown>;
      onSettled: (data: unknown, error: unknown, vars: { id: number; value: boolean }) => void;
    };
    const engines = createHostEnginesMutation(qc) as unknown as {
      mutationFn: (vars: { id: number; engines: Array<"codex" | "claude"> }) => Promise<unknown>;
      onSettled: (
        data: unknown,
        error: unknown,
        vars: { id: number; engines: Array<"codex" | "claude"> },
      ) => void;
    };

    await secure.mutationFn({ id: 42, value: false });
    secure.onSettled(undefined, undefined, { id: 42, value: false });
    await engines.mutationFn({ id: 42, engines: ["claude"] });
    engines.onSettled(undefined, undefined, { id: 42, engines: ["claude"] });

    assert.deepEqual(calls, [
      { method: "POST", path: "/admin/hosts/42/secure", body: { secure: false } },
      { method: "POST", path: "/admin/hosts/42/engines", body: { engines: ["claude"] } },
    ]);
    assert.deepEqual(invalidations, [
      ["hosts", "detail", "42"],
      ["hosts", "list"],
      ["agent-messaging"],
      ["hosts", "detail", "42"],
      ["hosts", "list"],
      ["agent-messaging"],
    ]);
  });
});

describe("hostCxxWrapperState", () => {
  it("renders one shared version when both engine reports agree", () => {
    assert.deepEqual(
      hostCxxWrapperState(
        makeHost({
          engines: "codex,claude",
          engines_list: ["codex", "claude"],
          wrapper_version: "0.7.0",
          claude_wrapper_version: "0.7.0",
        }),
      ),
      { display: "0.7.0", drift: false },
    );
  });

  it("labels mismatched dual-engine telemetry as migration drift", () => {
    assert.deepEqual(
      hostCxxWrapperState(
        makeHost({
          engines: "codex,claude",
          engines_list: ["codex", "claude"],
          wrapper_version: "0.7.0",
          claude_wrapper_version: "0.6.55",
        }),
      ),
      {
        display: "Codex 0.7.0 · Claude 0.6.55 (migration drift)",
        drift: true,
      },
    );
  });

  it("does not invent drift for a single-engine host", () => {
    assert.deepEqual(
      hostCxxWrapperState(
        makeHost({ wrapper_version: "0.7.0", claude_wrapper_version: "0.6.55" }),
      ),
      { display: "0.7.0", drift: false },
    );
  });
});

describe("isInsecureWindowActive", () => {
  it("is false for a secure host even with a live deadline", () => {
    assert.equal(
      isInsecureWindowActive({ secure: true, insecure_enabled_until: iso(Date.now() + 60_000) }),
      false,
    );
  });

  it("is false when no deadline is set", () => {
    assert.equal(isInsecureWindowActive({ secure: false, insecure_enabled_until: null }), false);
    assert.equal(isInsecureWindowActive({ secure: false }), false);
  });

  it("is false when the deadline does not parse", () => {
    assert.equal(
      isInsecureWindowActive({ secure: false, insecure_enabled_until: "whenever" }),
      false,
    );
  });

  it("is false for a deadline in the past and true for one in the future", () => {
    assert.equal(
      isInsecureWindowActive({ secure: false, insecure_enabled_until: iso(Date.now() - 1_000) }),
      false,
    );
    assert.equal(
      isInsecureWindowActive({ secure: false, insecure_enabled_until: iso(Date.now() + 60_000) }),
      true,
    );
  });
});

describe("hostEngines", () => {
  it("prefers the structured list over the comma string", () => {
    assert.deepEqual(hostEngines({ engines_list: ["claude"], engines: "codex" }), ["claude"]);
  });

  it("falls back to the comma string, trimming each entry", () => {
    assert.deepEqual(hostEngines({ engines: " codex , claude " }), [
      "codex",
      "claude",
    ]);
  });

  it("is empty when neither carries an engine", () => {
    assert.deepEqual(hostEngines({ engines_list: [], engines: "" }), []);
    assert.deepEqual(hostEngines({ engines_list: [], engines: "   " }), []);
  });
});

describe("hostLastSeenMs", () => {
  it("uses genuine contact rather than row edits or token mint times", () => {
    assert.equal(hostLastSeenMs(makeHost({ last_contact_at: iso(NOW), updated_at: iso(NOW + 86400000), last_refresh: iso(NOW + 86400000) })), NOW);
    assert.equal(hostLastSeenMs({ updated_at: iso(NOW), last_refresh: iso(NOW) }), null);
    assert.equal(hostLastSeenMs({ last_contact_at: "never" }), null);
  });
});

describe("hostHasRequiredAuth", () => {
  // Codex and Claude hosts: the Grok and Kimi digests are null, as the API sends them.
  const auth = (host: Omit<Parameters<typeof hostHasRequiredAuth>[0], "grok_canonical_digest" | "kimi_canonical_digest">) =>
    hostHasRequiredAuth({ grok_canonical_digest: null, kimi_canonical_digest: null, ...host });
  const digests = { canonical_digest: "sha256:codex", claude_canonical_digest: "sha256:claude" };

  it("is false whenever the backend already says unauthed", () => {
    assert.equal(
      auth({
        engines_list: ["codex"],
        engines: "codex",
        authed: false,
        ...digests,
      }),
      false,
    );
  });

  it("treats an engine-less host as codex-only", () => {
    assert.equal(
      auth({
        engines_list: [],
        engines: "",
        authed: true,
        canonical_digest: "sha256:codex",
        claude_canonical_digest: null,
      }),
      true,
    );
    assert.equal(
      auth({
        engines_list: [],
        engines: "",
        authed: true,
        canonical_digest: null,
        claude_canonical_digest: "sha256:claude",
      }),
      false,
    );
  });

  it("checks only the codex digest for a codex-only host", () => {
    const codexOnly = { engines_list: ["codex"] as string[], engines: "codex", authed: true };
    assert.equal(
      auth({
        ...codexOnly,
        canonical_digest: "sha256:codex",
        claude_canonical_digest: null,
      }),
      true,
    );
    assert.equal(
      auth({
        ...codexOnly,
        canonical_digest: null,
        claude_canonical_digest: "sha256:claude",
      }),
      false,
    );
  });

  it("checks only the claude digest for a claude-only host", () => {
    const claudeOnly = { engines_list: ["claude"] as string[], engines: "claude", authed: true };
    assert.equal(
      auth({
        ...claudeOnly,
        canonical_digest: null,
        claude_canonical_digest: "sha256:claude",
      }),
      true,
    );
    assert.equal(
      auth({
        ...claudeOnly,
        canonical_digest: "sha256:codex",
        claude_canonical_digest: null,
      }),
      false,
      "a codex digest must not vouch for a claude host",
    );
  });

  it("demands both digests from a dual-engine host", () => {
    const dual = {
      engines_list: ["codex", "claude"] as string[],
      engines: "codex,claude",
      authed: true,
    };
    assert.equal(auth({ ...dual, ...digests }), true);
    assert.equal(
      auth({ ...dual, canonical_digest: "sha256:codex", claude_canonical_digest: null }),
      false,
    );
    assert.equal(
      auth({ ...dual, canonical_digest: null, claude_canonical_digest: "sha256:claude" }),
      false,
    );
    assert.equal(
      auth({ ...dual, canonical_digest: null, claude_canonical_digest: null }),
      false,
    );
  });

  it("has no digest to demand for an engine it does not know", () => {
    assert.equal(
      auth({
        engines_list: ["gemini"],
        engines: "gemini",
        authed: true,
        canonical_digest: null,
        claude_canonical_digest: null,
      }),
      true,
    );
  });
});

describe("hostStatusKind", () => {
  it("keeps idle connection-owned presence until an owner transition", () => {
    const host = makeHost({ presence_source: "connection", presence: "online", presence_heartbeat_at: iso(NOW - 86400000) });
    assert.equal(hostStatusKind(host, NOW + 86400000), "online");
    assert.equal(hostStatusKind({ ...host, presence: "offline" }, NOW), "offline");
  });
  it("honors disabled/offline state regardless of heartbeat", () => {
    for (const status of ["offline", "stale", "disabled", "OFFLINE"]) assert.equal(hostStatusKind(makeHost({ status })), "offline");
  });
  it("keeps connection state independent of auth readiness", () => {
    assert.equal(hostStatusKind(makeHost({ canonical_digest: null })), "online");
  });
  it("expires exactly at 45 seconds", () => {
    const host = makeHost({ presence_heartbeat_at: iso(NOW - 45_000) });
    assert.equal(hostStatusKind(host, NOW - 1), "online");
    assert.equal(hostStatusKind(host, NOW), "offline");
  });
  it("rejects missing, malformed, future or server-offline evidence", () => {
    for (const value of [null, "never", iso(NOW + 1)]) assert.equal(hostStatusKind(makeHost({ presence_heartbeat_at: value }), NOW), "offline");
    assert.equal(hostStatusKind(makeHost({ presence: "offline", presence_heartbeat_at: iso(NOW) }), NOW), "offline");
    assert.equal(hostStatusKind(makeHost({ presence: undefined, updated_at: iso(NOW), last_refresh: iso(NOW) }), NOW), "offline");
  });
  it("ages a server snapshot despite browser clock skew", () => {
    const host = makeHost({ presence_observed_at: iso(NOW), presence_heartbeat_at: iso(NOW), presence_received_at: NOW + 86400000 });
    assert.equal(hostStatusKind(host, NOW + 86400000 + 44000), "online");
    assert.equal(hostStatusKind(host, NOW + 86400000 + 45000), "offline");
  });
});

describe("presence snapshot receipts", () => {
  it("does not renew evidence when a cached response is fetched again", () => {
    const original = withPresenceReceipt(makeHost({ presence_observed_at: iso(NOW), presence_heartbeat_at: iso(NOW) }), undefined, NOW + 1000000);
    const repeated = withPresenceReceipt(original, original, NOW + 1000000 + 60000);
    assert.equal(repeated.presence_received_at, original.presence_received_at);
    assert.equal(hostStatusKind(repeated, NOW + 1000000 + 60000), "offline");
  });
});

describe("hostLastSeen", () => {
  it("shows exact authenticated contact even when no agent is connected", () => {
    const host = makeHost({ last_contact_at: iso(NOW - 60000), presence: "offline" });
    assert.equal(hostLastSeen(host), iso(NOW - 60000));
    assert.equal(hostStatusKind(host, NOW), "offline");
    assert.equal(hostLastSeen({}), null);
  });
});

describe("hostMatchesFilter", () => {
  it("passes everything through the all chip and any unknown chip", () => {
    const host = makeHost({ status: "offline" });
    const unknown: string = "bogus";
    assert.equal(hostMatchesFilter(host, "all"), true);
    assert.equal(hostMatchesFilter(host, unknown as HostFilterId), true);
  });

  it("splits the online and offline chips by status kind", () => {
    const online = makeHost();
    const offline = makeHost({ status: "offline" });
    assert.equal(hostMatchesFilter(online, "online"), true);
    assert.equal(hostMatchesFilter(online, "offline"), false);
    assert.equal(hostMatchesFilter(offline, "offline"), true);
    assert.equal(hostMatchesFilter(offline, "online"), false);
  });

  it("keeps auth readiness separate from online/offline filtering", () => {
    const host = makeHost({ canonical_digest: null });
    assert.equal(hostMatchesFilter(host, "online"), true);
    assert.equal(hostMatchesFilter(host, "offline"), false);
    assert.equal(hostMatchesFilter(host, "unprovisioned"), true);
  });

  it("matches the secure chip on the flag alone", () => {
    assert.equal(hostMatchesFilter(makeHost({ secure: true }), "secure"), true);
    assert.equal(hostMatchesFilter(makeHost({ secure: false }), "secure"), false);
  });

  it("matches the insecure chip on either arm of the disjunction", () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    assert.equal(hostMatchesFilter(makeHost({ secure: false }), "insecure"), true);
    assert.equal(
      hostMatchesFilter(makeHost({ secure: false, insecure_enabled_until: future }), "insecure"),
      true,
    );
    // The window arm only ever fires for a host that is already non-secure —
    // `isInsecureWindowActive` bails out on `secure`, so a secure host with a
    // live deadline stays out of the chip.
    assert.equal(
      hostMatchesFilter(makeHost({ secure: true, insecure_enabled_until: future }), "insecure"),
      false,
    );
  });

  it("matches the unprovisioned chip on missing auth", () => {
    assert.equal(hostMatchesFilter(makeHost(), "unprovisioned"), false);
    assert.equal(hostMatchesFilter(makeHost({ authed: false }), "unprovisioned"), true);
  });

  it("matches the vip and roaming chips on their flags", () => {
    assert.equal(hostMatchesFilter(makeHost({ vip: true }), "vip"), true);
    assert.equal(hostMatchesFilter(makeHost({ vip: false }), "vip"), false);
    assert.equal(hostMatchesFilter(makeHost({ allow_roaming_ips: true }), "roaming"), true);
    assert.equal(hostMatchesFilter(makeHost({ allow_roaming_ips: false }), "roaming"), false);
  });
});


describe("Grok host integration", () => {
  const grok = () => makeHost({ engines: "grok", engines_list: ["grok"], canonical_digest: null,
    grok_canonical_digest: "grok-auth", grok_wrapper_version: "0.8.0", grok_last_refresh: iso(NOW), updated_at: iso(NOW - 120_000) });
  it("recognizes Grok-only authentication and refresh telemetry", () => {
    assert.equal(hostHasRequiredAuth(grok()), true);
    assert.equal(hostHasRequiredAuth({ ...grok(), grok_canonical_digest: null }), false);
    assert.equal(hostLastSeenMs({ ...grok(), last_contact_at: iso(NOW - 86400000) }), NOW - 86400000);
    assert.deepEqual(hostCxxWrapperState(grok()), { display: "0.8.0", drift: false });
  });
  it("requires every enabled engine auth and names Grok wrapper drift", () => {
    const host = { ...grok(), engines_list: ["codex", "grok"], canonical_digest: "codex-auth", wrapper_version: "0.7.0" };
    assert.equal(hostHasRequiredAuth(host), true);
    assert.equal(hostHasRequiredAuth({ ...host, grok_canonical_digest: null }), false);
    assert.deepEqual(hostCxxWrapperState(host), { display: "Codex 0.7.0 · Grok 0.8.0 (migration drift)", drift: true });
  });
  it("sends only the intended Grok model override or effort clear", async () => {
    calls.length = 0;
    const qc = { invalidateQueries() {} } as unknown as QueryClient;
    const mutation = createModelOverrideMutation(qc) as unknown as { mutationFn: (vars: unknown) => Promise<unknown> };
    await mutation.mutationFn({ id: 42, engine: "grok", model: "grok-4.6" });
    await mutation.mutationFn({ id: 42, engine: "grok", reasoning_effort: null });
    const version = createGrokVersionMutation(qc) as unknown as { mutationFn: (vars: unknown) => Promise<unknown> };
    await version.mutationFn({ id: 42, version: "1.0.46" });
    assert.deepEqual(calls, [
      { method: "POST", path: "/admin/hosts/42/model", body: { grok_model_override: "grok-4.6" } },
      { method: "POST", path: "/admin/hosts/42/model", body: { grok_reasoning_effort_override: null } },
      { method: "POST", path: "/admin/hosts/42/grok-version", body: { selection: "1.0.46" } },
    ]);
  });
});

describe("Kimi Code host integration", () => {
  const kimi = () => makeHost({ engines: "kimi", engines_list: ["kimi"], canonical_digest: null,
    kimi_canonical_digest: "kimi-auth", kimi_wrapper_version: "0.8.0", kimi_last_refresh: iso(NOW), updated_at: iso(NOW - 120_000) });
  it("recognizes Kimi Code-only authentication and refresh telemetry", () => {
    assert.equal(hostHasRequiredAuth(kimi()), true);
    assert.equal(hostHasRequiredAuth({ ...kimi(), kimi_canonical_digest: null }), false);
    assert.equal(hostLastSeenMs({ ...kimi(), last_contact_at: iso(NOW - 86400000) }), NOW - 86400000);
    assert.deepEqual(hostCxxWrapperState(kimi()), { display: "0.8.0", drift: false });
  });
  it("requires every enabled engine auth and names Kimi Code wrapper drift", () => {
    const host = { ...kimi(), engines_list: ["codex", "kimi"], canonical_digest: "codex-auth", wrapper_version: "0.7.0" };
    assert.equal(hostHasRequiredAuth(host), true);
    assert.equal(hostHasRequiredAuth({ ...host, kimi_canonical_digest: null }), false);
    assert.deepEqual(hostCxxWrapperState(host), { display: "Codex 0.7.0 · Kimi Code 0.8.0 (migration drift)", drift: true });
  });
  it("sends only the intended Kimi Code model override or effort clear", async () => {
    calls.length = 0;
    const qc = { invalidateQueries() {} } as unknown as QueryClient;
    const mutation = createModelOverrideMutation(qc) as unknown as { mutationFn: (vars: unknown) => Promise<unknown> };
    await mutation.mutationFn({ id: 42, engine: "kimi", model: "kimi-k3" });
    await mutation.mutationFn({ id: 42, engine: "kimi", reasoning_effort: null });
    const version = createKimiVersionMutation(qc) as unknown as { mutationFn: (vars: unknown) => Promise<unknown> };
    await version.mutationFn({ id: 42, version: "1.0.46" });
    assert.deepEqual(calls, [
      { method: "POST", path: "/admin/hosts/42/model", body: { kimi_model_override: "kimi-k3" } },
      { method: "POST", path: "/admin/hosts/42/model", body: { kimi_reasoning_effort_override: null } },
      { method: "POST", path: "/admin/hosts/42/kimi-version", body: { selection: "1.0.46" } },
    ]);
  });
});

describe("parseSecretScopeDraft", () => {
  it("splits on lines and commas, trims and drops blanks", () => {
    assert.deepEqual(parseSecretScopeDraft(" tower.* \n\n gh-pat, wiki ,\n"), ["tower.*", "gh-pat", "wiki"]);
    assert.deepEqual(parseSecretScopeDraft("   \n"), []);
  });
});

describe("a host that was never installed", () => {
  const fresh = (overrides: Partial<HostListItem> = {}) =>
    makeHost({ presence: "offline", presence_heartbeat_at: null, last_contact_at: null, authed: false, ...overrides });

  it("is not installed yet, never offline, until its first contact", () => {
    assert.equal(hostStatusKind(fresh(), NOW), "not-installed");
    assert.equal(hostStatusLabel(fresh()), "Not installed yet");
    // Seen once and gone: that is Offline.
    assert.equal(hostStatusKind(fresh({ last_contact_at: iso(NOW - 3600_000) }), NOW), "offline");
    // Online (a live connection) with no stored contact time is online.
    assert.equal(hostStatusKind(makeHost({ presence_source: "connection", presence: "online", last_contact_at: null }), NOW), "online");
  });

  it("trusts the API's installed flag: a host that ran once but has no contact time left is offline, last contact unknown", () => {
    const old = fresh({ installed: true });
    assert.equal(hostInstalled(old), true);
    assert.equal(hostStatusKind(old, NOW), "offline");
    assert.equal(hostLastSeenFallback(old), "Unknown");
    assert.equal(hostInstalled(fresh({ installed: false })), false);
    assert.equal(hostStatusKind(fresh({ installed: false }), NOW), "not-installed");
    assert.equal(hostLastSeenFallback(fresh({ installed: false })), "Never");
    // Without the flag (an older API) a contact time is the evidence.
    assert.equal(hostLastSeenFallback(fresh()), "Never");
  });

  it("is not in the Offline bucket (D-24): Offline means seen before and gone, never-installed hosts sit under Needs attention", () => {
    assert.equal(hostMatchesFilter(fresh(), "offline", NOW), false);
    assert.equal(hostMatchesFilter(fresh(), "online", NOW), false);
    assert.equal(hostMatchesFilter(fresh({ last_contact_at: iso(NOW - 3600_000) }), "offline", NOW), true);
  });

  it("renders in the contract's one tone, the warning of its Needs attention verdict", () => {
    const contract = JSON.parse(readFileSync(new URL("../../../../docs/contracts/status-terms.json", import.meta.url), "utf8")) as { groups: { host_state: Record<string, { en: string; tone: string | null }> } };
    const term = contract.groups.host_state.not_installed!;
    assert.deepEqual(HOST_STATUS_PILL["not-installed"], { tone: term.tone, label: term.en });
    assert.equal(term.tone, contract.groups.host_state.needs_you!.tone);
    // C1: neither the normal state nor a self-resolving one is a warning.
    assert.equal(HOST_STATUS_PILL.online.tone, "plain");
    assert.equal(HOST_STATUS_PILL.offline.tone, "muted");
  });
});

describe("hostAttention: calls to action only", () => {
  const readiness = (state: "ready" | "attention", reasons: string[] = []) => ({ state, reasons, cli_version: "1", cli_target: "2", wrapper_version: "1", wrapper_target: "2" }) as never;
  const ids = (host: HostListItem, ctx = {}) => hostAttention(host, { now: NOW, ...ctx }).map((item) => item.id);

  it("is empty for a healthy host", () => {
    assert.deepEqual(hostAttention(makeHost(), { now: NOW }), []);
  });

  it("holds an access request, with Review", () => {
    const items = hostAttention(makeHost(), { pendingApproval: true, now: NOW });
    assert.deepEqual(items.map((item) => [item.id, item.fix, item.action]), [["access-request", "review-access", "Review request"]]);
    assert.equal(items[0].text, "Waiting for your approval to connect");
    assert.equal(attentionCount(items), 1);
  });

  it("holds a never-contacted host as Install command", () => {
    const fresh = makeHost({ presence: "offline", presence_heartbeat_at: null, last_contact_at: null, authed: false });
    const items = hostAttention(fresh, { now: NOW });
    assert.deepEqual(items.map((item) => [item.id, item.fix, item.action, item.text]), [["not-installed", "install", "Show install command", "Run the install command on the machine"]]);
    assert.equal(attentionCount(items), 1);
  });

  it("can hold both at once: the request first", () => {
    const fresh = makeHost({ presence: "offline", presence_heartbeat_at: null, last_contact_at: null });
    assert.deepEqual(ids(fresh, { pendingApproval: true }), ["access-request", "not-installed"]);
  });

  it("does not hold an offline host or an open temporary-access window", () => {
    assert.deepEqual(ids(makeHost({ presence: "offline", presence_heartbeat_at: null, last_contact_at: iso(NOW - 3 * 3600_000) })), []);
    assert.deepEqual(ids(makeHost({ secure: false, insecure_enabled_until: iso(NOW + 600_000) })), []);
  });

  it("does not hold credentials, versions or fleet-disabled engines", () => {
    assert.deepEqual(ids(makeHost({ authed: false })), []);
    assert.deepEqual(ids(makeHost({ auth_outdated: true })), []);
    assert.deepEqual(ids(makeHost({ engines: "codex,claude", engines_list: ["codex", "claude"], claude_canonical_digest: null })), []);
    const drifted = makeHost({ engine_readiness: { ...makeHost().engine_readiness, codex: readiness("attention", ["cli_outdated", "wrapper_outdated"]) } });
    assert.deepEqual(ids(drifted), []);
    assert.deepEqual(ids(makeHost({ wrapper_version: "0.9.1", claude_wrapper_version: "0.9.2", engines: "codex,claude", engines_list: ["codex", "claude"] })), []);
  });
});

describe("engineRowNote: one engine's facts on its row", () => {
  const detail = (overrides: Partial<HostListItem> = {}) => makeHost(overrides) as unknown as import("./types").HostDetail;
  const withReadiness = (cli_version: string | null, cli_target: string | null) => {
    const base = makeHost();
    return { ...base.engine_readiness, codex: { ...base.engine_readiness.codex, cli_version, cli_target } as never };
  };

  it("shows the installed version beside the target, or beside the pin", () => {
    assert.equal(engineRowNote(detail({ client_version: "1.0.0", engine_readiness: withReadiness("1.0.0", "1.0.2") }), "codex", NOW), "Version 1.0.0 · target 1.0.2");
    assert.equal(engineRowNote(detail({ client_version: "1.0.0", client_version_override: "1.0.1" }), "codex", NOW), "Version 1.0.0 · pinned to 1.0.1");
  });

  it("names an engine that has no credentials yet on its own row only", () => {
    const host = detail({ engines: "codex,claude", engines_list: ["codex", "claude"], claude_canonical_digest: null, claude_client_version: "2.0.0" });
    assert.match(engineRowNote(host, "claude", NOW), /No credentials yet$/);
    assert.doesNotMatch(engineRowNote(host, "codex", NOW), /credentials/);
    assert.deepEqual(hostEngineInfo(host, [], NOW), []);
  });

  it("says nothing about credentials for a host that never connected", () => {
    const host = detail({ presence: "offline", last_contact_at: null, canonical_digest: null });
    assert.doesNotMatch(engineRowNote(host, "codex", NOW), /credentials/);
  });

  it("leaves an engine that is not on the host without a credentials note", () => {
    assert.equal(engineRowNote(detail(), "grok", NOW), "Not installed");
  });
});

describe("hostEngineInfo: plain information, never counted", () => {
  const detail = (overrides: Partial<HostListItem> = {}) => makeHost(overrides) as unknown as import("./types").HostDetail;

  it("is empty for a healthy host", () => {
    assert.deepEqual(hostEngineInfo(detail(), [], NOW), []);
  });

  it("reads credentials, versions and fleet-disabled engines as notes", () => {
    const base = makeHost();
    const host = detail({
      auth_outdated: true,
      engines: "codex,grok",
      engines_list: ["codex", "grok"],
      engine_readiness: { ...base.engine_readiness, codex: { state: "attention", reasons: ["cli_outdated", "wrapper_outdated"], cli_version: "1", cli_target: "2", wrapper_version: "1", wrapper_target: "2" } as never },
    });
    const texts = hostEngineInfo(host, ["grok"], NOW).map((note) => note.text);
    assert.deepEqual(texts, [
      "Credentials are older than the fleet's. The host updates them on its next run.",
      "Host agent (cxx) is not at the target version",
      "Grok is switched off fleet-wide, so this host does not run or sync it",
    ]);
  });

  it("names the Claude accounts its sessions use without usage reports (2026-12-15)", () => {
    const silence = (label: string, id: number) => ({ account_id: id, account_label: label, since: iso(NOW - 30 * 3_600_000), last_reading_at: iso(NOW - 47 * 3_600_000) });
    const one = detail({ claude_usage_silence: [silence("Buffies", 10)] } as Partial<HostListItem>);
    assert.deepEqual(hostEngineInfo(one, [], NOW), [{ id: "claude-usage-silent", text: "This host reports no usage for Buffies; readings may be behind" }]);
    const two = detail({ claude_usage_silence: [silence("ICS", 9), silence("Buffies", 10)] } as Partial<HostListItem>);
    assert.equal(hostEngineInfo(two, [], NOW)[0]?.text, "This host reports no usage for ICS and Buffies; readings may be behind");
    assert.deepEqual(hostEngineInfo(detail({ claude_usage_silence: [] } as Partial<HostListItem>), [], NOW), []);
  });
});
