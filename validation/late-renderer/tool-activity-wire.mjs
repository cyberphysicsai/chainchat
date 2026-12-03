import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [source, serverBuildId] = process.argv.slice(2);
assert.ok(serverBuildId);
const fromSource = file => import(pathToFileURL(path.join(source, file)));
const { createControlUiMockGatewayInitScript, createControlUiMockBootstrapConfig, controlUiSessionUrl,
  defaultControlUiFeatureMethods } = await fromSource("ui/src/test-helpers/control-ui-e2e.ts");
const { attachHistoryActivity } = await fromSource("ui/src/pages/chat/chat-history-request.ts");
const { prepareChatHistoryFixture } = await fromSource("ui/src/test-helpers/chat-activity-fixtures.ts");
const { projectAgentActivityItem } = await fromSource("src/agents/agent-activity-presentation.ts");
const base = Date.now() - 30_000;
const key = "agent:main:fixture-tool-presentation";
const physicalId = "b6a95659-e571-4f14-a6e4-8bed6044dfde";
const countsDone = "Saved operation counts are ready.";
const done = "Recorded tool-card fixture finished.";
const liveReady = "Waiting for the synthetic tool-card events.";
const prompt = "Begin the synthetic tool activity example.";
const command = "printf '%s\\n' fixture-terminal";
const commandOutput = "First fixture output\nSecond fixture output";
const commandWorkdir = "/fixture/workspace";
const commandTimeout = 3210;
const patchOutput = "Fixture patch applied.";
const patchPath = "src/fixture-model.ts";
const patchLargePath = "src/fixture-large.ts";
const removed = "export const configuration = false;";
const added = "export const configuration = true;";
const largeChanges = Array.from({ length: 430 }, (_, index) =>
  "+export const fixtureValue" + index + " = " + index + ";");
function text(value) { return [{ type: "text", text: value }]; }
function call(id, name, args) { return { type: "toolCall", id, name, arguments: args }; }
function result(id, name, value, offset, { status = "completed", title, details = {} } = {}) {
  return { role: "toolResult", toolCallId: id, toolName: name, timestamp: base + offset,
    content: text(value), isError: status === "failed", details,
    activity: [{ itemId: "tool:" + id, toolCallId: id, name, kind: "tool", phase: "end", title,
      ...(status === "unknown" ? { summary: "Outcome unknown" } : { status }) }] };
}
const repeated = { path: patchPath, offset: 40, limit: 70 };
const countsHistory = [
  { role: "user", content: text("Review the saved operation counts."), timestamp: base },
  { role: "assistant", messageId: "fixture-counted-tools", timestamp: base + 50, content: [
    call("count-command-failed", "exec", { command: "printf count-fixture-failed" }),
    call("count-command-blocked", "exec", { command: "printf count-fixture-blocked" }),
    call("count-read-first", "read", repeated), call("count-read-second", "read", repeated),
    call("count-edit-unknown", "edit", { path: patchPath, oldText: removed, newText: added }),
  ] },
  result("count-command-failed", "exec", "Synthetic command failure", 60,
    { status: "failed", details: { exitCode: 1 } }),
  result("count-command-blocked", "exec", "", 70, { status: "blocked" }),
  result("count-read-first", "read", "First saved read", 80),
  result("count-read-second", "read", "Second saved read", 90),
  result("count-edit-unknown", "edit", "", 100, { status: "unknown" }),
  { role: "assistant", content: text(countsDone), timestamp: base + 140 },
];
const presentationHistory = [
  { role: "user", content: text("Inspect the recorded fixture only."), timestamp: base },
  { role: "assistant", content: text("Reviewing the fixture transcript."), timestamp: base + 30 },
  { role: "assistant", messageId: "fixture-tools-call", timestamp: base + 50, content: [
    call("read-1", "read", repeated), call("read-2", "read", repeated),
    call("patch", "apply_patch", { changes: [{ path: patchPath, kind: { type: "update" },
      diff: "@@ -8,1 +8,1 @@\n-" + removed + "\n+" + added }] }),
    call("patch-large", "apply_patch", { changes: [{ path: patchLargePath, kind: { type: "update" },
      diff: "@@ -1,0 +1,430 @@\n" + largeChanges.join("\n") }] }),
    call("cmd", "exec", { command, workdir: commandWorkdir, timeout: commandTimeout }),
    call("failed", "exec", { command: "printf fixture-failed" }),
    call("blocked", "browser", { action: "snapshot", targetId: "fixture-blocked" }),
    call("unknown", "browser", { action: "snapshot", targetId: "fixture-unknown" }),
  ] },
  result("read-1", "read", "Initial fixture version", 70),
  result("read-2", "read", "Subsequent fixture version", 80),
  result("patch", "apply_patch", patchOutput, 90),
  result("patch-large", "apply_patch", "Large fixture patch applied.", 95),
  result("cmd", "exec", commandOutput, 100, { details: { exitCode: 0 } }),
  result("failed", "exec", "Fixture command failed", 110, { status: "failed", details: { exitCode: 1 } }),
  result("blocked", "browser", "", 120, { status: "blocked" }),
  result("unknown", "browser", "", 130, { status: "unknown" }),
  { role: "assistant", content: text(done), timestamp: base + 140 },
];
const makeHistory = rows => attachHistoryActivity(prepareChatHistoryFixture(rows)).messages;
const common = { serverVersion: "2026.11.13", serverBuildId, assistantName: "Fixture tool cards",
  sessionKey: key, bootstrapPreferences: { chatShowToolCalls: true }, controlUiBuildSource: "configured",
  featureMethods: defaultControlUiFeatureMethods, emitPresenceOnConnect: false };
