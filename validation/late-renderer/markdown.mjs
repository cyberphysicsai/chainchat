import assert from 'node:assert/strict';
import { candidateFixture, sha } from './candidate-fixture.mjs';

const { origin, page, assets, blocked, missingAssets, errors, wire, manifest, manifestSha256, required, close } =
  await candidateFixture('markdown');
let stage = 'load compiled candidate Chat';
try {
  const document = await page.goto(origin + wire.pathname, { timeout: 15_000 });
  assert.ok(document?.ok());
  assert.equal(sha(await document.body()), manifest.files['control-ui/index.html']);
  await page.waitForFunction(() => window.openclawControlUi?.snapshot().gatewayPhase === 'connected');

  const chat = page.locator('openclaw-chat-pane.chat-pane-cache__pane--active .chat-thread');
  const contextFor = role => chat.locator('.chat-group.' + role + ' .chat-text');
  const link = (within, href) => within.locator(`a[href="${href}"]`);
  const icon = element => element.evaluate(anchor => {
    const style = getComputedStyle(anchor, '::before');
    return { content: style.content, mask: style.maskImage };
  });
  const selectedText = element => element.evaluate(anchor => {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(anchor);
    selection.removeAllRanges();
    selection.addRange(range);
    const text = selection.toString();
    selection.removeAllRanges();
    return text;
  });
  async function verifyLink(role, row) {
    stage = role + ' ' + row.label;
    const current = link(contextFor(role), row.href);
    await current.waitFor();
    assert.equal(await current.textContent(), row.text);
    assert.equal(await current.and(contextFor(role).getByRole('link', { name: row.accessible ?? row.text, exact: true })).count(), 1);
    assert.equal(await current.getAttribute('href'), row.href);
    if (row.accessible) assert.equal(await current.getAttribute('aria-label'), row.accessible);
    assert.equal(await current.getAttribute('data-github-kind'), row.kind ?? null);
    assert.equal(await current.evaluate(anchor => anchor.classList.contains('markdown-github-link')), row.marked);
    assert.equal(await current.evaluate(anchor => anchor.classList.contains('markdown-github-item')), Boolean(row.kind));
    assert.equal(await current.evaluate(anchor => anchor.classList.contains('markdown-bare-url')), row.bare);
    assert.equal(await current.locator('img, svg').count(), 0);
    if (!row.kind && row.bare) assert.equal(await current.getAttribute('title'), row.href);
    const mark = await icon(current);
    assert.equal(mark.content, '""');
    assert.match(mark.mask, /^url\("data:image\/svg\+xml,/u);
    assert.equal(await selectedText(current), row.text);
    return mark.mask;
  }

  const icons = new Map();
  for (const [role, rows] of [['user', wire.user], ['assistant', wire.assistant]]) {
    for (const row of rows) {
      const mask = await verifyLink(role, row);
      icons.set(row.kind ?? 'repository', mask);
    }
  }
  assert.equal(new Set(icons.values()).size, 3, 'Repository, issue and pull-request marks are distinct');
  console.log(JSON.stringify({ stage: 'normal link labels checked', user: wire.user.length, assistant: wire.assistant.length }));

  stage = 'badge, mixed inline code and fenced code stay undecorated';
  const badge = link(contextFor('user'), wire.badge);
  await badge.waitFor();
  await badge.getByRole('img', { name: 'Fixture badge', exact: true }).waitFor();
  assert.equal(await badge.getAttribute('data-github-kind'), null);
  assert.equal(await badge.evaluate(anchor => anchor.classList.contains('markdown-github-link')), false);
  assert.equal((await icon(badge)).mask, 'none');
  const mixed = contextFor('user').locator('p code').filter({ hasText: wire.inline });
  const fenced = contextFor('user').locator('pre code').filter({ hasText: wire.fenced });
  await mixed.waitFor();
  await fenced.waitFor();
  assert.equal(await mixed.textContent(), wire.inline);
  assert.equal(await fenced.locator('a').count(), 0);
  assert.equal(await mixed.locator('a').count(), 0);
  assert.equal(await chat.locator(`a[href="${wire.fenced}"]`).count(), 0);
  assert.equal(await chat.locator('a[href$="/pull/20"]').count(), 0);

  stage = 'compact same-repository footer uses short labels with descriptive accessible names';
  for (const row of wire.footer) {
    const current = link(contextFor('assistant'), row.href);
    await current.waitFor();
    assert.equal(await current.textContent(), row.text);
    assert.equal(await current.getAttribute('data-github-kind'), 'pull');
    assert.equal(await current.getAttribute('aria-label'), `${row.text}: ${row.label}`);
    assert.equal(await selectedText(current), row.text);
  }
  stage = 'check the scoped initial transcript request and read-only boundaries';
  const frames = await page.evaluate(() => window.openclawControlUiE2eGateway.findRequests());
  const methods = frames.map(request => request.method);
  const observedHistory = frames.find(({ method, params }) => method === 'sessions.messages.subscribe' &&
    params?.key === wire.sessionKey && params.initialHistory && typeof params.initialHistory === 'object');
  assert.ok(observedHistory, 'The stock Chat client did not request initial history with the selected session subscription');
  assert.deepEqual(methods.filter(method => /^(?:chat\.(?:send|inject|abort)|config\.(?:patch|set|apply)|agent$|tools?\.invoke|sessions\.(?:delete|reset))$/u.test(method)), []);
  for (const name of required) assert.ok(assets.has(name), name + ' served');
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  assert.deepEqual([...missingAssets], []);
  console.log(JSON.stringify({ canonicalCandidateGitHubMarkdownLinks: true, source: manifest.source, manifestSha256, syntheticGateway: true,
    initialHistoryTransport: observedHistory.method,
    ordinaryLinks: wire.user.length + wire.assistant.length, compactFooterLinks: wire.footer.length,
    generatedItemsUseShortLabels: true, authoredLabelsPreserved: true, compactFooterUsesShortLabels: true, exactOriginalDestinations: true,
    accessibleNamesAndSelectedText: true, bundledDecorativeMasks: true, excludedBadgeAndCode: true,
    verifiedAssets: assets.size, outsideRequests: 0, browserErrors: 0 }));
} catch (error) {
  const facts = await page?.evaluate(() => ({
    path: location.pathname,
    chips: document.querySelectorAll('.chat-thread a.markdown-github-item').length,
    githubLinks: document.querySelectorAll('.chat-thread a.markdown-github-link').length,
    codeBlocks: document.querySelectorAll('.chat-thread pre code').length,
  })).catch(() => null);
  console.error(JSON.stringify({ result: 'FAIL', stage, facts, error: String(error?.message ?? error).slice(0, 1500),
    blocked: blocked.length, browserErrors: errors.length, missingAssets: [...missingAssets].slice(0, 5) }));
  process.exitCode = 1;
} finally {
  await close();
}
