import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

assert.equal(process.argv.length, 4);
const [source, serverBuildId] = process.argv.slice(2);
assert.ok(serverBuildId);
const { createControlUiMockGatewayInitScript, createControlUiMockBootstrapConfig } = await import(
  pathToFileURL(path.join(source, "ui", "src", "test-helpers", "control-ui-e2e.ts")).href
);

const nodes = [
  {
    nodeId: "fixture-node-reapprove", displayName: "Fixture request for Screen",
    paired: true, connected: false, caps: ["file"], commands: ["file.read"],
    approvalState: "pending-reapproval", pendingRequestId: "fixture-reapprove-screen",
    pendingDeclaredCaps: ["screen"], pendingDeclaredCommands: ["screen.snapshot"],
  },
  {
    nodeId: "fixture-node-reject", displayName: "Fixture request for Files",
    paired: true, connected: false, caps: ["screen"], commands: ["screen.capture"],
    approvalState: "pending-reapproval", pendingRequestId: "fixture-reject-files",
    pendingDeclaredCaps: ["file"], pendingDeclaredCommands: ["file.list"],
  },
  {
    nodeId: "fixture-node-new", displayName: "Fixture first-time node",
    paired: false, connected: false, approvalState: "pending-approval",
    pendingRequestId: "fixture-first-node-approval", pendingDeclaredCaps: ["file"],
    pendingDeclaredCommands: ["file.read"],
  },
  {
    nodeId: "fixture-node-ordinary", displayName: "Fixture already approved node",
    paired: true, connected: false, approvalState: "approved", caps: ["file"], commands: ["file.read"],
  },
];
const devices = [
  { deviceId: "fixture-pair-attempt-allow", displayName: "Fixture new client allow",
    requestId: "fixture-first-device-approval", role: "operator", roles: ["operator"],
    scopes: ["operator.read"], ts: 2000 },
  { deviceId: "fixture-pair-attempt-reject", displayName: "Fixture new client reject",
    requestId: "fixture-first-device-rejection", role: "operator", roles: ["operator"],
    scopes: ["operator.read"], ts: 2001 },
];
const paired = [{ deviceId: "fixture-existing-client", displayName: "Fixture existing browser",
  roles: ["operator"], approvedVia: "manual" }];

const base = {
  assistantName: "Isolated Devices fixture", serverVersion: "2026.11.13", serverBuildId,
  controlUiBuildSource: "configured", emitPresenceOnConnect: false,
  methodResponses: {
    "node.list": { nodes },
    "system-presence": [{ host: "Fixture Gateway", mode: "gateway", platform: "linux" }],
    "environments.list": { environments: [] },
  },
};
const owner = { ...base, operatorScopes: ["operator.admin", "operator.read", "operator.write", "operator.pairing"],
  methodResponses: { ...base.methodResponses, "device.pair.list": { pending: devices, paired },
    "exec.approvals.get": { exists: false, file: { agents: {}, defaults: {}, version: 1 },
      hash: "fixture", path: "synthetic-approvals.json" } } };
const reader = { ...base, operatorScopes: ["operator.read"], methodResponses: { ...base.methodResponses } };

function nodeDecision(node, action, capability) {
  return { scope: node.paired ? "reapproval" : "initial-node", action, capability,
    requestedCommand: node.pendingDeclaredCommands[0], oldCommand: node.commands?.[0],
    method: "node.pair." + action.toLowerCase(), name: node.displayName,
    requestId: node.pendingRequestId, id: node.nodeId };
}
function deviceDecision(device, action) {
  return { scope: "initial-device", action, method: "device.pair." + action.toLowerCase(),
    name: device.displayName, requestId: device.requestId, id: device.deviceId };
}
const decisions = [nodeDecision(nodes[0], "Approve", "Screen"), nodeDecision(nodes[1], "Reject", "Files"),
  nodeDecision(nodes[2], "Approve", "Files"), deviceDecision(devices[0], "Approve"),
  deviceDecision(devices[1], "Reject")];

process.stdout.write(JSON.stringify({
  pathname: "/settings/devices", bootstrap: createControlUiMockBootstrapConfig(owner),
  owner: createControlUiMockGatewayInitScript(owner), reader: createControlUiMockGatewayInitScript(reader),
  nodes, devices, paired, decisions,
}));
