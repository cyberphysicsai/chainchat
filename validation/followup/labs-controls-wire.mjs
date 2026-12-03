import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

assert.equal(process.argv.length, 4);
const [source, serverBuildId] = process.argv.slice(2);
assert.ok(serverBuildId);
const fromSource = file => import(pathToFileURL(path.join(source, file)).href);
const { createControlUiMockGatewayInitScript, createControlUiMockBootstrapConfig,
  defaultControlUiFeatureMethods } = await fromSource('ui/src/test-helpers/control-ui-e2e.ts');
const { sourceConfigSnapshot } = await fromSource('ui/src/lib/config/config-snapshot.test-support.ts');
const { TERMINAL_START_FEATURE_METHODS, cliAgentCatalog } =
  await fromSource('ui/src/e2e/new-session-page.native-terminal.test-support.ts');
const { applyMergePatch } = await fromSource('src/config/merge-patch.ts');
const { resolveToolSearchConfig } = await fromSource('src/agents/tool-search-config.ts');
const { controlUiPluginPolicyKey } = await fromSource('src/gateway/control-ui-plugin-policy.ts');
const { isSwarmEnabledInConfig } = await fromSource('ui/src/lib/sessions/swarm-roster.ts');

const authored = { tools: { profile: 'minimal' } };
const initial = sourceConfigSnapshot(authored, 'fixture-labs-initial');
const changes = [
  ['toolSearch', 'Tool search for all models', false, { tools: { toolSearch: { enabled: false } } }],
  ['toolSearch', 'Tool search for all models', true, { tools: { toolSearch: null } }],
  ['hostDesktop', 'Desktop on the computer running OpenClaw', true, { desktop: { host: { enabled: true } } }],
  ['hostDesktop', 'Desktop on the computer running OpenClaw', false, { desktop: { host: { enabled: false } } }],
  ['workerDesktop', 'Cloud device desktop', true, { cloudWorkers: { desktop: true } }],
  ['workerDesktop', 'Cloud device desktop', false, { cloudWorkers: { desktop: null } }],
];
let config = authored;
const mutations = changes.map(([id, label, enabled, raw], index) => {
  config = applyMergePatch(config, raw);
  assert.equal(config.tools.profile, 'minimal');
  return { id, label, enabled, raw, next: sourceConfigSnapshot(config, 'fixture-labs-' + (index + 1)) };
});
const toolOwner = [authored, ...mutations.slice(0, 2).map(({ next }) => next.config)]
  .map(value => resolveToolSearchConfig(value));
assert.deepEqual(toolOwner.map(({ enabled, mode }) => [enabled, mode]),
  [[true, 'tools'], [false, 'tools'], [true, 'tools']]);
const pluginDisabled = { gateway: { controlUi: { experimental: { customPlugins: false } } } };
const pluginEnabled = { gateway: { controlUi: { experimental: { customPlugins: true } } } };
const nativePolicy = {
  default: controlUiPluginPolicyKey(authored).startsWith('true:'),
  disabled: controlUiPluginPolicyKey(pluginDisabled).startsWith('false:'),
  explicitEnabled: controlUiPluginPolicyKey(pluginEnabled).startsWith('true:'),
};
assert.ok(Object.values(nativePolicy).every(Boolean));
const swarm = {
  default: isSwarmEnabledInConfig(authored, 'main'),
  globalOff: !isSwarmEnabledInConfig({ tools: { swarm: { enabled: false } } }, 'main'),
  agentOff: !isSwarmEnabledInConfig({ agents: { entries: { main: { tools: { swarm: false } } } } }, 'main'),
  siblingAvailable: isSwarmEnabledInConfig({ agents: { entries: { main: { tools: { swarm: false } } } } }, 'reviewer'),
};
assert.ok(Object.values(swarm).every(Boolean));
const bootstrapOwner = await fs.readFile(path.join(source, 'src/gateway/control-ui-bootstrap.ts'), 'utf8');
assert.match(bootstrapOwner, /cliAgentsEnabled:\s*config\?\.gateway\?\.cliAgents\?\.enabled\s*!==\s*false/u);

