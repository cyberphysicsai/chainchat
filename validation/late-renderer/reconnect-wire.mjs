import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [source, serverBuildId] = process.argv.slice(2);
assert.equal(process.argv.length, 4);
assert.ok(serverBuildId);
const fromSource = (file) => import(pathToFileURL(path.join(source, file)).href);
const { createControlUiMockGatewayInitScript, createControlUiMockBootstrapConfig,
  defaultControlUiFeatureMethods } =
  await fromSource('ui/src/test-helpers/control-ui-e2e.ts');
const { TEST_LINK_READER, testLinkPreview } = await fromSource('ui/src/test-helpers/link-reader.ts');

const epoch = Date.now();
const warmStates = [
  { repository: 'openclaw/openclaw', id: 9010, state: 'Open', tone: 'positive', colorVariable: '--ok' },
  { repository: 'openclaw/site-fixture', id: 9010, state: 'Closed', tone: 'negative', colorVariable: '--danger' },
  { repository: 'openclaw/openclaw', id: 9012, state: 'Merged', tone: 'accent', colorVariable: '--pr-merged' },
  { repository: 'openclaw/openclaw', id: 9013, state: 'Draft', tone: 'neutral', colorVariable: '--muted' },
  { repository: 'openclaw/openclaw', id: 9014, state: null, tone: null, colorVariable: '--muted' },
];
const warmLinks = Array.from({ length: 8 }, (_, index) => {
  const status = warmStates[index];
  const repository = status?.repository ?? 'openclaw/openclaw';
  const id = status?.id ?? (9010 + index);
  return {
    label: 'Warm item ' + (index + 1),
    title: 'Synthetic warm result ' + (index + 1),
    href: `https://github.com/${repository}/pull/${id}`,
    status,
  };
});
const links = [
  { label: 'First public pull request', title: 'Synthetic first public result', id: 3434 },
  { label: 'Abandoned public pull request', title: 'Synthetic abandoned public result', id: 141270 },
  { label: 'Retired connection pull request', title: 'Synthetic old connection result', id: 99816 },
].map(({ label, title, id }) => {
  const href = 'https://github.com/openclaw/openclaw/pull/' + id;
  const preview = testLinkPreview({ url: href, title, subtitle: 'openclaw/openclaw #' + id,
    badge: { label: 'Open', tone: 'positive' } });
  return { href, label, title, preview };
});
const previewCases = [
  ...warmLinks.map(({ href, title, status }) => ({ href, preview: testLinkPreview({
    url: href, title,
    ...(status ? { badge: status.state ? { label: status.state, tone: status.tone } : undefined } : {}),
  }) })),
  ...links,
];
const markdownLink = ({ label, href }) => '[' + label + '](' + href + ')';
const scenario = {
  serverVersion: '2026.11.13', serverBuildId, controlUiBuildSource: 'configured', emitPresenceOnConnect: false,
  controlUiLinkReaders: [TEST_LINK_READER],
  featureMethods: [...new Set([...defaultControlUiFeatureMethods, 'forge.preview', 'forge.detail'])],
  deferredRequests: links.map(({ href }) => ({ method: 'forge.preview', match: { url: href } })),
  methodResponses: {
    'forge.preview': { cases: previewCases.map(({ href, preview }) => ({ match: { url: href }, response: preview })) },
  },
  historyMessages: [{ role: 'assistant', timestamp: epoch,
    content: 'Inspect these links: ' + [...warmLinks, ...links]
      .map(link => link.status ? link.href : markdownLink(link)).join(' · ') }],
};
process.stdout.write(JSON.stringify({
  initScript: createControlUiMockGatewayInitScript(scenario),
  bootstrap: createControlUiMockBootstrapConfig(scenario),
  pathname: '/chat', epoch, links, warmLinks,
}));
