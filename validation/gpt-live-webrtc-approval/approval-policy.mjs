import assert from "node:assert/strict";
import path from "node:path";

export const pluginId = "talk-scratch-approval-fixture";
export const policyId = "exact-scratch-marker";
export const markerName = "talk-approved-marker.txt";
export const markerText = "Owned Talk approval fixture.\n";
export const title = "Write the Talk fixture marker";
export const description = "Write one fixed line to the isolated Talk test workspace.";
export const decisions = Object.freeze(["deny", "allow-once"]);
export const trials = Object.freeze([
  Object.freeze({
    key: "deny",
    decision: "deny",
    toolCallId: "fixtureTalkWriteDeny",
    question: "Request the fixed Talk workspace marker for the first approval trial.",
    final: "The first Talk approval trial was denied.",
  }),
  Object.freeze({
    key: "allow",
    decision: "allow-once",
    toolCallId: "fixtureTalkWriteAllow",
    question: "Request the fixed Talk workspace marker for the second approval trial.",
    final: "The second Talk approval trial wrote the marker.",
  }),
]);
export const runPrefixes = Object.freeze({
  relay: "talk-realtime-relay-consult",
  webrtc: "talk-realtime-consult",
});

export function validateFixturePolicyConfig(config) {
  assert.ok(config && typeof config === "object");
  assert.deepEqual(Object.keys(config).sort(), ["agentId", "markerPath", "runPrefix", "sessionKey"]);
  assert.match(config.agentId, /^[a-z0-9][a-z0-9-]{0,63}$/u);
  assert.ok(config.sessionKey.startsWith("agent:" + config.agentId + ":dashboard:"));
  assert.match(config.sessionKey, /^[a-z0-9:-]+$/u);
  assert.ok(Object.values(runPrefixes).includes(config.runPrefix));
  assert.ok(path.isAbsolute(config.markerPath));
  assert.equal(path.normalize(config.markerPath), config.markerPath);
  assert.equal(path.basename(config.markerPath), markerName);
  assert.equal(path.basename(path.dirname(config.markerPath)), "workspace");
  assert.match(path.basename(path.dirname(path.dirname(config.markerPath))),
    /^cc-talk-delegation-[a-f0-9]{32}$/u);
  return config;
}

export function isFixtureRunId(runId, runPrefix) {
  return typeof runId === "string" && runId.startsWith(runPrefix + "-") &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(runId.slice(runPrefix.length + 1));
}

export function createScratchWritePolicy(input) {
  const config = validateFixturePolicyConfig(input);
  const expectedCalls = new Set(trials.map(({ toolCallId }) => toolCallId));
  return {
    id: policyId,
    description,
    matcher: ["write"],
    evaluate(event, context) {
      const params = event.params;
      if (event.toolName !== "write" || context.toolName !== "write" ||
          context.agentId !== config.agentId || context.sessionKey !== config.sessionKey ||
          typeof context.sessionId !== "string" || !context.sessionId ||
          context.requester?.senderIsOwner !== true || context.trigger !== undefined ||
          context.runId !== event.runId || !isFixtureRunId(event.runId, config.runPrefix) ||
          context.toolCallId !== event.toolCallId || !expectedCalls.has(event.toolCallId) ||
          !params || Object.keys(params).length !== 2 ||
          params.path !== config.markerPath || params.content !== markerText) {
        return { block: true, blockReason: "The Talk fixture permits only its exact owned marker write." };
      }
      return {
        requireApproval: {
          pluginId,
          title,
          description,
          severity: "info",
          timeoutMs: 25_000,
          allowedDecisions: [...decisions],
        },
      };
    },
  };
}

export default {
  id: pluginId,
  register(api) {
    api.registerTrustedToolPolicy(createScratchWritePolicy(api.pluginConfig));
  },
};
