import assert from "node:assert/strict";
import path from "node:path";
import registration, {
  decisions,
  markerName,
  markerText,
  pluginId,
  policyId,
  runPrefixes,
  trials,
} from "./approval-policy.mjs";
import { approvalFixtureConfig, classifyFixtureWriteResult } from "./approval-fixture.mjs";

const scratch = path.resolve("cc-talk-delegation-" + "a".repeat(32));
const config = {
  agentId: "talk-delegation-fixture",
  sessionKey: "agent:talk-delegation-fixture:dashboard:talk-approval-fixture",
  markerPath: path.join(scratch, "workspace", markerName),
  runPrefix: runPrefixes.relay,
};
let exactRequests = 0;
let rejectedRequests = 0;

for (const runPrefix of Object.values(runPrefixes)) {
  let policy;
  registration.register({
    pluginConfig: { ...config, runPrefix },
    registerTrustedToolPolicy: (registered) => {
      assert.equal(policy, undefined);
      policy = registered;
    },
  });
  assert.equal(registration.id, pluginId);
  assert.equal(policy.id, policyId);
  assert.deepEqual(policy.matcher, ["write"]);

  for (const trial of trials) {
    const event = {
      toolName: "write",
      toolCallId: trial.toolCallId,
      runId: `${runPrefix}-00112233-4455-4677-8899-aabbccddeeff`,
      params: { path: config.markerPath, content: markerText },
    };
    const context = {
      toolName: event.toolName,
      toolCallId: event.toolCallId,
      agentId: config.agentId,
      sessionKey: config.sessionKey,
      sessionId: "owned-session-id",
      runId: event.runId,
      requester: { senderIsOwner: true },
    };
    const result = policy.evaluate(event, context);
    assert.deepEqual(Object.keys(result), ["requireApproval"]);
    assert.equal(result.requireApproval.pluginId, pluginId);
    assert.equal(result.requireApproval.timeoutMs, 25_000);
    assert.deepEqual(result.requireApproval.allowedDecisions, decisions);
    exactRequests++;

    const invalidEvents = [
      { toolName: "exec" },
      { toolCallId: "another-call" },
      { runId: "unrelated-run" },
      { params: { ...event.params, path: markerName } },
      { params: { ...event.params, path: path.join(scratch, markerName) } },
      { params: { ...event.params, path: `${config.markerPath}.other` } },
      { params: { ...event.params, content: "Other content" } },
      { params: { ...event.params, extra: true } },
    ];
    const invalidContexts = [
      { agentId: "other-agent" },
      { sessionKey: "agent:other-agent:main" },
      { sessionId: "" },
      { requester: { senderIsOwner: false } },
      { requester: undefined },
      { trigger: "user" },
      { trigger: "cron" },
      { runId: "unrelated-run" },
      { toolCallId: "another-call" },
      { toolName: "exec" },
    ];
    for (const delta of invalidEvents) {
      assert.equal(policy.evaluate({ ...event, ...delta }, context).block, true);
      rejectedRequests++;
    }
    for (const delta of invalidContexts) {
      assert.equal(policy.evaluate(event, { ...context, ...delta }).block, true);
      rejectedRequests++;
    }
    const wrongPrefix = runPrefix === runPrefixes.relay ? runPrefixes.webrtc : runPrefixes.relay;
    const wrongRun = `${wrongPrefix}-00112233-4455-4677-8899-aabbccddeeff`;
    assert.equal(policy.evaluate({ ...event, runId: wrongRun }, { ...context, runId: wrongRun }).block, true);
    rejectedRequests++;
  }
}

const base = {
  tools: {
    profile: "minimal",
    codeMode: false,
    fs: { workspaceOnly: true },
    exec: { security: "deny" },
    alsoAllow: ["read"],
    deny: ["write", "exec", "process", "browser", "edit", "apply_patch"],
  },
  plugins: {
    allow: ["chainchat"],
    load: { paths: ["existing-path"] },
    entries: { chainchat: { enabled: true } },
  },
};
const root = path.join(scratch, "approval-policy");
const configured = approvalFixtureConfig(base, { ...config, root });
assert.deepEqual(base.tools.alsoAllow, ["read"]);
assert.deepEqual(configured.tools.alsoAllow, ["read", "write"]);
assert.deepEqual(configured.tools.deny, base.tools.deny.slice(1));
assert.equal(configured.tools.exec, base.tools.exec);
assert.equal(configured.tools.fs, base.tools.fs);
assert.deepEqual(configured.plugins.allow, ["chainchat", pluginId]);
assert.deepEqual(configured.plugins.load.paths, ["existing-path", root]);
assert.deepEqual(configured.plugins.entries[pluginId], { enabled: true, config });
assert.equal(configured.plugins.entries.chainchat, base.plugins.entries.chainchat);
assert.throws(() => approvalFixtureConfig({ ...base, tools: { ...base.tools, codeMode: true } }, { ...config, root }));
assert.equal(classifyFixtureWriteResult("The Talk fixture permits only its exact owned marker write."), "fixture-policy-veto");
assert.equal(classifyFixtureWriteResult("Plugin approval request rejected: [synthetic detail]"), "approval-request-rejected");
assert.equal(classifyFixtureWriteResult([{ type: "text", text: "Denied by user. The tool call did not run." }]), "reviewer-denied");
assert.equal(classifyFixtureWriteResult("Successfully wrote " + Buffer.byteLength(markerText) + " bytes"), "write-succeeded");
assert.equal(classifyFixtureWriteResult("[synthetic unrelated result]"), "other-result");
console.log(JSON.stringify({ exactRequests, rejectedRequests, onlyNativeWorkspaceWriteAdded: true }));
