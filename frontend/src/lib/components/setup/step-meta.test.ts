import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stepMeta, type StepMetaContext } from "./step-meta.ts";

const ctx: StepMetaContext = { ownerCreated: true, authHasInput: false, authOpen: false, defaultsRefused: false, rulesByHand: false, hostHasInput: false, hostInstalling: false, hostReady: null, agentName: null };

describe("the model defaults step", () => {
  // The Codex default is what turns skills, memory, projects and secrets on, so there is nothing to skip.
  it("offers no Skip and says that its button saves", () => {
    const meta = stepMeta("defaults", ctx);
    assert.equal(meta.skippable, false);
    assert.equal(meta.nextLabel, "Save and continue");
  });
  it("lets the operator past it once the server refused the save", () => {
    assert.equal(stepMeta("defaults", { ...ctx, defaultsRefused: true }).skippable, true);
  });
});

describe("the other steps", () => {
  it("keep their Skip", () => {
    for (const step of ["engines", "auth", "policy", "modules", "collaboration"] as const) assert.equal(stepMeta(step, ctx).skippable, true, step);
  });
  it("say whether rules can be added here", () => {
    assert.match(stepMeta("policy", ctx).description ?? "", /added to them/);
    assert.match(stepMeta("policy", { ...ctx, rulesByHand: true }).description ?? "", /written by hand/);
  });
});

describe("the last step", () => {
  const words = (extra: Partial<StepMetaContext>) => { const { title, nextLabel } = stepMeta("host", { ...ctx, ...extra }); return [title, nextLabel]; };
  it("goes from the form over the install to the first agent", () => {
    assert.deepEqual(words({}), ["Add your first host", "Finish"]);
    assert.deepEqual(words({ hostHasInput: true }), ["Add your first host", "Add host"]);
    assert.deepEqual(words({ hostInstalling: true }), ["Bring your host online", "Finish"]);
    assert.deepEqual(words({ hostReady: "web01" }), ["web01 is ready", "Open the console"]);
    assert.deepEqual(words({ hostReady: "web01", agentName: "Beate" }), ["Beate is there", "Open the conversation"]);
  });
});
