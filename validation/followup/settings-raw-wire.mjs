import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [source, serverBuildId] = process.argv.slice(2);
const { createControlUiMockGatewayInitScript, createControlUiMockBootstrapConfig } = await import(
  pathToFileURL(path.join(source, 'ui/src/test-helpers/control-ui-e2e.ts')));

function snapshot(hash, { exists, raw, config }) {
  return { path: 'synthetic/openclaw.json', exists, raw, hash, configRevisionHash: hash, appliedConfigHash: hash,
    config, sourceConfig: config, resolved: config, valid: true, issues: [], warnings: [] };
}
const savedConfig = { logging: { level: 'info' } };
const withheld = snapshot('withheld-raw-0', { exists: true, raw: null, config: savedConfig });
const missing = snapshot('missing-config-1', { exists: false, raw: null, config: {} });
const safe = snapshot('safe-authored-2', { exists: true, config: savedConfig,
  raw: "// Safe authored fixture\n{\n  logging: { level: 'info' },\n}\n" });
const schema = { schema: { type: 'object', properties: { logging: {
  type: 'object', properties: { level: { type: 'string' } },
} } }, uiHints: { 'logging.level': { label: 'Log level' } } };
const scenario = {
  assistantName: 'Isolated Raw settings fixture', serverVersion: '2026.11.13', serverBuildId,
  emitPresenceOnConnect: false, methodResponses: {
    'config.get': withheld, 'config.schema': schema, 'system-presence': [],
  },
};
assert.ok(serverBuildId);
const initScript = createControlUiMockGatewayInitScript(scenario);
const bootstrap = createControlUiMockBootstrapConfig(scenario);
assert.ok(initScript.includes('openclawControlUiE2eGateway'));
process.stdout.write(JSON.stringify({ pathname: '/settings/advanced', initScript, bootstrap, withheld, missing, safe }));