function scenario(messages) {
  return { ...common, sessions: [{ key, agentId: "main", sessionId: physicalId,
    status: "done", kind: "direct", hasActiveRun: false, label: "Fixture tool cards",
    activeRunIds: [], updatedAt: base + 140 }],
    sessionTranscripts: { [key]: { messages } } };
}
function withStoredOutcomes(history, messageId, items) {
  const envelope = prepareChatHistoryFixture(history);
  const projected = items.map(item => projectAgentActivityItem(item));
  const row = envelope.activity.find(entry => entry.messageId === messageId);
  assert.ok(row);
  for (const entry of envelope.activity) {
    for (const replacement of projected) {
      const index = entry.items.findIndex(item => item.toolCallId === replacement.toolCallId);
      if (index >= 0) entry.items[index] = replacement;
    }
  }
  assert.ok(projected.every(item => row.items.includes(item)));
  return attachHistoryActivity(envelope).messages;
}
const countFixture = scenario(withStoredOutcomes(countsHistory, "fixture-counted-tools", [
  { itemId: "tool:count-command-blocked", toolCallId: "count-command-blocked", kind: "tool",
    name: "exec", title: "Blocked command", phase: "end", status: "blocked" },
  { itemId: "tool:count-edit-unknown", toolCallId: "count-edit-unknown", kind: "tool",
    name: "edit", title: "Unknown edit", phase: "end", summary: "Outcome unknown" },
]));
const archived = scenario(withStoredOutcomes(presentationHistory, "fixture-tools-call", [
  { itemId: "tool:blocked", toolCallId: "blocked", kind: "tool",
    name: "browser", title: "Blocked fixture observation", phase: "end", status: "blocked" },
  { itemId: "tool:unknown", toolCallId: "unknown", kind: "tool",
    name: "browser", title: "Unknown fixture observation", phase: "end", summary: "Outcome unknown" },
]));
const live = scenario(makeHistory([{ role: "assistant", content: text(liveReady), timestamp: base - 1 }]));
process.stdout.write(JSON.stringify({ key, physicalId, countsDone, done, liveReady, prompt, command, commandOutput,
  commandWorkdir, commandTimeout, patchOutput, patchPath,
  removed, added, pathname: new URL(controlUiSessionUrl("http://127.0.0.1/", key)).pathname,
  counts: createControlUiMockGatewayInitScript(countFixture),
  archived: createControlUiMockGatewayInitScript(archived), live: createControlUiMockGatewayInitScript(live),
  bootstrap: createControlUiMockBootstrapConfig(archived) }));
