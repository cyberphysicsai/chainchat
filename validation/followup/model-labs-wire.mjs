import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [source, serverBuildId] = process.argv.slice(2);
assert.ok(source && serverBuildId);
const fromSource = (file) => import(pathToFileURL(path.join(source, file)).href);
const { createControlUiMockGatewayInitScript, createControlUiMockBootstrapConfig } =
  await fromSource('ui/src/test-helpers/control-ui-e2e.ts');
const { defaultControlUiFeatureMethods } = await fromSource('ui/src/test-helpers/control-ui-e2e-defaults.ts');
const { createPluginDeclaredSurface } = await fromSource('ui/src/test-helpers/plugins-e2e-fixtures.test-support.ts');
const { createEmptyCostUsageTotals } = await fromSource('src/infra/session-cost-usage-totals.ts');
const { sourceConfigSnapshot } = await fromSource('ui/src/lib/config/config-snapshot.test-support.ts');

const manifest = await fs.readFile(path.join(source, 'extensions/advisor/openclaw.plugin.json'));
const advisor = JSON.parse(manifest);
assert.equal(advisor.id, 'advisor');
assert.equal(advisor.enabledByDefault, false);
assert.equal(advisor.configSchema.properties.everyMinutes.default, 20);
assert.equal(advisor.configSchema.properties.everyToolCalls.default, 0);

const studio = JSON.parse(await fs.readFile(path.join(source, 'ui/src/e2e/model-providers-studio-shape.fixture.json'), 'utf8'));
const now = Date.now();
const totals = (totalCost, missingCostEntries = 0) => ({
  ...createEmptyCostUsageTotals(), totalCost, missingCostEntries,
});
const usage = {
  updatedAt: now, startDate: '2026-11-04', endDate: '2026-12-03', sessions: [], totalCount: 0,
  totals: totals(2, 1), aggregates: { byProvider: [
    { provider: 'anthropic', count: 2, totals: totals(1.25) },
    { provider: 'claude-cli', count: 3, totals: totals(0.75) },
    { provider: 'openai', count: 1, totals: totals(0, 1) },
  ] },
};
const plugin = {
  id: advisor.id, name: advisor.name, description: advisor.description, version: advisor.version,
  origin: 'bundled', kind: ['plugin'], installed: true, enabled: false, state: 'disabled',
  packageName: '@openclaw/advisor', removable: false,
};
const inspection = {
  ok: true, plugin, source: { kind: 'npm', packageName: plugin.packageName },
  declared: createPluginDeclaredSurface(),
  components: { mapped: [], skills: [], mcpServers: [], commands: [], hooks: [], lspServers: [],
    unavailable: { capabilities: [], mcpServers: [], lspServers: [] } },
  grants: { hooks: { allowPromptInjection: { effective: false }, allowConversationAccess: { effective: false } } },
};
const object = (properties) => ({ type: 'object', properties });
const schema = object({ plugins: object({ entries: object({ advisor: object({
  enabled: { type: 'boolean', default: false }, config: advisor.configSchema,
}) }) }) });
const uiHints = Object.fromEntries(Object.entries(advisor.uiHints).map(([field, hint]) =>
  ['plugins.entries.advisor.config.' + field, hint]));
const revision = 'fixture-untouched-labs-config';
const original = sourceConfigSnapshot({}, revision);
const autoConfig = sourceConfigSnapshot({ tools: { codeMode: { enabled: 'auto' } } }, 'fixture-enabled-auto');
const methods = [...new Set([...defaultControlUiFeatureMethods, 'models.authStatus', 'models.list',
  'usage.status', 'plugins.list', 'plugins.inspect', 'plugins.controlUi.list', 'config.schema', 'config.patch'])]
  .filter((method) => method !== 'sessions.usage');
const denied = { __mockError: { code: 'FORBIDDEN', message: 'Synthetic fixture denies this mutation' } };
const scenario = {
  serverVersion: '2026.11.13', serverBuildId, assistantName: 'Models and Labs fixture',
  emitPresenceOnConnect: false, operatorScopes: ['operator.admin'], featureMethods: methods,
  controlUiBuildSource: 'configured',
  methodResponses: {
    'config.get': original, 'config.schema': { schema, uiHints, version: 'fixture' },
    'config.set': denied, 'config.apply': denied, 'plugins.setEnabled': denied,
    'gateway.restart.request': denied, 'chat.send': denied, agent: denied,
    'plugins.inspect': { cases: [{ match: { pluginId: 'advisor' }, response: inspection }, { response: denied }] },
    'plugins.list': { plugins: [plugin], diagnostics: [], mutationAllowed: true, generation: 1 },
    'plugins.controlUi.list': { revision: 'fixture-no-extra-pages', plugins: [], diagnostics: [] },
    'models.list': studio.modelsList, 'models.authStatus': { ...studio.authStatus, ts: now },
    'usage.status': { ...studio.usageStatus, updatedAt: now }, 'sessions.usage': usage,
  },
};
process.stdout.write(JSON.stringify({ bootstrap: createControlUiMockBootstrapConfig(scenario),
  roles: { admin: createControlUiMockGatewayInitScript(scenario) },
  advisorManifestSha256: createHash('sha256').update(manifest).digest('hex'), revision, autoConfig,
  reviewLabels: ['Review every N tool calls', 'Review every N minutes'],
}));
