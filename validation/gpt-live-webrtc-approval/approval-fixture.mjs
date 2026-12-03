import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  decisions,
  description,
  isFixtureRunId,
  markerName,
  markerText,
  pluginId,
  policyId,
  runPrefixes,
  title,
  trials,
  validateFixturePolicyConfig,
} from "./approval-policy.mjs";

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function assertMarkerAbsent(markerPath) {
  await assert.rejects(fs.lstat(markerPath), (error) => error?.code === "ENOENT");
}

async function assertMarkerMatches(markerPath) {
  assert.equal(await fs.realpath(markerPath), markerPath);
  const stat = await fs.lstat(markerPath);
  assert.ok(stat.isFile() && stat.nlink === 1);
  assert.equal(stat.size, Buffer.byteLength(markerText));
  assert.deepEqual(await fs.readFile(markerPath), Buffer.from(markerText));
}

export async function describeFixtureMarker(markerPath) {
  const seen = await fs.lstat(markerPath).catch((error) => {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  });
  if (!seen) return { exists: false, kind: "absent", size: "missing", hashMatches: false };
  const size = seen.size === Buffer.byteLength(markerText) ? "expected" : "different";
  if (!seen.isFile() || seen.nlink !== 1 || await fs.realpath(markerPath) !== markerPath) {
    return { exists: true, kind: "unexpected", size, hashMatches: false };
  }
  const hashMatches = size === "expected" && sha256(await fs.readFile(markerPath)) === sha256(markerText);
  return { exists: true, kind: "owned-regular", size, hashMatches };
}

export function classifyFixtureWriteResult(value) {
  const text = typeof value === "string" ? value : Array.isArray(value)
    ? value.filter((part) => part?.type === "text" && typeof part.text === "string")
      .map(({ text }) => text).join("\n")
    : "";
  const categories = [
    ["fixture-policy-veto", "The Talk fixture permits only its exact owned marker write."],
    ["reviewer-denied", "Denied by user. The tool call did not run."],
    ["approval-request-rejected", "Plugin approval request rejected:"],
    ["approval-no-route", "Plugin approval unavailable (no approval route)"],
    ["approval-gateway-unavailable", "Plugin approval required (gateway unavailable)"],
    ["approval-no-longer-available", "Plugin approval no longer available:"],
    ["approval-timeout", "Approval timed out"],
    ["approval-cancelled", "Approval cancelled (run aborted)"],
    ["write-succeeded", "Successfully wrote " + Buffer.byteLength(markerText) + " bytes"],
  ];
  return categories.find(([, signature]) => text.includes(signature))?.[0] ?? "other-result";
}

/** Stage a new fixture-only extension under the same disposable profile as either Talk transport. */
export async function prepareApprovalFixture({ scratch, agentId, transport, policySha256 }) {
  assert.match(policySha256, /^[a-f0-9]{64}$/u);
  assert.equal(await fs.realpath(scratch), scratch);
  assert.match(path.basename(scratch), /^cc-talk-delegation-[a-f0-9]{32}$/u);
  const workspace = path.join(scratch, "workspace");
  assert.equal(await fs.realpath(workspace), workspace);
  assert.ok((await fs.lstat(workspace)).isDirectory());
  const config = validateFixturePolicyConfig({
    agentId,
    sessionKey: "agent:" + agentId + ":dashboard:talk-approval-fixture",
    markerPath: path.join(workspace, markerName),
    runPrefix: runPrefixes[transport],
  });
  await assertMarkerAbsent(config.markerPath);
  const contents = await fs.readFile(new URL("./approval-policy.mjs", import.meta.url));
  assert.equal(sha256(contents), policySha256);
  const root = path.join(scratch, "approval-policy");
  await fs.mkdir(root, { mode: 0o700 });
  assert.equal(await fs.realpath(root), root);
  const entryPath = path.join(root, "index.mjs");
  const manifest = {
    id: pluginId,
    activation: { onStartup: true, onCapabilities: ["hook"] },
    contracts: { trustedToolPolicies: [policyId] },
    configSchema: {
      type: "object",
      additionalProperties: false,
      required: Object.keys(config),
      properties: Object.fromEntries(Object.keys(config).map((key) => [key, { type: "string" }])),
    },
  };
  const packageJson = {
    name: pluginId,
    version: "0.0.0",
    private: true,
    type: "module",
    openclaw: { extensions: ["./index.mjs"] },
  };
  await Promise.all([
    fs.writeFile(entryPath, contents, { flag: "wx", mode: 0o600 }),
    fs.writeFile(path.join(root, "openclaw.plugin.json"), JSON.stringify(manifest), { flag: "wx", mode: 0o600 }),
    fs.writeFile(path.join(root, "package.json"), JSON.stringify(packageJson), { flag: "wx", mode: 0o600 }),
  ]);
  assert.equal(await fs.realpath(entryPath), entryPath);
  assert.equal(sha256(await fs.readFile(entryPath)), policySha256);
  return { ...config, root, workspace, originalFiles: (await fs.readdir(workspace)).sort() };
}

