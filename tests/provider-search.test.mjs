import assert from "node:assert/strict";
import test from "node:test";

import {
  bindProviderSearch,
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

test("provider search waits for IME selection and handles both orders of final input", () => {
  const input = new EventTarget();
  input.value = "";
  const queries = [];
  const clear = bindProviderSearch(input, value => queries.push(value));
  function type(value, isComposing = false) {
    input.value = value;
    input.dispatchEvent(Object.assign(new Event("input"), { isComposing }));
  }
  type("a");
  input.dispatchEvent(new Event("compositionstart"));
  type("a ce shi", true);
  type("a 测试", true);
  assert.deepEqual(queries, ["a"]);
  input.dispatchEvent(new Event("compositionend"));
  assert.deepEqual(queries, ["a", "a 测试"]);
  clear();
  input.dispatchEvent(new Event("compositionstart"));
  type("sheng chan");
  input.value = "生产";
  input.dispatchEvent(new Event("compositionend"));
  type("生产");
  assert.deepEqual(queries, ["a", "a 测试", "", "生产"]);
  input.dispatchEvent(new Event("compositionstart"));
  type("生产 zh", true);
  input.value = "生产";
  input.dispatchEvent(new Event("compositionend"));
  type("");
  assert.deepEqual(queries, ["a", "a 测试", "", "生产", ""]);
});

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

test("extension search matches full pinyin and initials in names, groups and notes", () => {
  const site = { name: "GPT中转站", note: "绿色通道", group: "公益" };
  for (const term of ["zhongzhuanzhan", "ZZZ", "gptzzz", "zhuanzh", "zhong zhuan zhan", "gy lvse", "公益 lstd"]) {
    assert.equal(matchesProviderSearch(site, term), true, term);
  }
  assert.equal(matchesProviderSearch({ name: "开源" }, "ai"), false);
  assert.equal(matchesProviderSearch(site, "zzz missing"), false);
  assert.deepEqual(filterProvidersBySearch(providers, "ceshi"), [providers[2]]);
  assert.deepEqual(filterProvidersBySearch(providers, "alpha sc"), [providers[0]]);
  assert.deepEqual(filterProvidersBySearch(providers, "wfz"), [providers[1]]);
});

test("web and extension provider filters return the same matching providers", () => {
  for (const query of ["alpha", "公用账号", "page", "未分组", "example.test", "gamma 测试", "missing"]) {
    const expected = filterProvidersBySearch(providers, query).map((provider) => provider.id);
    const actual = staticSearch.filterProviders(providers, query).map((provider) => provider.id);
    assert.deepEqual(actual, expected, `query: ${query}`);
  }
});
