import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

assert.equal(process.argv.length, 4);
const [source, serverBuildId] = process.argv.slice(2);
const fromSource = file => import(pathToFileURL(path.join(source, file)).href);
const { createControlUiMockGatewayInitScript, createControlUiMockBootstrapConfig } =
  await fromSource('ui/src/test-helpers/control-ui-e2e.ts');
const { defaultControlUiFeatureMethods } = await fromSource('ui/src/test-helpers/control-ui-e2e-defaults.ts');
const { sourceConfigSnapshot } = await fromSource('ui/src/lib/config/config-snapshot.test-support.ts');
const { catalogModel } = await fromSource('ui/src/e2e/model-catalog-fixtures.test-support.ts');

const agentId = 'main';
const provider = 'openai';
const starter = catalogModel(provider, 'l80-starter', 'Fixture starter');
const discovered = catalogModel(provider, 'l80-discovered', 'Fixture discovered');
const recovered = catalogModel(provider, 'l80-recovered', 'Fixture recovered');
const auth = { ts: Date.now(), providers: [{ provider, displayName: 'OpenAI', status: 'ok',
  profiles: [{ profileId: 'openai:l80-fixture', type: 'oauth', status: 'ok' }] }] };
const pending = { models: [starter], pendingProviders: [provider] };
const loaded = { models: [starter, discovered], pendingProviders: [],
  providerOutcomes: [{ provider, status: 'ready' }] };
const failure = { models: [starter], refreshFailed: true, pendingProviders: [],
  providerOutcomes: [{ provider, status: 'unavailable' }] };
const retried = { ...loaded, models: [...loaded.models, recovered] };
const modelRef = model => `${model.provider}/${model.id}`;
const starterRef = modelRef(starter);
const denied = { __mockError: { code: 'FORBIDDEN', message: 'Fixture disallows mutations' } };
const scenario = {
  serverVersion: '2026.11.13', serverBuildId, assistantName: 'Catalog discovery fixture',
  defaultAgentId: agentId, agentModel: starterRef, controlUiBuildSource: 'configured',
  emitPresenceOnConnect: false, operatorScopes: ['operator.admin'],
  featureMethods: [...new Set([...defaultControlUiFeatureMethods, 'models.authStatus', 'models.list', 'usage.status'])],
  models: pending.models,
  methodResponses: {
    'config.get': sourceConfigSnapshot({ agents: { defaults: { model: starterRef } } }, 'fixture-l80-unmodified'),
    'models.list': pending, 'models.authStatus': auth,
    'usage.status': { updatedAt: auth.ts, providers: [] },
    'config.set': denied, 'config.patch': denied, 'config.apply': denied, 'chat.send': denied, agent: denied,
  },
};

process.stdout.write(JSON.stringify({
  bootstrap: createControlUiMockBootstrapConfig(scenario),
  roles: { admin: createControlUiMockGatewayInitScript(scenario) },
  agentId, provider, auth, loaded, failure, retried,
  modelRefs: { starter: starterRef, discovered: modelRef(discovered), recovered: modelRef(recovered) },
}));
