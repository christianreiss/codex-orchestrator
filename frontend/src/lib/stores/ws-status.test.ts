import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

const storeModule: string = "./ws-status.ts";
const { setWsStatus, updatesMissing } = (await import(storeModule)) as typeof import("./ws-status");

describe("missing live updates", () => {
  it("are mentioned at once when they are off, and after a moment when the connection does not come back", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    let missing = false;
    setWsStatus("disabled");
    const stop = updatesMissing.subscribe((value) => { missing = value; });
    assert.equal(missing, true);

    // A page load: connecting, then open.
    setWsStatus("idle");
    assert.equal(missing, false);
    setWsStatus("connecting");
    mock.timers.tick(1000);
    setWsStatus("open");
    mock.timers.tick(5000);
    assert.equal(missing, false);

    // An outage: every new attempt counts into the same moment, and the words stay between the attempts.
    setWsStatus("closed");
    mock.timers.tick(1000);
    setWsStatus("connecting");
    assert.equal(missing, false);
    mock.timers.tick(600);
    assert.equal(missing, true);
    setWsStatus("closed");
    assert.equal(missing, true);

    setWsStatus("open");
    assert.equal(missing, false);
    stop();
    mock.timers.reset();
  });
});
