import {
  PROVIDER_CAPABILITIES,
  providerDefinitionTypes,
  providerSupportsCapability
} from "../shared/provider_definitions.js";
import { createProviderRegistry } from "./registry.js";

export function createProviderAdapters(collectors) {
  const registry = createProviderRegistry([
    ["page", { collect: collectors.page }],
    ["opencode", { collect: collectors.opencode }],
    ["deepseek", { collect: collectors.deepseek }],
    ["ezaiclub", { collect: collectors.ezaiclub }],
    ["siliconflow", { collect: collectors.siliconflow }],
    ["newapi", { collect: collectors.newapi }],
    ["sub2api", { collect: collectors.sub2api }]
  ]);
  const registeredTypes = registry.types();
  const definedTypes = providerDefinitionTypes();
  if (registeredTypes.length !== definedTypes.length ||
      registeredTypes.some((type, index) => type !== definedTypes[index])) {
    throw new Error("Provider adapters do not match Provider definitions");
  }
  return registry;
}

export function providerTypeSupportsChannels(type) {
  return providerSupportsCapability(type, PROVIDER_CAPABILITIES.CHANNELS);
}

