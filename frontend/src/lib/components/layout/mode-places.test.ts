import assert from "node:assert/strict";
import { describe, it } from "node:test";

const module: string = "./mode-places.ts";
const { ModePlaces, modeOf } = (await import(module)) as typeof import("./mode-places");

const q = (text = "") => new URLSearchParams(text);

describe("modes", () => {
  it("tells the chat from every console page", () => {
    for (const path of ["/chat", "/chat/scheduled", "/chat/project/1"]) assert.equal(modeOf(path), "chat", path);
    for (const path of ["/", "/dashboard", "/chatty", "/assistant"]) assert.equal(modeOf(path), "console", path);
  });

  it("leads back to where the operator was, filters included, and to the start of the open mode", () => {
    const places = new ModePlaces();
    assert.equal(places.target("chat", "console"), "/chat");
    assert.equal(places.target("console", "chat"), "/dashboard");
    places.remember("/hosts", q("status=online&q=web"));
    places.remember("/chat/1", q());
    assert.equal(places.target("console", "chat"), "/hosts?status=online&q=web");
    assert.equal(places.target("console", "console"), "/dashboard");
    assert.equal(places.target("chat", "console"), "/chat/1");
    assert.equal(places.target("chat", "chat"), "/chat");
  });

  it("does not open a dialog again", () => {
    const places = new ModePlaces();
    places.remember("/accounts", q("login=new&engine=claude"));
    assert.equal(places.target("console", "chat"), "/accounts?engine=claude");
    places.remember("/hosts", q("dialog=new-host"));
    assert.equal(places.target("console", "chat"), "/hosts");
  });

  it("forgets everything for the next person", () => {
    const places = new ModePlaces();
    places.remember("/chat/1", q());
    places.remember("/people", q());
    places.forget();
    assert.equal(places.target("chat", "console"), "/chat");
    assert.equal(places.target("console", "chat"), "/dashboard");
  });
});
