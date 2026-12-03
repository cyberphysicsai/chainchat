import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [source, serverBuildId] = process.argv.slice(2);
assert.ok(serverBuildId);
const {
  controlUiSessionUrl, createControlUiMockGatewayInitScript, createControlUiMockBootstrapConfig,
  defaultControlUiFeatureMethods,
} = await import(pathToFileURL(path.join(source, 'ui/src/test-helpers/control-ui-e2e.ts')));

const repo = 'fixture-dev/offline-examples';
const base = 'https://github.com/' + repo;
const href = (suffix) => base + suffix;
const item = (label, suffix, id, kind, bare = true) => ({
  label, href: href(suffix), text: bare ? `#${id}` : `${repo}#${id}`,
  accessible: bare ? `${repo}#${id}` : undefined, kind, bare, marked: true,
});
const user = [
  item('User bare issue', '/issues/11', 11, 'issue'),
  { label: 'User custom label', href: href('/pull/12'), text: 'Review deployment changes', bare: false, marked: true },
];
const assistant = [
  item('Agent bare issue discussion', '/issues/13?notification_referrer_id=25#issuecomment-17', 13, 'issue'),
  item('Agent backtick pull diff', '/pull/14/files?diff=split#diff-aabb', 14, 'pull'),
  item('Agent matching short label', '/pull/15', 15, 'pull', false),
  item('Agent matching qualified label', '/issues/16', 16, 'issue', false),
  item('Agent pull commit link', '/pull/17/commits/1234567#diff-cafe', 17, 'pull'),
  { label: 'Agent file URL', href: href('/blob/release/v2/docs/Sample%20note.md?plain=1#L2'), text: 'Sample note.md', bare: true, marked: true },
  { label: 'Agent tree URL', href: href('/tree/release/v2/docs/Deep%20Folder/?tab=readme#examples'), text: `${repo}/…/Deep Folder`, bare: true, marked: true },
  { label: 'Agent generic repository path', href: href('/actions/runs/18'), text: `github.com/${repo}/actions/runs/18`, bare: true, marked: true },
  { label: 'Agent repository root', href: base, text: repo, bare: true, marked: true },
];
const badge = href('/pull/19');
const inline = 'keep this as code ' + href('/pull/20');
const fenced = href('/issues/21');
const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZp8AAAAASUVORK5CYII=';

const userMarkdown = [
  `${user[0].label}: ${user[0].href}`,
  `${user[1].label}: [${user[1].text}](${user[1].href})`,
  `Image-only case: [![Fixture badge](${pixel})](${badge})`,
  `Mixed inline case: \`${inline}\``,
  ['```text', fenced, '```'].join('\n'),
].join('\n\n');

const authoredLinks = new Map([
  [assistant[1].href, `\`${assistant[1].href}\``],
  [assistant[2].href, `[#15](${assistant[2].href})`],
  [assistant[3].href, `[${assistant[3].text}](${assistant[3].href})`],
]);
const assistantMarkdown = assistant.map(entry =>
  `${entry.label}: ${authoredLinks.get(entry.href) ?? entry.href}`).join('\n\n');
const footer = [31, 32, 33, 34, 35].map(number => ({
  href: href('/pull/' + number), text: '#' + number, label: `Fixture source ${number}`,
}));
const footerMarkdown = 'Footer-only comparison.\n\n' + footer.map(row => `[${row.label}](${row.href})`).join(' ');
const marker = 'Compare the shorthand sources.';
const session = {
  key: 'agent:main:github-markdown-rendering', sessionId: '81b14499-9fc1-43f2-a872-186698cc2890',
  label: 'Isolated GitHub Markdown', kind: 'direct', agentId: 'main', updatedAt: Date.now(),
};
const messages = [
  ['user', userMarkdown], ['assistant', assistantMarkdown], ['user', marker], ['assistant', footerMarkdown],
].map(([role, text], index) => ({
  role, timestamp: session.updatedAt + index, content: [{ type: 'text', text }],
  __openclaw: { id: `${session.sessionId}:${index + 1}`, seq: index + 1 },
}));
const scenario = {
  assistantName: 'Isolated Markdown fixture', serverVersion: '2026.11.13', serverBuildId,
  emitPresenceOnConnect: false, featureMethods: [...new Set([...defaultControlUiFeatureMethods, 'chat.startup', 'chat.history'])],
  sessionKey: session.key, sessions: [session], sessionTranscripts: { [session.key]: { messages } },
};
process.stdout.write(JSON.stringify({
  initScript: createControlUiMockGatewayInitScript(scenario),
  bootstrap: createControlUiMockBootstrapConfig(scenario),
  pathname: new URL(controlUiSessionUrl('http://127.0.0.1/', session.key)).pathname,
  sessionKey: session.key,
  user, assistant, footer, badge, inline, fenced,
}));
