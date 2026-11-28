import assert from "node:assert/strict";
import { describe, it } from "node:test";

const mod: string = "./tabs.ts";
const { API_KEYS_TABS, API_KEYS_TAB_LABEL, apiKeysTabForHash, apiKeysTabSearch, isApiKeysTab } = (await import(mod)) as typeof import("./tabs");

describe("API keys tabs", () => {
  it("names three tabs, gateway keys first", () => {
    assert.deepEqual(API_KEYS_TABS.map((tab) => API_KEYS_TAB_LABEL[tab]), ["Gateway keys", "Routing", "Provider keys"]);
    assert.equal(isApiKeysTab("routing"), true);
    assert.equal(isApiKeysTab("configure"), false);
  });

  it("finds the tab of a section hash, old Configure anchors included", () => {
    for (const hash of ["#configuration", "#exposed-apis", "#service-availability", "#claude-proxy", "#grok-engine", "#kimi-proxy"]) {
      assert.equal(apiKeysTabForHash(hash), "routing", hash);
    }
    assert.equal(apiKeysTabForHash("#provider-xai"), "provider-keys");
    assert.equal(apiKeysTabForHash("#api-keys"), "keys");
    assert.equal(apiKeysTabForHash(""), null);
    assert.equal(apiKeysTabForHash("#unknown"), null);
  });

  it("keeps other parameters and leaves the default tab out of the query", () => {
    assert.equal(apiKeysTabSearch(new URLSearchParams("q=ci"), "routing"), "?q=ci&tab=routing");
    assert.equal(apiKeysTabSearch(new URLSearchParams("tab=routing&q=ci"), "keys"), "?q=ci");
    assert.equal(apiKeysTabSearch(new URLSearchParams("tab=routing"), "keys"), "");
    assert.equal(apiKeysTabSearch(new URLSearchParams("tab=keys"), "provider-keys"), "?tab=provider-keys");
  });
});