const workerId = 'worker:labs-fixture';
const host = { id: 'gateway', type: 'local', label: 'Fixture Gateway', platform: 'linux', status: 'available',
  desktop: false, desktopSetup: { state: 'managed' } };
const worker = { id: workerId, type: 'worker', label: 'Fixture Cloud device', status: 'available', desktop: false };
const desktopOff = { environments: [host, worker] };
const workerOn = { environments: [host, { ...worker, desktop: true }] };
const desktopRevisions = {
  hostOn: sourceConfigSnapshot(applyMergePatch(authored, { desktop: { host: { enabled: true } } }), 'fixture-host-on'),
  hostOff: sourceConfigSnapshot(applyMergePatch(authored, { desktop: { host: { enabled: false } } }), 'fixture-host-off'),
  workerOn: sourceConfigSnapshot(applyMergePatch(authored, { cloudWorkers: { desktop: true } }), 'fixture-worker-on'),
  workerOff: sourceConfigSnapshot(applyMergePatch(authored, { cloudWorkers: { desktop: false } }), 'fixture-worker-off'),
};
const denied = { __mockError: { code: 'FORBIDDEN', message: 'This isolated fixture refuses desktop and command actions.' } };
const terminalMethods = TERMINAL_START_FEATURE_METHODS;
const base = {
  serverVersion: '2026.11.13', serverBuildId, assistantName: 'Labs controls fixture',
  emitPresenceOnConnect: false, operatorScopes: ['operator.admin'], controlUiBuildSource: 'configured',
  featureMethods: [...new Set([...defaultControlUiFeatureMethods, ...terminalMethods, 'config.get', 'config.patch',
    'desktop.observe', 'environments.list', 'node.list', 'system.info', 'backup.status'])],
  methodResponses: {
    'config.get': initial, 'config.patch': denied, 'config.set': denied, 'config.apply': denied,
    'desktop.observe': denied, 'desktop.control': denied, 'terminal.open': denied, 'sessions.catalog.startTerminal': denied,
    'sessions.create': denied, 'sessions.dispatch': denied, 'worktrees.create': denied, 'chat.send': denied,
    'environments.list': desktopOff, 'node.list': { nodes: [] },
    'plugins.controlUi.list': { revision: 'fixture-no-custom-modules', plugins: [], diagnostics: [] },
    'sessions.catalog.list': { cases: [{ match: { metadataOnly: true }, response: {
      catalogs: [{ ...cliAgentCatalog(true), hosts: [] }],
    } }, { response: { catalogs: [cliAgentCatalog(true)] } }] },
  },
};
const cli = enabled => ({ ...base, terminalEnabled: true, cliAgentsEnabled: enabled,
  methodResponses: { ...base.methodResponses, 'config.get': sourceConfigSnapshot(enabled ? authored :
    applyMergePatch(authored, { gateway: { cliAgents: { enabled: false } } }), 'fixture-cli-config') } });
const systems = { ...base, methodResponses: { ...base.methodResponses,
  'config.get': desktopRevisions.hostOff,
  'system.info': { machineName: host.label, hostname: 'fixture-gateway.invalid', platform: 'linux',
    release: 'test', arch: 'x64', osLabel: 'Linux', nodeVersion: 'v24', pid: 1, uptimeMs: 1000,
    cpuCount: 4, loadAverage: [0, 0, 0], memoryTotalBytes: 8192, memoryFreeBytes: 4096 },
  'backup.status': { targets: [], schedules: [], locations: [] },
} };
process.stdout.write(JSON.stringify({
  bootstrap: createControlUiMockBootstrapConfig(base),
  roleBootstraps: { cliDefault: createControlUiMockBootstrapConfig(cli(true)),
    cliOff: createControlUiMockBootstrapConfig(cli(false)) },
  roles: { admin: createControlUiMockGatewayInitScript(base),
    systems: createControlUiMockGatewayInitScript(systems),
    cliDefault: createControlUiMockGatewayInitScript(cli(true)), cliOff: createControlUiMockGatewayInitScript(cli(false)) },
  initial, mutations, desktopOff, workerOn, desktopRevisions, workerId, nativePolicy, swarm,
  toolOwner: toolOwner.map(({ enabled }) => enabled),
}));
