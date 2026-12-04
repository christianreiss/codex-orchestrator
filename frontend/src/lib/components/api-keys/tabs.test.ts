import assert from "node:assert/strict";
import { describe, it } from "node:test";

const mod: string = "./tabs.ts";
const { API_KEYS_TABS, API_KEYS_TAB_LABEL, apiKeysTabForHash, apiKeysTabSearch, isApiKeysTab, providerKeysPath, resolveApiKeysTab } = (await import(mod)) as typeof import("./tabs");

describe("API keys tabs", () => {
  it("names one tab per provider after gateway keys and routing", () => {
    assert.deepEqual(API_KEYS_TABS.map((tab) => API_KEYS_TAB_LABEL[tab]), ["Gateway keys", "Routing", "OpenAI keys", "Anthropic keys", "xAI keys", "Moonshot AI keys"]);
    assert.equal(isApiKeysTab("routing"), true);
    assert.equal(isApiKeysTab("anthropic"), true);
    assert.equal(isApiKeysTab("provider-keys"), false);
    assert.equal(isApiKeysTab("configure"), false);
  });

  it("finds the tab of a section hash, old Configure anchors included", () => {
    for (const hash of ["#configuration", "#exposed-apis", "#service-availability", "#claude-proxy", "#grok-engine", "#kimi-proxy"]) {
      assert.equal(apiKeysTabForHash(hash), "routing", hash);
    }
    assert.equal(apiKeysTabForHash("#provider-xai"), "xai");
    assert.equal(apiKeysTabForHash("#provider-anthropic"), "anthropic");
    assert.equal(apiKeysTabForHash("#provider-nobody"), null);
    assert.equal(apiKeysTabForHash("#api-keys"), "keys");
    assert.equal(apiKeysTabForHash(""), null);
    assert.equal(apiKeysTabForHash("#unknown"), null);
  });

  it("opens the retired Provider keys tab at its hash's provider or the first one shown", () => {
    assert.equal(resolveApiKeysTab("provider-keys", "#provider-xai", ["openai", "anthropic", "xai"]), "xai");
    assert.equal(resolveApiKeysTab("provider-keys", "", ["anthropic", "xai"]), "anthropic");
    assert.equal(resolveApiKeysTab("provider-keys", "", []), "openai");
    assert.equal(resolveApiKeysTab("moonshot", "", ["openai"]), "moonshot");
    assert.equal(resolveApiKeysTab("", "", ["openai"]), "keys");
    assert.equal(resolveApiKeysTab("bogus", "", ["openai"]), "keys");
  });

  it("keeps other parameters and leaves the default tab out of the query", () => {
    assert.equal(apiKeysTabSearch(new URLSearchParams("q=ci"), "routing"), "?q=ci&tab=routing");
    assert.equal(apiKeysTabSearch(new URLSearchParams("tab=routing&q=ci"), "keys"), "?q=ci");
    assert.equal(apiKeysTabSearch(new URLSearchParams("tab=routing"), "keys"), "");
    assert.equal(apiKeysTabSearch(new URLSearchParams("tab=keys"), "openai"), "?tab=openai");
  });

  it("links a provider's keys to its own tab", () => {
    assert.equal(providerKeysPath("anthropic"), "/api-keys?tab=anthropic");
    assert.equal(providerKeysPath(null), "/api-keys?tab=provider-keys");
  });
});
