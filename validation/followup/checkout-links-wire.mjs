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
const { CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT: checkoutEvent,
  SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD: checkoutMethod } = await fromSource('src/gateway/control-ui-contract.ts');

const github = 'https://github.com/';
const pull = (repository, number) => `${github}${repository}/pull/${number}`;
const sourceRepos = { first: 'fixture-fork/checkout-one', second: 'fixture-next/checkout-two',
  bound: 'fixture-upstream/bound-pr', named: 'fixture-build/release-kit', explicit: 'fixture-public/explicit' };
const references = {
  checkout: [
    { marker: 'Original PR', markdown: 'Original PR **#1471** uses the current checkout.', kind: 'pull', number: 1471 },
    { marker: 'Reference uses issue', markdown: 'Reference uses issue #1472 for verification.', kind: 'issue', number: 1472 },
  ],
  named: [
    { marker: 'Display name example', markdown: 'Display name example: ("**release** tools") PR #1473.', kind: 'pull', number: 1473 },
    { marker: 'Basename example', markdown: 'Basename example: release-kit PR #1474.', kind: 'pull', number: 1474 },
  ],
  blocked: [
    { marker: 'Hidden origin example', markdown: 'Hidden origin example: Quiet Vault PR #1475.' },
    { marker: 'Non-GitHub origin example', markdown: 'Non-GitHub origin example: Remote Mirror PR #1476.' },
    { marker: 'Unrecognized quoted qualifier', markdown: 'Unrecognized quoted qualifier: "Unknown Tools" PR #1477.' },
    { marker: 'Ambiguous project example', markdown: 'Ambiguous project example: Common Package PR #1478.' },
  ],
  explicit: [
    { marker: 'Qualified reference example', markdown: 'Qualified reference example: PR fixture-public/explicit#1479.',
      href: pull(sourceRepos.explicit, 1479) },
    { marker: 'Authored link example', markdown: 'Authored link example: [Read the fixture note](https://github.com/fixture-public/explicit/pull/1480?ref=manual#issuecomment-17).',
      href: `${pull(sourceRepos.explicit, 1480)}?ref=manual#issuecomment-17` },
  ],
};
const project = (id, displayName, repositoryIdentity, originUrl) => ({ id, displayName, repositoryIdentity,
  source: 'registered', ...(originUrl ? { originUrl } : {}) });
const writerResult = { projects: [
  project('release-kit', 'Release Tools', sourceRepos.named, `git@github.com:${sourceRepos.named}.git`),
  project('quiet-vault', 'Quiet Vault', 'fixture-hidden/quiet-vault'),
  project('remote-mirror', 'Remote Mirror', 'fixture-mirror/remote-mirror', 'https://forge.invalid/team/remote-mirror.git'),
  project('common-one', 'Common Package', 'fixture-one/common', 'https://github.com/fixture-one/common.git'),
  project('common-two', 'Common Package', 'fixture-two/common', 'https://github.com/fixture-two/common.git'),
] };
const readerResult = { projects: writerResult.projects.map(({ originUrl: _originUrl, ...record }) => record) };
const epoch = Date.now();
const sessions = [
  { key: 'agent:main:fixture-checkout-one', sessionId: 'c1e16819-367d-48fe-8eb8-e05cb45e22e0', marker: 'Checkout one transcript.' },
  { key: 'agent:main:fixture-checkout-two', sessionId: '151c3912-95a6-4e6e-892f-f2f39bdab56f', marker: 'Checkout two transcript.' },
].map((session, index) => ({ ...session, label: `Checkout fixture ${index + 1}`, kind: 'direct', agentId: 'main', updatedAt: epoch + index }));

const repository = value => {
  const [owner, repo] = value.split('/');
  return { owner, repo };
};
const boundPull = { number: 1481, ...repository(sourceRepos.bound), branch: 'work',
  title: 'Separate upstream pull request fixture', url: pull(sourceRepos.bound, 1481), state: 'open' };
const snapshots = sessions.map((session, index) => ({ key: session.key, snapshot: {
  repository: repository(sourceRepos.bound),
  checkoutRepository: { host: 'github.com', ...repository(index === 0 ? sourceRepos.first : sourceRepos.second) },
  pullRequests: [boundPull], rateLimited: false, status: 'ready',
} }));
const commonMarkdown = Object.values(references).flat().map(entry => entry.markdown).join('\n\n');
const transcripts = Object.fromEntries(sessions.map(session => [session.key, { messages: [
  { role: 'assistant', timestamp: session.updatedAt,
    content: [{ type: 'text', text: `${session.marker}\n\n${commonMarkdown}` }],
    __openclaw: { id: `${session.sessionId}:1`, seq: 1 } },
] }]));
const previewUrls = new Set([
  ...[sourceRepos.first, sourceRepos.second].flatMap(repo => references.checkout.map(entry =>
    `${github}${repo}/${entry.kind === 'issue' ? 'issues' : 'pull'}/${entry.number}`)),
  ...references.named.map(entry => pull(sourceRepos.named, entry.number)),
  ...references.explicit.map(entry => entry.href),
  pull(sourceRepos.explicit, 1480),
  boundPull.url,
]);
const namedPreviewUrl = pull(sourceRepos.named, 1473);
const namedPreviewTitle = 'Fixture details from registered origin';
const scenario = {
  assistantName: 'Checkout proof assistant', serverVersion: '2026.11.13', serverBuildId,
  controlUiBuildSource: 'configured', emitPresenceOnConnect: false,
  operatorScopes: ['operator.read', 'operator.write'], controlUiLinkReaders: [TEST_LINK_READER],
  featureMethods: [...new Set([...defaultControlUiFeatureMethods, checkoutMethod, 'projects.list',
    'chat.startup', 'chat.history', 'sessions.companion.state', 'forge.preview', 'forge.detail'])],
  deferredRequests: [{ method: 'projects.list' }],
  methodResponses: {
    [checkoutMethod]: { subscribed: true },
    'projects.list': writerResult,
    'sessions.companion.state': { cases: sessions.map(({ key, marker }) => ({ match: { sessionKey: key }, response: {
      exchanges: [{ question: references.checkout[0].markdown,
        answer: `${marker}\n\n${commonMarkdown}`, ts: epoch }],
    } })) },
    'forge.preview': { cases: [...previewUrls].map(href => ({ match: { url: href }, response: testLinkPreview({
      url: href, title: href === namedPreviewUrl ? namedPreviewTitle : 'Fixture pull request or issue',
      subtitle: new URL(href).pathname.slice(1),
    }) })) },
  },
  sessionKey: sessions[0].key, sessions, sessionTranscripts: transcripts,
};

const pathname = key => new URL(controlUiSessionUrl('http://127.0.0.1/', key)).pathname;
process.stdout.write(JSON.stringify({
  initScript: createControlUiMockGatewayInitScript(scenario),
  bootstrap: createControlUiMockBootstrapConfig(scenario),
  pathname: pathname(sessions[0].key), secondaryPath: pathname(sessions[1].key),
  sessions, sourceRepos, checkoutEvent, checkoutMethod, snapshots,
  writerResult, readerResult, references, namedPreviewUrl, namedPreviewTitle, previewUrls: [...previewUrls], epoch,
}));
