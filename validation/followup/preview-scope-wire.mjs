import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

assert.equal(process.argv.length, 4);
const [source, serverBuildId] = process.argv.slice(2);
assert.ok(serverBuildId);
const fromSource = file => import(pathToFileURL(path.join(source, file)).href);
const { controlUiSessionUrl, createControlUiMockGatewayInitScript, createControlUiMockBootstrapConfig,
  defaultControlUiFeatureMethods } = await fromSource('ui/src/test-helpers/control-ui-e2e.ts');
const { TEST_LINK_READER, testLinkPreview } = await fromSource('ui/src/test-helpers/link-reader.ts');
const { chatSessionListResponse } = await fromSource('ui/src/e2e/chat-flow.test-support.ts');
const { CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT: snapshotEvent,
  SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD: subscribeMethod } = await fromSource('src/gateway/control-ui-contract.ts');

const epoch = Date.now();
const repository = { owner: 'fixture-preview', repo: 'scopes' };
const base = `https://github.com/${repository.owner}/${repository.repo}`;
const method = 'github.preview';
const reader = { ...TEST_LINK_READER, pluginId: 'github', label: 'GitHub', linkReader: {
  ...TEST_LINK_READER.linkReader, hosts: ['github.com'], detailMethod: 'github.detail', previewMethod: method,
} };
const samples = Object.fromEntries([
  ['cold', 'main', 8511], ['afterCancel', 'main', 8516], ['shared', 'main', 8512], ['alternate', 'reviewer', 8513],
  ['retired', 'reviewer', 8514], ['reconnected', 'reviewer', 8515],
].map(([name, agentId, number], index) => {
  const stem = `fixture-preview-${name.toLowerCase()}`;
  const key = `agent:${agentId}:${stem}`;
  const destination = `${base}/issues/${number}`;
  const href = `${destination}?view=${name}#issuecomment-${number}1`;
  return [name, { key, agentId, label: `Fixture ${name}`, kind: 'direct', updatedAt: epoch - 1000 * (index + 1),
    destination, href, linkName: `Open the ${name} fixture`, marker: `Transcript for fixture ${name}.`,
    response: testLinkPreview({ url: href, title: `Settled preview for fixture ${name}`,
      subtitle: `${repository.owner}/${repository.repo} #${number}` }),
    pathname: new URL(controlUiSessionUrl('http://127.0.0.1/', key)).pathname }];
}));
const activity = { key: 'agent:main:fixture-preview-activity', agentId: 'main', label: 'Fixture Git activity',
  createdActor: { type: 'human', id: 'fixture-person', label: 'Fixture Person' }, kind: 'direct', updatedAt: epoch };
const cached = (name, number, failure) => {
  const url = `${base}/pull/${number}`;
  return { row: { ...repository, number, branch: `fixture/${name.replaceAll(' ', '-')}`, url, state: 'open',
    title: `Cached session ${name} details`, additions: 21, deletions: 3 },
  response: testLinkPreview({ url, title: `Enriched Activity ${name} details` }), failure };
};
const activityCases = [
  cached('success', 8521),
  cached('access', 8522, { message: "GitHub access denied (HTTP 403). Check the configured GitHub identity's repository access.",
    retryable: false }),
  cached('rate limit', 8523, { message: 'GitHub API rate limit exceeded (HTTP 429). Wait 40 seconds and retry.',
    retryable: true, retryAfterMs: 40_000 }),
  cached('timeout', 8524, { message: 'GitHub request timed out. Retry shortly.', retryable: true }),
];
const sessions = Object.values(samples).map(({ key, agentId, label, kind, updatedAt }) =>
  ({ key, agentId, label, kind, updatedAt }));
const sessionTranscripts = Object.fromEntries(Object.values(samples).map(sample => [sample.key, { messages: [{
  role: 'assistant', timestamp: sample.updatedAt, __openclaw: { id: `${sample.key}:1`, seq: 1 },
  content: [{ type: 'text', text: `${sample.marker}\n\n[${sample.linkName}](${sample.href} "Fixture fallback title")` }],
}] }]));
const responses = [
  ...Object.values(samples).map(sample => ({ url: sample.href, response: sample.response })),
  ...activityCases.map(sample => ({ url: sample.row.url, response: sample.response })),
];
const scenario = {
  assistantName: 'Preview fixture assistant', serverVersion: '2026.11.13', serverBuildId,
  controlUiBuildSource: 'configured', emitPresenceOnConnect: false, operatorScopes: ['operator.read'],
  controlUiLinkReaders: [reader], sessionKey: samples.cold.key, sessions, sessionTranscripts,
  featureMethods: [...new Set([...defaultControlUiFeatureMethods, subscribeMethod, 'chat.startup', 'chat.history',
    method, 'github.detail'])],
  deferredRequests: responses.map(({ url }) => ({ method, match: { url } })),
  methodResponses: {
    'sessions.list': { cases: [{ match: { includePeople: true }, response: chatSessionListResponse([activity]) },
      { response: chatSessionListResponse(sessions) }] },
    'agents.list': { defaultId: 'main', mainKey: 'main', scope: 'per-sender',
      agents: [{ id: 'main', name: 'Main' }, { id: 'reviewer', name: 'Reviewer' }] },
    [subscribeMethod]: { subscribed: true },
    [method]: { cases: responses.map(({ url, response }) => ({ match: { url }, response })) },
  },
};
process.stdout.write(JSON.stringify({
  initScript: createControlUiMockGatewayInitScript(scenario),
  bootstrap: createControlUiMockBootstrapConfig(scenario),
  epoch, paths: Object.values(samples).map(sample => sample.pathname), samples, method, activity,
  activityCases, snapshotEvent, subscribeMethod, destinations: responses.map(({ url }) => url),
}));
