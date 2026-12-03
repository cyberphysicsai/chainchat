import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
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
const provider = 'github-copilot';
const manifest = JSON.parse(await fs.readFile(path.join(source, 'extensions', provider, 'openclaw.plugin.json'), 'utf8'));
const method = manifest.providerAuthChoices.find(choice => choice.provider === provider && choice.method === 'device');
assert.equal(method.choiceId, 'github-copilot');
assert.equal(method.appGuidedAuth, 'device-code');
assert.equal(method.credentialOnly, true);
const capability = { provider, apiKeySupported: false, quickApiKeySetup: false, loginOptions: [{
  id: method.choiceId, brandId: provider, label: method.choiceLabel, hint: method.choiceHint,
  kind: method.appGuidedAuth, featured: method.onboardingFeatured === true,
}] };

const starter = catalogModel('openrouter', 'l80-starter', 'Fixture starter');
const discovered = catalogModel(provider, 'l80-account-model', 'Fixture account model');
const ref = model => `${model.provider}/${model.id}`;
const starterRef = ref(starter);
const initial = { models: [starter], pendingProviders: [], providerOutcomes: [{ provider: 'openrouter', status: 'ready' }] };
const pending = { ...initial, pendingProviders: [provider] };
const loaded = { models: [starter, discovered], pendingProviders: [],
  providerOutcomes: [...initial.providerOutcomes, { provider, status: 'ready' }] };
const initialAuth = { ts: Date.now(), providerCapabilities: [capability], providers: [
  { provider: 'openrouter', displayName: 'OpenRouter', status: 'static', profiles: [], apiKey: { source: 'config' } },
] };
const account = 'l80-fixture@example.invalid';
const signedIn = { ...initialAuth, ts: initialAuth.ts + 1, providers: [...initialAuth.providers,
  { provider, displayName: method.choiceLabel, status: 'ok', profiles: [{
    profileId: `${provider}:l80-fixture`, type: 'oauth', status: 'ok', email: account,
  }] },
] };
const device = { id: 'l80-device-step', type: 'progress', executor: 'gateway',
  title: 'Connect the fixture account', message: 'A simulated account is ready to confirm.',
  deviceCode: { code: 'L80-FIXTURE' } };
const denied = { __mockError: { code: 'FORBIDDEN', message: 'Fixture prohibits config and model mutations' } };
const scenario = {
  serverVersion: '2026.11.13', serverBuildId, assistantName: 'Post-sign-in discovery fixture',
  defaultAgentId: agentId, agentModel: starterRef, controlUiBuildSource: 'configured',
  emitPresenceOnConnect: false, operatorScopes: ['operator.admin'],
  featureMethods: [...new Set([...defaultControlUiFeatureMethods,
    'models.authStatus', 'models.authLogin', 'usage.status', 'wizard.next'])],
  deferredRequests: [{ method: 'wizard.next' }],
  models: initial.models,
  methodResponses: {
    'config.get': sourceConfigSnapshot({ agents: { defaults: { model: starterRef } } }, 'fixture-l80-post-sign-in'),
    'models.list': initial, 'models.authStatus': initialAuth,
    'usage.status': { updatedAt: initialAuth.ts, providers: [] },
    'models.authLogin': { done: false, status: 'running' },
    'wizard.next': { done: false, status: 'running', step: device },
    'config.set': denied, 'config.patch': denied, 'config.apply': denied, 'chat.send': denied, agent: denied,
  },
};

process.stdout.write(JSON.stringify({
  bootstrap: createControlUiMockBootstrapConfig(scenario), roles: { admin: createControlUiMockGatewayInitScript(scenario) },
  agentId, provider, authChoice: method.choiceId, methodLabel: method.choiceLabel, device, signedIn, pending, loaded, account,
  modelRefs: { starter: starterRef, discovered: ref(discovered) },
}));
