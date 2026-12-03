import assert from 'node:assert/strict';
import { candidateFixture, sha } from './checkout-links-fixture.mjs';

const { origin, page, assets, blocked, missingAssets, errors, wire, manifest, manifestSha256, required, close } =
  await candidateFixture();
let stage = 'load exact primary Chat';
try {
  await page.clock.setFixedTime(new Date(wire.epoch));
  const document = await page.goto(origin + wire.pathname, { timeout: 15_000 });
  assert.ok(document?.ok());
  assert.equal(sha(await document.body()), manifest.files['control-ui/index.html']);
  await page.waitForFunction(() => window.openclawControlUi?.snapshot().gatewayPhase === 'connected');
  await page.clock.install({ time: new Date(wire.epoch) });

  const [first, second] = wire.sessions;
  const [firstSnapshot, secondSnapshot] = wire.snapshots;
  const pane = page.locator('openclaw-chat-pane.chat-pane-cache__pane--active');
  const transcript = pane.locator('.chat-thread .chat-group.assistant .chat-text');
  const references = wire.references;
  const row = entry => transcript.locator('p').filter({ hasText: entry.marker });
  const githubHref = (repo, entry) =>
    `https://github.com/${repo}/${entry.kind === 'issue' ? 'issues' : 'pull'}/${entry.number}`;
  const waitForSession = async session => {
    await page.waitForFunction(key => window.openclawControlUi?.snapshot().sessionKey === key, session.key);
    await transcript.getByText(session.marker, { exact: true }).waitFor();
  };
  const reads = () => page.evaluate(() => window.openclawControlUiE2eGateway.findRequests('projects.list'));
  const waitForProjectsAfter = count => page.waitForFunction(previous =>
    window.openclawControlUiE2eGateway.findRequests('projects.list').length > previous, count);
  const waitForCheckout = (key, from = 0) => page.waitForFunction(({ method, key, from }) => {
    const calls = window.openclawControlUiE2eGateway.findRequests(method);
    return calls.length > from && calls.at(-1)?.params?.sessionKeys?.includes(key);
  }, { method: wire.checkoutMethod, key, from });
  const checkoutRequests = () => page.evaluate(method =>
    window.openclawControlUiE2eGateway.findRequests(method).length, wire.checkoutMethod);
  const publishCheckout = entry => page.evaluate(({ event, entry }) => {
    window.openclawControlUiE2eGateway.emit(event, { sessions: { [entry.key]: entry.snapshot } });
  }, { event: wire.checkoutEvent, entry });

  async function verifyLinks(entries, target) {
    for (const entry of entries) {
      const paragraph = row(entry);
      await paragraph.waitFor();
      const href = target ? githubHref(target, entry) : entry.href;
      const anchor = paragraph.locator(`a[href=${JSON.stringify(href)}]`);
      await anchor.waitFor({ state: 'attached' });
      assert.deepEqual(await paragraph.locator('a').evaluateAll(anchors => anchors.map(node => node.href)), [href]);
      if (target) assert.equal(await anchor.getAttribute('data-github-kind'), entry.kind);
    }
  }

  async function verifyPlain(entries) {
    for (const entry of entries) {
      const paragraph = row(entry);
      await paragraph.waitFor();
      assert.equal(await paragraph.locator('a').count(), 0, entry.marker);
    }
  }

  stage = 'first checkout snapshot and an unsettled projects list';
  await waitForSession(first);
  await waitForProjectsAfter(0);
  await waitForCheckout(first.key);
  await publishCheckout(firstSnapshot);
  await page.clock.runFor(120);
  await verifyLinks(references.explicit);
  await verifyPlain([...references.checkout, ...references.named, ...references.blocked]);

  stage = 'failed catalog still keeps contextual text plain';
  await page.evaluate(() => window.openclawControlUiE2eGateway.rejectDeferred('projects.list',
    { code: 'UNAVAILABLE', message: 'Synthetic catalog not available' }));
  await page.clock.runFor(170);
  await verifyPlain([...references.checkout, ...references.named, ...references.blocked]);
  await verifyLinks(references.explicit);

  stage = 'authorized project settlement releases fork and named links but keeps bound PR separate';
  const beforeRetry = (await reads()).length;
  await page.evaluate(() => {
    const gateway = window.openclawControlUiE2eGateway;
    gateway.deferNext('projects.list');
    gateway.emit('config.changed', { hash: 'fixture-catalog-retry' });
  });
  await waitForProjectsAfter(beforeRetry);
  await verifyPlain([...references.checkout, ...references.named]);
  await page.evaluate(result => window.openclawControlUiE2eGateway.resolveDeferred('projects.list', result), wire.writerResult);
  await verifyLinks(references.checkout, wire.sourceRepos.first);
  await verifyLinks(references.named, wire.sourceRepos.named);
  await verifyLinks(references.explicit);
  await verifyPlain(references.blocked);
  assert.equal(await transcript.locator(`a[href^="https://github.com/${wire.sourceRepos.bound}/"]`).count(), 0);

  stage = 'Side Chat shares authorized checkout and project links with settled assistant answers';
  await page.keyboard.press('Control+Shift+s');
  const side = page.getByRole('region', { name: 'Side chat', exact: true });
  await side.waitFor();
  const sideAnswer = side.locator('.chat-group.assistant .chat-text');
  await sideAnswer.getByText(first.marker, { exact: true }).waitFor();
  const firstSideLink = sideAnswer.locator(`a[href=${JSON.stringify(githubHref(wire.sourceRepos.first, references.checkout[0]))}]`);
  await firstSideLink.waitFor();
  const namedSideLink = sideAnswer.locator(`a[href=${JSON.stringify(wire.namedPreviewUrl)}]`);
  await namedSideLink.waitFor();
  const sideQuestion = side.locator('.chat-group.user .chat-text');
  await sideQuestion.getByText('Original PR', { exact: false }).waitFor();
  assert.equal(await sideQuestion.locator('a[data-github-kind]').count(), 0);
  for (const entry of references.blocked) {
    assert.equal(await sideAnswer.locator('p').filter({ hasText: entry.marker }).locator('a').count(), 0);
  }
  const { checkoutRepository: _sideRetired, ...sideRetiredSnapshot } = firstSnapshot.snapshot;
  await publishCheckout({ key: first.key, snapshot: {
    ...sideRetiredSnapshot, pullRequests: [], branchRead: false, status: 'unavailable',
  } });
  await firstSideLink.waitFor({ state: 'detached' });
  await namedSideLink.waitFor();
  await publishCheckout(firstSnapshot);
  await firstSideLink.waitFor();
  await page.keyboard.press('Control+Shift+s');
  await side.waitFor({ state: 'hidden' });

  stage = 'generated named link opens its own synthetic hover card';
  await row(references.named[0]).locator(`a[href=${JSON.stringify(wire.namedPreviewUrl)}]`).focus();
  await page.clock.runFor(700);
  const cardTitle = page.locator('.link-reader-hovercard .link-reader-hovercard__title')
    .filter({ hasText: wire.namedPreviewTitle });
  await cardTitle.waitFor();
  assert.equal(await cardTitle.getAttribute('href'), wire.namedPreviewUrl);
  await page.keyboard.press('Escape');

  stage = 'authoritative non-checkout publication removes retired checkout links';
  const { checkoutRepository: _retired, ...retiredSnapshot } = firstSnapshot.snapshot;
  await publishCheckout({ key: first.key, snapshot: {
    ...retiredSnapshot, pullRequests: [], branchRead: false, status: 'unavailable',
  } });
  await row(references.checkout[0]).locator('a').waitFor({ state: 'detached' });
  await verifyPlain(references.checkout);
  await verifyLinks(references.named, wire.sourceRepos.named);
  await verifyLinks(references.explicit);
  await publishCheckout(firstSnapshot);
  await verifyLinks(references.checkout, wire.sourceRepos.first);

  stage = 'same-document second session never borrows first checkout';
  await page.evaluate(pathname => window.openclawControlUi.navigate('chat', { pathname }), wire.secondaryPath);
  await waitForSession(second);
  await waitForCheckout(second.key);
  await verifyPlain(references.checkout);
  await verifyLinks(references.explicit);
  await publishCheckout(secondSnapshot);
  await verifyLinks(references.checkout, wire.sourceRepos.second);
  await verifyLinks(references.named, wire.sourceRepos.named);
  assert.equal(await transcript.locator(`a[href^="https://github.com/${wire.sourceRepos.first}/"]`).count(), 0);

  stage = 'read-only reconnect retires granted origins and waits for its own catalog';
  const beforeReconnection = (await reads()).length;
  const previousCheckoutRequests = await checkoutRequests();
  await page.evaluate(result => {
    const gateway = window.openclawControlUiE2eGateway;
    gateway.setOnline(false);
    gateway.setOperatorScopes(['operator.read']);
    gateway.setMethodResponse('projects.list', result);
    gateway.deferNext('projects.list');
  }, wire.readerResult);
  await page.waitForFunction(() => window.openclawControlUi?.snapshot().gatewayPhase === 'reconnecting');
  await page.clock.runFor(1350);
  await page.evaluate(() => window.openclawControlUiE2eGateway.setOnline(true));
  await page.waitForFunction(() => window.openclawControlUi?.snapshot().gatewayPhase === 'connected');
  await waitForSession(second);
  await waitForProjectsAfter(beforeReconnection);
  await waitForCheckout(second.key, previousCheckoutRequests);
  await publishCheckout(secondSnapshot);
  await verifyPlain([...references.checkout, ...references.named, ...references.blocked]);
  await verifyLinks(references.explicit);
  await page.evaluate(result => window.openclawControlUiE2eGateway.resolveDeferred('projects.list', result), wire.readerResult);
  await verifyLinks(references.checkout, wire.sourceRepos.second);
  await verifyPlain([...references.named, ...references.blocked]);
  await verifyLinks(references.explicit);

  stage = 'verify scoped reads, packaged bytes and no outgoing activity';
  const frames = await page.evaluate(() => window.openclawControlUiE2eGateway.findRequests());
  const methods = frames.map(frame => frame.method);
  const watched = frames.filter(frame => frame.method === wire.checkoutMethod);
  const catalogs = frames.filter(frame => frame.method === 'projects.list');
  const previews = frames.filter(frame => frame.method === 'forge.preview');
  assert.ok(watched.some(frame => frame.params.sessionKeys.includes(first.key)));
  assert.ok(watched.some(frame => frame.params.sessionKeys.includes(second.key)));
  assert.ok(catalogs.length >= 3);
  assert.ok(frames.some(frame => frame.method === 'sessions.companion.state' && frame.params.sessionKey === first.key));
  assert.equal(methods.includes('sessions.companion.ask'), false);
  assert.ok(previews.some(frame => frame.params.url === wire.namedPreviewUrl));
  assert.ok(previews.every(frame => wire.previewUrls.includes(frame.params.url)), 'Unexpected synthetic preview target');
  assert.deepEqual(methods.filter(method => /^(?:chat\.(?:send|inject|abort)|agent|tools?\.invoke|config\.(?:set|patch|apply)|sessions\.(?:create|delete|reset|dispatch|send|patch)|sessions\.github\.(?:publish|confirm)|forge\.detail)$/u.test(method)), []);
  for (const file of required) assert.ok(assets.has(file), `${file} served from manifest`);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  assert.deepEqual([...missingAssets], []);
  console.log(JSON.stringify({ exactCanonicalCheckoutLinks: true, source: manifest.source, manifestSha256,
    catalogRequestCount: catalogs.length, checkoutSubscriptions: watched.length, verifiedAssets: assets.size,
    rejectedCatalogKeptPlain: true, explicitAndNamedLinks: true, forkIndependentOfBoundPull: true,
    retiredCheckoutRemoved: true, secondSessionCheckout: true, readOnlyOriginHidden: true, namedHoverCard: true,
    settledSideChatUsesSameScope: true,
    unexpectedNetwork: 0, writes: 0 }));
} catch (error) {
  console.error(JSON.stringify({ checkoutLinksStage: stage, browserErrors: errors.length,
    missingLocalAssets: missingAssets.size, blockedRequests: blocked.length }));
  throw error;
} finally {
  await close();
}
