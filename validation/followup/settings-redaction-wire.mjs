import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

assert.equal(process.argv.length, 4);
const [source, serverBuildId] = process.argv.slice(2);
assert.ok(serverBuildId);
const importSource = (relativePath) => import(pathToFileURL(path.join(source, relativePath)).href);
const { createControlUiMockGatewayInitScript, createControlUiMockBootstrapConfig } =
  await importSource('ui/src/test-helpers/control-ui-e2e.ts');
const { buildConfigSchemaCore } = await importSource('src/config/schema.ts');
const { redactConfigObject, REDACTED_SENTINEL, restoreRedactedValues } =
  await importSource('src/config/redact-snapshot.ts');

const originalId = 'fixture-first';
const retainedId = 'fixture-retained';
const renamedId = 'fixture-renamed';
const original = {
  gateway: { mode: 'local', bind: 'loopback' },
  plugins: { enabled: false },
  logging: { level: 'info' },
  hooks: { enabled: false, mappings: [
    { id: originalId, sessionKey: 'agent:main:fixture-target-one', action: 'agent' },
    { id: retainedId, sessionKey: 'agent:main:fixture-target-two', action: 'agent' },
  ] },
};
const fullSchema = buildConfigSchemaCore();
function project(node, keys) {
  const properties = Object.fromEntries(keys.map(key => {
    assert.ok(node.properties?.[key]);
    return [key, node.properties[key]];
  }));
  return { ...node, properties, required: node.required?.filter(key => Object.hasOwn(properties, key)) };
}
const root = project(fullSchema.schema, ['hooks', 'logging']);
root.properties.logging = project(root.properties.logging, ['level']);
const hooks = project(root.properties.hooks, ['enabled', 'mappings']);
const mappings = hooks.properties.mappings;
assert.equal(mappings.type, 'array');
root.properties.hooks = { ...hooks,
  properties: { ...hooks.properties, mappings: { ...mappings, items: project(mappings.items, ['id', 'sessionKey']) } } };
const schema = { schema: root,
  uiHints: Object.fromEntries(Object.entries(fullSchema.uiHints).filter(([key]) =>
    key === 'hooks' || key.startsWith('hooks.') || key === 'logging' || key === 'logging.level')),
  version: fullSchema.version, generatedAt: fullSchema.generatedAt };
assert.equal(schema.uiHints['hooks.mappings[].sessionKey'].sensitive, true);

const config = redactConfigObject(original, schema.uiHints);
assert.deepEqual(config.hooks.mappings.map(({ id, sessionKey }) => [id, sessionKey]),
  [[originalId, REDACTED_SENTINEL], [retainedId, REDACTED_SENTINEL]]);
function serialize(value) {
  return JSON.stringify(value, null, 2) + '\n';
}
const raw = '// Authored fixture settings.\n' + serialize(config);
const hash = createHash('sha256').update('isolated-l89-settings').update(raw).digest('hex');
const snapshot = { path: 'synthetic/openclaw.json', raw, exists: true, valid: true,
  config, sourceConfig: config, runtimeConfig: config, resolved: config, hash, configRevisionHash: hash,
  appliedConfigHash: hash, issues: [], warnings: [] };
const unchanged = restoreRedactedValues(config, original, schema.uiHints);
assert.deepEqual(unchanged, { ok: true, result: original });

const missingOwner = structuredClone(config);
missingOwner.hooks.mappings[0].id = renamedId;
const rejected = restoreRedactedValues(missingOwner, original, schema.uiHints);
assert.equal(rejected.ok, false);
assert.match(rejected.humanReadableMessage, /hooks\.mappings\[\]\.sessionKey/u);
const negativeRaw = '// Keep orphan marker for the Raw test.\n' + serialize(missingOwner);

const formConfig = structuredClone(missingOwner);
delete formConfig.hooks.mappings[0].sessionKey;
const accepted = restoreRedactedValues(formConfig, original, schema.uiHints);
assert.equal(accepted.ok, true);
assert.deepEqual(accepted.result.hooks.mappings, [
  { id: renamedId, action: 'agent' }, original.hooks.mappings[1],
]);
const formParams = { baseHash: hash, raw: serialize(formConfig) };
const rawParams = { baseHash: hash, raw: negativeRaw };
const scenario = { assistantName: 'Isolated settings redaction fixture', serverVersion: '2026.11.13',
  serverBuildId, emitPresenceOnConnect: false, controlUiBuildSource: 'configured',
  methodResponses: { 'config.get': snapshot, 'config.schema': schema, 'system-presence': [] } };
const wire = JSON.stringify({ sourceRedactionOwnerVerified: true,
  initScript: createControlUiMockGatewayInitScript(scenario), bootstrap: createControlUiMockBootstrapConfig(scenario),
  original: snapshot, formParams, rawParams, originalId, retainedId, renamedId, marker: REDACTED_SENTINEL,
  refusal: { code: 'INVALID_REQUEST', message: rejected.humanReadableMessage } });
assert.doesNotMatch(wire, /fixture-target-(?:one|two)/u);
process.stdout.write(wire);
