import assert from "node:assert/strict";
import { describe, it } from "node:test";

const mod: string = "./tabs.ts";
const { API_KEYS_TABS, API_KEYS_TAB_LABEL, apiKeysTabForHash, apiKeysTabSearch, isApiKeysTab, providerForHash, providerKeysPath, resolveApiKeysTab } = (await import(mod)) as typeof import("./tabs");

describe("API keys tabs", () => {
  it("has one tab per question", () => {
    assert.deepEqual(API_KEYS_TABS.map((tab) => API_KEYS_TAB_LABEL[tab]), ["App keys", "Who answers", "Provider keys"]);
    assert.equal(isApiKeysTab("routing"), true);
    assert.equal(isApiKeysTab("anthropic"), false);
    assert.equal(isApiKeysTab("configure"), false);
  });

  it("finds the tab of a section hash, old Configure anchors included", () => {
    for (const hash of ["#configuration", "#exposed-apis", "#service-availability", "#claude-proxy", "#grok-engine", "#kimi-proxy"]) {
      assert.equal(apiKeysTabForHash(hash), "routing", hash);
    }
    assert.equal(apiKeysTabForHash("#provider-xai"), "provider-keys");
    assert.equal(apiKeysTabForHash("#provider-nobody"), null);
    assert.equal(apiKeysTabForHash("#api-keys"), "keys");
    assert.equal(apiKeysTabForHash(""), null);
    assert.equal(apiKeysTabForHash("#unknown"), null);
    assert.equal(providerForHash("#provider-moonshot"), "moonshot");
    assert.equal(providerForHash("#provider-nobody"), null);
  });

  it("opens the Provider keys tab for the tab each provider once had", () => {
    for (const old of ["openai", "anthropic", "xai", "moonshot", "provider-keys"]) assert.equal(resolveApiKeysTab(old), "provider-keys", old);
    assert.equal(resolveApiKeysTab("routing"), "routing");
    assert.equal(resolveApiKeysTab(""), "keys");
    assert.equal(resolveApiKeysTab("bogus"), "keys");
  });

  it("keeps other parameters and leaves the default tab out of the query", () => {
    assert.equal(apiKeysTabSearch(new URLSearchParams("q=ci"), "routing"), "?q=ci&tab=routing");
    assert.equal(apiKeysTabSearch(new URLSearchParams("tab=routing&q=ci"), "keys"), "?q=ci");
    assert.equal(apiKeysTabSearch(new URLSearchParams("tab=routing"), "keys"), "");
    assert.equal(apiKeysTabSearch(new URLSearchParams("tab=xai"), "provider-keys"), "?tab=provider-keys");
  });

  it("links a provider's keys to its own group", () => {
    assert.equal(providerKeysPath("anthropic"), "/api-keys?tab=provider-keys#provider-anthropic");
    assert.equal(providerKeysPath(null), "/api-keys?tab=provider-keys");
  });
});
