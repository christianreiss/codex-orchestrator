/**
 * HOSTS-18: "No credentials yet" counts only fleet-on engines, and the search finds a host by the
 * version it runs as well as by the version it is pinned to.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import type { HostListItem } from "#lib/api/types.ts";

registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const matchModule: string = "./host-list-match.ts";
const { hostLacksCredentials, hostMatchesQuery } = (await import(matchModule)) as typeof import("./host-list-match");

const host = (overrides: Partial<HostListItem> = {}) => ({
  id: 7, fqdn: "build-07.example.org", status: "ok", ip4: "192.0.2.7", ip6: null, engines_list: ["codex", "claude"],
  canonical_digest: "c1", claude_canonical_digest: "c2", grok_canonical_digest: null, kimi_canonical_digest: null, authed: true,
  client_version: "0.140.0", client_version_override: null, claude_client_version: "2.1.0", claude_client_version_override: null,
  grok_client_version: null, grok_client_version_override: null, kimi_client_version: null, kimi_client_version_override: null,
  ...overrides,
}) as unknown as HostListItem;

const ALL = ["codex", "claude", "grok", "kimi"];
const lacks = (h: HostListItem, fleet: string[]) => hostLacksCredentials(h, (h as unknown as { engines_list: string[] }).engines_list, fleet);
const matches = (h: HostListItem, q: string) => hostMatchesQuery(h, q, "Online");

describe("hosts list matches", () => {
  it("counts a missing credential only for engines that are on fleet-wide", () => {
    assert.equal(lacks(host(), ALL), false);
    const noClaude = host({ claude_canonical_digest: null });
    assert.equal(lacks(noClaude, ALL), true);
    // Claude switched off fleet-wide: suspended, not "no credentials yet".
    assert.equal(lacks(noClaude, ["codex", "grok", "kimi"]), false);
    // Nothing fleet-on on this host: never matches.
    assert.equal(lacks(host({ canonical_digest: null, claude_canonical_digest: null }), ["grok"]), false);
    assert.equal(lacks(host({ authed: false }), ALL), true);
    // No engine list: the Codex default.
    assert.equal(lacks(host({ engines_list: [], canonical_digest: null }), ALL), true);
  });

  it("finds a host by its installed version and by its pinned version", () => {
    const pinned = host({ client_version: "0.140.0", client_version_override: "0.139.0" });
    assert.equal(matches(pinned, "0.140.0"), true, "the version it runs");
    assert.equal(matches(pinned, "0.139.0"), true, "the version it is pinned to");
    assert.equal(matches(host({ claude_client_version_override: "2.0.9" }), "2.1.0"), true);
    assert.equal(matches(host(), "build-07"), true);
    assert.equal(matches(host(), "9.9.9"), false);
    assert.equal(matches(host(), "online"), true, "the status label");
  });
});
