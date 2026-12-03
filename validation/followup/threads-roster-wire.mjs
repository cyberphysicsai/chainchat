import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [source, serverBuildId] = process.argv.slice(2);
const load = (filename) => import(pathToFileURL(path.join(source, 'ui/src/test-helpers', filename)).href);
const { createControlUiMockGatewayInitScript, createControlUiMockBootstrapConfig, defaultControlUiFeatureMethods }
  = await load('control-ui-e2e.ts');
const { createControlUiSessionRow } = await load('control-ui-session-fixtures.ts');
assert.ok(serverBuildId);

const epoch = Date.parse('2026-12-03T12:00:00Z');
const live = createControlUiSessionRow('agent:main:roster-fixture-direct', 'Fixture direct conversation', epoch - 1000, {
  agentId: 'main', sessionId: '22222222-4444-5555-8888-333333333331', kind: 'direct',
  status: 'running', hasActiveRun: true, activeRunIds: ['fixture-run-direct', 'fixture-run-direct'],
  contextTokens: 600, totalTokens: 300, totalTokensFresh: true,
});
const group = createControlUiSessionRow('agent:main:discord:channel:roster-fixture', 'Fixture group conversation', epoch - 2000, {
  agentId: 'main', sessionId: '22222222-4444-5555-8888-333333333332', kind: 'group', channel: 'discord',
  status: 'done', hasActiveRun: false, contextTokens: 400, totalTokens: 500, totalTokensFresh: false, unread: true,
});
const cron = createControlUiSessionRow('agent:main:cron:roster-fixture', 'Fixture scheduled conversation', epoch - 3000, {
  agentId: 'main', sessionId: '22222222-4444-5555-8888-333333333333',
  status: 'queued', hasActiveRun: true, activeRunIds: ['fixture-run-cron'], totalTokens: 0,
});
const settled = { ...live, status: 'done', hasActiveRun: false, activeRunIds: [],
  agentRuntime: { id: 'openclaw' }, runtimeMs: 42000 };
const identity = { agentId: 'main', name: 'Fixture agent', avatar: '', avatarStatus: 'none' };
const scenario = {
  assistantName: 'Threads roster fixture', serverVersion: '2026.11.13', serverBuildId,
  emitPresenceOnConnect: false, sessionKey: live.key, sessions: [live, group, cron],
  featureMethods: [...new Set([...defaultControlUiFeatureMethods, 'sessions.list', 'sessions.subscribe'])],
  methodResponses: {
    'agents.list': { defaultId: 'main', mainKey: 'main', scope: 'agent',
      agents: [{ id: 'main', name: identity.name, identity: { name: identity.name } }] },
    'agent.identity.get': identity,
    'system-presence': [],
  },
};
const initScript = createControlUiMockGatewayInitScript(scenario);
const bootstrap = createControlUiMockBootstrapConfig(scenario);
assert.ok(initScript.includes('openclawControlUiE2eGateway'));
process.stdout.write(JSON.stringify({ pathname: '/sessions', initScript, bootstrap, epoch, live, group, cron, settled }));