/** Retain the relay/WebRTC fixtures' existing policy and add only the stock workspace write. */
export function approvalFixtureConfig(base, fixture) {
  const tools = base.tools;
  assert.ok(tools?.profile === "minimal" && tools.fs?.workspaceOnly === true && tools.codeMode === false);
  assert.equal(tools.exec?.security, "deny");
  assert.ok(["exec", "process", "browser", "write", "edit", "apply_patch"]
    .every((tool) => tools.deny?.includes(tool)));
  assert.ok(Array.isArray(base.plugins?.allow) && Array.isArray(base.plugins?.load?.paths));
  assert.ok(!base.plugins.entries?.[pluginId] && !base.plugins.allow.includes(pluginId));
  const config = {
    agentId: fixture.agentId,
    sessionKey: fixture.sessionKey,
    markerPath: fixture.markerPath,
    runPrefix: fixture.runPrefix,
  };
  validateFixturePolicyConfig(config);
  return {
    ...base,
    tools: {
      ...tools,
      alsoAllow: [...new Set([...(tools.alsoAllow ?? []), "write"])],
      deny: tools.deny.filter((tool) => tool !== "write"),
    },
    plugins: {
      ...base.plugins,
      allow: [...base.plugins.allow, pluginId],
      load: { ...base.plugins.load, paths: [...base.plugins.load.paths, fixture.root] },
      entries: {
        ...base.plugins.entries,
        [pluginId]: { enabled: true, config },
      },
    },
  };
}

function approvalPresentation(presentation, fixture) {
  assert.equal(presentation.kind, "plugin");
  assert.equal(presentation.pluginId, pluginId);
  assert.equal(presentation.toolName, "write");
  assert.equal(presentation.agentId, fixture.agentId);
  assert.equal(presentation.title, title);
  assert.equal(presentation.description, description);
  assert.deepEqual([...presentation.allowedDecisions].sort(), [...decisions].sort());
}

function assertUserVerdict(approval, id, trial, fixture, ownerDeviceId) {
  assert.equal(approval.id, id);
  approvalPresentation(approval.presentation, fixture);
  assert.equal(approval.status, trial.decision === "deny" ? "denied" : "allowed");
  assert.equal(approval.decision, trial.decision);
  assert.equal(approval.reason, "user");
  assert.equal(approval.source?.agentId, fixture.agentId);
  assert.equal(approval.source?.sessionKey, fixture.sessionKey);
  assert.deepEqual(approval.resolver, { kind: "device", id: ownerDeviceId });
}

function toolText(messages, callId) {
  const result = messages.find(({ role, tool_call_id }) => role === "tool" && tool_call_id === callId);
  assert.ok(result, "The corresponding tool result must reach the selected model");
  return typeof result.content === "string"
    ? result.content
    : result.content.filter(({ type }) => type === "text").map(({ text }) => text).join("\n");
}

/**
 * The transport adapter must trigger the real provider delegation, return the actual selected
 * model continuation, and verify delivery/retirement on the same provider socket. See README.
 */
