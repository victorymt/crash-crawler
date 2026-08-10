import assert from "node:assert/strict";
import test from "node:test";

import {
  filterProvidersBySearch,
  matchesProviderSearch,
  providerSearchTerms
} from "../extension/src/shared/provider_search.js";

await import("../static/provider-search.js");
const staticSearch = globalThis.providerSearch;

const providers = [
  { id: "alpha", name: "Alpha Cloud", note: "团队公用账号 月底续费", group: "生产", type: "newapi", target_url: "https://alpha.example.test" },
  { id: "beta", name: "Beta Console", group: "", type: "page", targetUrl: "https://beta.example.test" },
  { id: "gamma", name: "Gamma", group: "测试", type: "page", target_url: "https://gamma.example.test" }
];

test("provider search normalizes case and whitespace into terms", () => {
  assert.deepEqual(providerSearchTerms("  ALPHA   cloud "), ["alpha", "cloud"]);
  assert.equal(matchesProviderSearch(providers[0], "alpha  CLOUD"), true);
  assert.equal(matchesProviderSearch(providers[0], "alpha beta"), false);
});

test("provider search includes identity, note, group, type, and URL", () => {
  assert.equal(matchesProviderSearch(providers[1], "beta.example.test"), true);
  assert.equal(matchesProviderSearch(providers[1], "未分组"), true);
  assert.equal(matchesProviderSearch(providers[0], "newapi 生产"), true);
  assert.equal(matchesProviderSearch(providers[0], "公用账号 续费"), true);
  assert.equal(matchesProviderSearch(providers[2], "alpha"), false);
});

test("web and extension provider filters return the same matching providers", () => {
  for (const query of ["alpha", "公用账号", "page", "未分组", "example.test", "gamma 测试", "missing"]) {
    const expected = filterProvidersBySearch(providers, query).map((provider) => provider.id);
    const actual = staticSearch.filterProviders(providers, query).map((provider) => provider.id);
    assert.deepEqual(actual, expected, `query: ${query}`);
  }
});
