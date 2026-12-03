import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [source, serverBuildId] = process.argv.slice(2);
const { createControlUiMockGatewayInitScript, createControlUiMockBootstrapConfig } = await import(
  pathToFileURL(path.join(source, 'ui/src/test-helpers/control-ui-e2e.ts')));

const raw = "// Saved synthetic config\n{\n  gateway: { mode: 'local' },\n  logging: { level: 'info' },\n}\n";
const sha = (value) => createHash('sha256').update(value).digest('hex');
const hash = sha(raw);
const config = { gateway: { mode: 'local' }, logging: { level: 'info' } };
const original = { path: 'synthetic/openclaw.json', exists: true, raw, hash,
  configRevisionHash: hash, appliedConfigHash: sha(raw.replace("'info'", "'silent'")),
  config, sourceConfig: config, resolved: config, valid: true, issues: [], warnings: [] };
const scenario = {
  assistantName: 'Settings validation fixture', serverVersion: '2026.11.13', serverBuildId,
  emitPresenceOnConnect: false, methodResponses: { 'config.get': original, 'system-presence': [] },
};
assert.ok(serverBuildId && original.appliedConfigHash !== original.hash);
const initScript = createControlUiMockGatewayInitScript(scenario);
const bootstrap = createControlUiMockBootstrapConfig(scenario);
assert.ok(initScript.includes('openclawControlUiE2eGateway'));
process.stdout.write(JSON.stringify({ pathname: '/settings/advanced', initScript, bootstrap, original }));
