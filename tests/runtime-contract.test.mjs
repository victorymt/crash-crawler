import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  normalizeProviderAuthSession,
  publicProviderAuthState
} from "../extension/src/providers/auth_session.js";
import { PROVIDER_DEFINITIONS } from "../extension/src/shared/provider_definitions.js";
import { parseSub2ApiChannels } from "../extension/src/shared/channels.js";
import { parseOpencodeLegacy } from "../extension/src/shared/parsers.js";

const fixture = JSON.parse(await readFile(
  new URL("./fixtures/runtime-contract.json", import.meta.url),
  "utf8"
));

test("provider definitions match the cross-runtime contract", () => {
  const definitions = PROVIDER_DEFINITIONS.map((definition) => ({
    ...definition,
    capabilities: [...definition.capabilities].sort()
  }));
  assert.deepEqual(definitions, fixture.providerDefinitions);
});

for (const example of fixture.authSessions) {
  test(`auth contract: ${example.name}`, () => {
    const session = normalizeProviderAuthSession(example.input);
    assert.deepEqual(session, example.expected);
    assert.deepEqual(publicProviderAuthState(session, example.publicAt), example.publicExpected);
  });
}

for (const example of fixture.opencode) {
  test(`OpenCode contract: ${example.name}`, () => {
    assert.deepEqual(parseOpencodeLegacy(example.tokens, example.url), example.expected);
  });
}

for (const example of fixture.channels) {
  test(`channel contract: ${example.name}`, () => {
    const channels = parseSub2ApiChannels(
      example.config,
      example.monitors,
      example.groups,
      example.rates
    );
    assert.deepEqual(channels.map((channel) => ({
      monitorId: channel.monitorId,
      groupId: channel.groupId,
      effectiveMultiplier: channel.effectiveMultiplier,
      rechargeRatio: channel.rechargeRatio
    })), example.expected);
  });
}
