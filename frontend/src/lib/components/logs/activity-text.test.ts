import assert from "node:assert/strict";
import { describe as suite, it } from "node:test";

const modulePath: string = "./activity-text.ts";
const { describe, plain, groupLabel } = (await import(modulePath)) as typeof import("./activity-text");

const names = {
  host: (id: string) => ({ "2": "kestrel.example.net" })[id],
  account: (id: string) => ({ "1": "Engineering", "3": "Reviews" })[id],
};
const entry = (action: string, details: unknown = {}, host_id: number | null = null, engine: string | null = null) =>
  describe({ id: 1, host_id, action, details: typeof details === "string" ? details : JSON.stringify(details), created_at: "2026-11-30T09:00:00Z", engine }, names);
const words = (...args: Parameters<typeof entry>) => plain(entry(...args).parts);

suite("activity sentences", () => {
  it("says what changed, with the object as a link", () => {
    assert.equal(words("admin.engine.state", { engine: "grok", enabled: false }), "Grok switched off");
    assert.equal(words("admin.auto_update", { enabled: true }), "Automatic updates switched on");
    // `disabled` and `silent` record the opposite of each other.
    assert.equal(words("admin.api.state", { disabled: true }), "All APIs switched off");
    assert.equal(words("admin.cdx_silent", { silent: true }), "Codex silent start switched on");
    assert.deepEqual(entry("admin.host.vip", { fqdn: "kestrel.example.net", vip: true }, 2).parts[0], { text: "kestrel.example.net", mono: true, href: "/hosts/2" });
  });

  it("names what was added to or removed from a host", () => {
    assert.equal(words("admin.host.engines", { fqdn: "a.example.net", previous: ["codex"], engines: ["codex", "grok", "kimi"] }), "Grok and Kimi Code added to a.example.net");
    assert.equal(words("admin.host.engines_added", { fqdn: "a.example.net", previous: "codex,grok", engines: "codex" }), "Grok removed from a.example.net");
    assert.equal(words("admin.host.engines", { fqdn: "a.example.net", previous: ["codex"], engines: ["grok"] }), "Engines of a.example.net changed");
  });

  it("links only what still exists", () => {
    const gone = entry("host.pruned", { fqdn: "old.example.net" }, 41);
    assert.equal(plain(gone.parts), "old.example.net removed by the clean-up");
    assert.equal((gone.parts[0] as { href?: string }).href, undefined);
    assert.equal(words("provider_account.quota_exhausted", { engine: "claude", account_id: 9 }), "Claude account #9 reached its limit");
    assert.equal(words("provider_account.quota_exhausted", { engine: "claude", account_id: 1 }), "Claude Engineering reached its limit");
  });

  it("names the host of a row whose words are about something else, once", () => {
    assert.equal(words("shared_memory.write", { slug: "deploy.runbook" }, 2), "Shared memory deploy.runbook saved on kestrel.example.net");
    assert.equal(words("admin.host.secure", { fqdn: "kestrel.example.net", secure: false }, 2), "kestrel.example.net is no longer a trusted host");
    assert.equal(words("shared_memory.write", { slug: "x" }, 77), "Shared memory x saved on Host #77");
  });

  it("reads families of actions and actions it has never seen", () => {
    assert.equal(words("claude.auth.refresh.accepted", { account_id: 1 }), "Sign-in of Claude Engineering renewed");
    assert.equal(words("openai.key.toggle", { key_id: 4, active: false }), "API key #4 switched off");
    assert.equal(words("project.todo.done", { slug: "checkout", todo_id: 7 }), "Task #7 in checkout done");
    assert.equal(words("project.memory.updated", { slug: "checkout", key: "deploy" }), "Note deploy in checkout updated");
    assert.equal(words("admin.skill.update", { slug: "review-guide" }), "Skill review-guide updated");
    assert.equal(words("something_new"), "Something new changed");
  });

  it("survives details that are not an object", () => {
    assert.equal(words("host.created", "not json"), "A host added");
    assert.equal(words("host.created", "null", 2), "kestrel.example.net added");
    assert.deepEqual(entry("admin.theme", "[1,2]").facts, []);
  });
});

suite("activity details", () => {
  it("shows values before and after in every shape the log uses", () => {
    assert.deepEqual(entry("admin.host.engines", { fqdn: "a", previous: ["codex"], engines: ["codex", "grok"] }).changes, [{ label: "Engines", before: "Codex", after: "Codex, Grok" }]);
    assert.deepEqual(entry("account.live_switch.updated", { engine: "codex", before: false, after: true }).changes, [{ label: "Value", before: "Off", after: "On" }]);
    assert.deepEqual(entry("account.policy.updated", { engine: "claude", before: { drain_percent: 90, spread: true }, after: { drain_percent: 95, spread: true } }).changes, [{ label: "Drain", before: "90 %", after: "95 %" }]);
    assert.deepEqual(entry("provider_account.switch_requested", { engine: "claude", from_account_id: 1, to_account_id: 3 }).changes, [{ label: "Account", before: "Engineering", after: "Reviews" }]);
    assert.deepEqual(entry("admin.api.surface_source", { surface: "openai", source: "upstream", previous: "emulated", fallback: null, previous_fallback: null }).changes, [{ label: "Source", before: "emulated", after: "upstream" }]);
    assert.deepEqual(entry("admin.model_tiers", { changes: [{ engine: "codex", model: "m", from: 3, to: 4 }] }).changes, [{ label: "m", before: "3", after: "4" }]);
  });

  it("keeps everything else it was given, and never invents who did it", () => {
    const known = entry("admin.engine.state", { engine: "grok", enabled: false, previous: true, actor: "Ada", hosts_suspended: 3 });
    assert.equal(known.actor, "Ada");
    assert.deepEqual(known.facts, [{ label: "Engine", value: "Grok" }, { label: "Hosts suspended", value: "3" }]);
    assert.equal(entry("wrapper.rollout.canary", { enabled: true, by: "ada" }).actor, "ada");
    assert.equal(entry("admin.auto_update", { enabled: true }).actor, null);
  });

  it("calls a group by its name and leaves a longer prefix from an old link alone", () => {
    assert.equal(groupLabel("provider_account"), "Accounts at work");
    assert.equal(groupLabel("claude"), "Claude");
    assert.equal(groupLabel("admin.host"), "admin.host");
    assert.equal(groupLabel("brand_new"), "Brand new");
  });
});
