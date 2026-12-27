import assert from "node:assert/strict";
import { describe, it } from "node:test";

// `node --test` strips types but resolves specifiers verbatim, so the runtime
// import needs the ".ts" extension that TypeScript rejects on a static import;
// hiding it behind a variable keeps both happy. Types come from the cast.
const consequencesModule: string = "./engine-switch-consequences.ts";
const { engineSwitchConfirmCopy } = (await import(
  consequencesModule
)) as typeof import("./engine-switch-consequences");
type EngineSwitchContext = import("./engine-switch-consequences").EngineSwitchContext;

const ctx = (overrides: Partial<EngineSwitchContext> = {}): EngineSwitchContext => ({
  label: "Grok",
  command: "cgx",
  activeHosts: 4,
  routedApis: [],
  lastEnabled: false,
  ...overrides,
});

describe("engineSwitchConfirmCopy", () => {
  it("styles only the way off as destructive", () => {
    assert.equal(engineSwitchConfirmCopy(true, ctx()).destructive, false);
    assert.equal(engineSwitchConfirmCopy(false, ctx()).destructive, true);
    assert.equal(engineSwitchConfirmCopy(true, ctx()).title, "Turn on Grok for the fleet?");
    assert.equal(engineSwitchConfirmCopy(false, ctx()).title, "Turn off Grok for the fleet?");
    assert.equal(engineSwitchConfirmCopy(false, ctx()).confirmLabel, "Turn off Grok");
    assert.equal(engineSwitchConfirmCopy(true, ctx()).confirmLabel, "Turn on Grok");
  });

  it("counts the active hosts that have the engine, and drops the number rather than guess", () => {
    for (const enabling of [true, false]) {
      const text = (activeHosts: number | null) => engineSwitchConfirmCopy(enabling, ctx({ activeHosts })).consequences[0]!;
      assert.match(text(4), /^4 active hosts: cgx /);
      assert.match(text(1), /^1 active host: cgx /);
      assert.match(text(null), /^Every active host with Grok: cgx /);
      assert.doesNotMatch(text(null), /null/);
    }
  });

  it("says turning off suspends hosts without ending running sessions or deleting anything", () => {
    const copy = engineSwitchConfirmCopy(false, ctx());
    const text = [copy.description, ...copy.consequences].join("\n");
    assert.match(text, /cgx no longer starts, syncs, updates or gets messages/);
    assert.match(text, /Running sessions go on with the account they have; no new one starts/);
    assert.match(text, /Nothing is uninstalled and no sign-in is deleted/);
    assert.match(text, /accounts are no longer renewed/);
    assert.match(text, /stops checking its accounts and refuses new sign-ins and installers/);
    assert.match(text, /settings stay editable/);
  });

  it("warns about a new sign-in after a long pause in both directions", () => {
    assert.match(engineSwitchConfirmCopy(false, ctx()).consequences.join("\n"), /after a long pause they may need a new sign-in/);
    assert.match(engineSwitchConfirmCopy(true, ctx()).consequences.join("\n"), /After a long pause, check Accounts first/);
  });

  it("tells the operator turning on works at the next start or within 15 minutes", () => {
    const copy = engineSwitchConfirmCopy(true, ctx());
    assert.match(copy.consequences.join("\n"), /next start, or within 15 minutes/);
    assert.match(copy.description, /without a reinstall/);
  });

  it("names the APIs the engine answers by default, and says so when there are none", () => {
    const keys = (enabling: boolean, routedApis: string[] | null) => engineSwitchConfirmCopy(enabling, ctx({ routedApis })).consequences.find((line) => line.startsWith("API keys"));
    assert.equal(keys(false, ["/grok/v1"]), "API keys assigned to Grok get error 503, as do unassigned ones on /grok/v1.");
    assert.equal(keys(false, ["/v1", "/grok/v1"]), "API keys assigned to Grok get error 503, as do unassigned ones on /v1 and /grok/v1.");
    assert.equal(keys(false, []), "API keys assigned to Grok get error 503; no API uses it by default.");
    assert.equal(keys(true, ["/grok/v1"]), "API keys assigned to Grok work again, as do unassigned ones on /grok/v1.");
    // Unknown (still loading): never claim there are none.
    assert.equal(keys(false, null), "API keys that Grok answers, assigned to it or by default, get error 503.");
  });

  it("warns only when turning off the last engine that is on", () => {
    assert.equal(engineSwitchConfirmCopy(false, ctx()).warning, null);
    const last = engineSwitchConfirmCopy(false, ctx({ lastEnabled: true }));
    assert.match(last.warning ?? "", /last engine that is on/);
    assert.match(last.warning ?? "", /this console keeps working/);
    assert.equal(last.confirmLabel, "Turn off every engine");
    // The flag means nothing when turning on.
    assert.equal(engineSwitchConfirmCopy(true, ctx({ lastEnabled: true })).warning, null);
  });

  it("keeps every sentence short enough for one line of the dialog", () => {
    for (const enabling of [true, false]) for (const line of engineSwitchConfirmCopy(enabling, ctx({ routedApis: ["/grok/v1"] })).consequences) assert.ok(line.length <= 84, `${line.length}: ${line}`);
  });
});