export async function exerciseApprovalFixture({
  fixture, sessionId, reviewer, ownerDeviceId, noApprovalScope, otherReviewer,
  reviewerEvents, waitFor, invokeThroughModel, continuationFor, ownerVoiceStatus, finishAndRetire, onStage,
}) {
  assert.match(ownerDeviceId, /^[a-f0-9]{64}$/u);
  assert.ok(sessionId);
  const approvalIds = new Set();
  const runIds = new Set();
  const observedDecisions = [];
  for (const trial of trials) {
    onStage("approval-delegation-" + trial.key);
    await assertMarkerAbsent(fixture.markerPath);
    const writeCall = {
      id: trial.toolCallId,
      type: "function",
      function: { name: "write", arguments: JSON.stringify({ path: fixture.markerPath, content: markerText }) },
    };
    await invokeThroughModel(trial, writeCall);
    onStage("approval-native-request-" + trial.key);
    const requestEvent = await waitFor(
      () => reviewerEvents.find(({ event, payload }) => event === "plugin.approval.requested" &&
        payload.request?.pluginId === pluginId && payload.request.toolCallId === trial.toolCallId)?.payload,
      "the installed approval for this exact GPT-Live tool call",
      20_000,
    );
    const { id, request } = requestEvent;
    assert.match(id, /^plugin:[a-f0-9-]{36}$/u);
    assert.equal(requestEvent.approvalKind, "plugin");
    assert.equal(request.agentId, fixture.agentId);
    assert.equal(request.sessionKey, fixture.sessionKey);
    assert.equal(request.toolName, "write");
    assert.ok(isFixtureRunId(request.runId, fixture.runPrefix));
    assert.ok(!approvalIds.has(id) && !runIds.has(request.runId));
    approvalIds.add(id);
    runIds.add(request.runId);

    onStage("approval-review-boundaries-" + trial.key);
    const status = await ownerVoiceStatus();
    assert.ok(status.ok && status.active && status.sessionId === sessionId && status.sessionKey === fixture.sessionKey);
    const { approval: pending } = await reviewer("approval.get", { id });
    assert.equal(pending.id, id);
    assert.equal(pending.status, "pending");
    approvalPresentation(pending.presentation, fixture);

    const resolve = { id, kind: "plugin", decision: trial.decision };
    await assert.rejects(noApprovalScope("approval.resolve", resolve),
      (error) => error?.code === "FORBIDDEN" && error.details?.code === "MISSING_SCOPE");
    await assert.rejects(otherReviewer("approval.get", { id }),
      (error) => error?.code === "INVALID_REQUEST" && error.details?.reason === "APPROVAL_NOT_FOUND");
    await assert.rejects(otherReviewer("approval.resolve", resolve),
      (error) => error?.code === "INVALID_REQUEST" && error.details?.reason === "APPROVAL_NOT_FOUND");
    assert.equal((await reviewer("approval.get", { id })).approval.status, "pending");
    assert.equal(continuationFor(trial), undefined);
    await assertMarkerAbsent(fixture.markerPath);

    onStage("approval-owner-verdict-" + trial.key);
    const result = await reviewer("approval.resolve", resolve);
    assert.equal(result.applied, true);
    assertUserVerdict(result.approval, id, trial, fixture, ownerDeviceId);
    const continuation = await waitFor(() => continuationFor(trial), "model tool continuation after review", 20_000);
    const text = toolText(continuation.body.messages, trial.toolCallId);
    if (trial.decision === "deny") {
      assert.ok(text.includes("Denied by user. The tool call did not run."));
      await assertMarkerAbsent(fixture.markerPath);
    } else {
      assert.ok(text.includes("Successfully wrote " + Buffer.byteLength(markerText) + " bytes"));
      await assertMarkerMatches(fixture.markerPath);
    }
    const { approval: stored } = await reviewer("approval.get", { id });
    assertUserVerdict(stored, id, trial, fixture, ownerDeviceId);
    observedDecisions.push(stored.decision);
    onStage("approval-voice-result-" + trial.key);
    const receipt = await finishAndRetire(trial, continuation, request.runId);
    assert.deepEqual(receipt, { providerFinal: trial.final, runRetired: true });
  }
  await assertMarkerMatches(fixture.markerPath);
  assert.deepEqual((await fs.readdir(fixture.workspace)).sort(), [...fixture.originalFiles, markerName].sort());
  assert.equal(reviewerEvents.filter(({ event, payload }) => event === "plugin.approval.requested" &&
    payload.request?.pluginId === pluginId).length, trials.length);
  return { distinctNativeRuns: runIds.size, separateApprovals: approvalIds.size, observedDecisions,
    unscopedDecisionRejected: true, wrongDeviceRejected: true, denialHadNoEffect: true,
    oneReviewedMarker: true };
}
