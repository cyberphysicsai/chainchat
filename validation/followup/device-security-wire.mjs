import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

assert.equal(process.argv.length, 4);
const [source, serverBuildId] = process.argv.slice(2);
assert.ok(serverBuildId);
const importOwner = relative => import(pathToFileURL(path.join(source, 'ui/src/test-helpers', relative)).href);
const { createControlUiMockGatewayInitScript, createControlUiMockBootstrapConfig } = await importOwner('control-ui-e2e.ts');
const { defaultControlUiFeatureMethods } = await importOwner('control-ui-e2e-defaults.ts');

const workstation = { deviceId: 'fixture-browser-one', displayName: 'Fixture office browser', roles: ['operator'],
  scopes: ['operator.read'], tokens: [{ role: 'operator', scopes: ['operator.read'], createdAtMs: 1000 }],
  approvedVia: 'manual' };
const companion = { nodeId: 'fixture-node-only', displayName: 'Fixture companion node', paired: true,
  connected: false, approvalState: 'approved', caps: ['file'], commands: ['file.read'] };
const managed = { deviceId: 'fixture-openclaw-id', displayName: 'Fixture managed browser', roles: ['operator'],
  managedBy: 'openclaw-id', approvedVia: 'manual' };
const paired = [workstation, managed];
const nodes = [companion];
const alias = 'Fixture office alias';
const setup = { setupId: 'fixture-inert-setup', setupCode: 'fixture.invalid/never-redeem',
  gatewayUrl: 'wss://fixture.invalid', urlSource: 'test', auth: 'token', access: 'limited',
  expiresAtMs: Date.now() + 300_000 };

const config = { gateway: { mode: 'local', bind: 'loopback', auth: { mode: 'token' } },
  browser: { enabled: false }, tools: { profile: 'coding', exec: { mode: 'ask' } },
  approvals: { exec: { enabled: true } }, security: { installPolicy: { enabled: true } } };
const hash = 'fixture-security-read-only';
const configReply = { path: 'synthetic/openclaw.json', exists: true, valid: true, issues: [],
  config, sourceConfig: config, resolved: config, raw: JSON.stringify(config), hash,
  configRevisionHash: hash, appliedConfigHash: hash };
const flag = { type: 'boolean' };
const record = properties => ({ type: 'object', properties, additionalProperties: false });
const schemaReply = { schema: record({
  approvals: record({ exec: record({ enabled: flag }) }),
  security: record({ installPolicy: record({ enabled: flag }) }),
}), uiHints: { 'approvals.exec.enabled': { label: 'Enabled' },
  'security.installPolicy.enabled': { label: 'Enable install policy' } }, version: 'fixture-1' };

const methods = [...new Set([...defaultControlUiFeatureMethods, 'exec.approvals.get',
  'device.pair.list', 'device.pair.rename', 'device.pair.remove', 'device.pair.setupCode',
  'node.list', 'node.pair.remove', 'environments.list'])];
const base = { assistantName: 'Isolated Device Security fixture', serverVersion: '2026.11.13',
  serverBuildId, controlUiBuildSource: 'configured', emitPresenceOnConnect: false, featureMethods: methods,
  methodResponses: {
    'config.get': configReply, 'config.schema': schemaReply,
    'device.pair.list': { pending: [], paired }, 'node.list': { nodes },
    'system-presence': [{ host: 'Fixture Gateway', mode: 'gateway', platform: 'linux' }],
    'environments.list': { environments: [] },
    'exec.approvals.get': { exists: true, file: { version: 1, defaults: { security: 'deny', ask: 'off' }, agents: {} },
      resolvedDefaults: { security: 'deny', ask: 'off' }, hash: 'fixture-exec-approval',
      path: 'synthetic-exec-approvals.json' },
  },
};
const admin = { ...base, operatorScopes: ['operator.admin', 'operator.read', 'operator.write', 'operator.pairing'] };
const reader = { ...base, operatorScopes: ['operator.read'], methodResponses: { ...base.methodResponses,
  'device.pair.list': { pending: [], paired: [] } } };
const noMethod = { ...admin, featureMethods: methods.filter(method => method !== 'device.pair.setupCode') };
const roles = Object.fromEntries(Object.entries({ admin, reader, noMethod }).map(([role, scenario]) =>
  [role, createControlUiMockGatewayInitScript(scenario)]));

process.stdout.write(JSON.stringify({ bootstrap: createControlUiMockBootstrapConfig(admin), roles,
  workstation, companion, managed, paired, nodes, alias, setup }));
