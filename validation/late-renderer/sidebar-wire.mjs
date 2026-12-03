import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import plugin from './sidebar-plugin.mjs';

const [source, serverBuildId, revision] = process.argv.slice(2);
assert.ok(serverBuildId);
assert.match(revision, /^[a-f0-9]{64}$/u);
const {
  createControlUiMockGatewayInitScript, createControlUiMockBootstrapConfig, defaultControlUiFeatureMethods,
} = await import(pathToFileURL(path.join(source, 'ui/src/test-helpers/control-ui-e2e.ts')));
const entryUrl = `/__openclaw__/plugins/control-ui/${plugin.id}/${revision}/sidebar.mjs`;
const scenario = {
  serverVersion: '2026.11.13',
  serverBuildId,
  assistantName: 'Sidebar proof',
  emitPresenceOnConnect: false,
  presenceUsers: [{ id: 'fixture-owner', name: 'Fixture owner', self: true }],
  featureMethods: [...new Set([...defaultControlUiFeatureMethods,
    'plugins.controlUi.list', 'plugins.controlUi.report', 'users.prefs.get', 'users.prefs.set'])],
  methodResponses: {
    'plugins.controlUi.list': {
      revision,
      plugins: [{ pluginId: plugin.id, name: 'Fixture workspace', revision, entryUrl, styles: [] }],
      diagnostics: [], inlineViews: [],
    },
    'plugins.controlUi.report': { ok: true },
    'config.get': { config: { ui: { prefs: { sidebarEntries: [], themeMode: 'dark' } } }, hash: 'fixture-sidebar' },
    'users.prefs.get': { status: 'ok', entries: { 'ui.railShortcuts': [], 'ui.themeMode': 'dark', 'new-session.migration.v1': true } },
    'users.prefs.set': { status: 'ok' },
    'system-presence': [],
  },
};
const initScript = createControlUiMockGatewayInitScript(scenario);
const bootstrap = createControlUiMockBootstrapConfig(scenario);
assert.ok(initScript.includes('openclawControlUiE2eGateway'));
assert.deepEqual(bootstrap.pluginFrameGrants,
  [{ pluginId: plugin.id, path: `/__openclaw__/plugins/control-ui/${plugin.id}/`, match: 'prefix' }]);
process.stdout.write(JSON.stringify({ initScript, bootstrap, entryUrl, pluginId: plugin.id, pathname: '/chat' }));
