import { pinyinGroups } from "./pinyin_data.js";

const readings = new Map();

function matchesPinyin(text, term) {
  if (!/^[a-z0-9]+$/.test(term) || !/[\u4e00-\u9fff]/.test(text)) return false;
  if (!readings.size) {
    for (const [syllable, characters] of Object.entries(pinyinGroups)) {
      for (const character of characters) readings.set(character, syllable);
    }
  }
  for (const [word] of text.matchAll(/[a-z0-9\u4e00-\u9fff]+/g)) {
    if (!/[\u4e00-\u9fff]/.test(word)) continue;
    const parts = Array.from(word, char => readings.get(char) || char);
    if (parts.map(part => part[0]).join("").includes(term)) return true;
    // Start at a syllable boundary so "ai" doesn't match the end of "kai".
    const full = parts.join("");
    let offset = 0;
    for (const part of parts) {
      if (full.startsWith(term, offset)) return true;
      offset += part.length;
    }
  }
  return false;
}

export function providerSearchTerms(query) {
  return String(query ?? "")
    .normalize("NFKC")
    .toLocaleLowerCase()
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function providerSearchText(provider) {
  return [
    provider?.name,
    provider?.note,
    provider?.id,
    provider?.group || "未分组",
    provider?.type,
    provider?.target_url,
    provider?.targetUrl
  ].map((value) => String(value ?? "").normalize("NFKC").toLocaleLowerCase()).join("\n");
}

export function matchesProviderSearch(provider, query) {
  const terms = providerSearchTerms(query);
  if (!terms.length) return true;
  const text = providerSearchText(provider);
  return terms.every(term => text.includes(term) || matchesPinyin(text, term));
}

export function filterProvidersBySearch(providers, query) {
  return providers.filter((provider) => matchesProviderSearch(provider, query));
}

// Some IMEs emit the final input before compositionend, others after it.
// Keep the list stable during candidate selection and commit each value once.
export function bindProviderSearch(input, onChange) {
  let composing = false;
  let committed = input.value;
  function commit() {
    if (input.value === committed) return;
    committed = input.value;
    onChange(committed);
  }
  input.addEventListener("compositionstart", () => { composing = true; });
  input.addEventListener("compositionend", () => {
    composing = false;
    commit();
  });
  input.addEventListener("input", event => {
    if (!composing && !event.isComposing) commit();
  });
  return function clearSearch() {
    input.value = "";
    commit();
  };
}
