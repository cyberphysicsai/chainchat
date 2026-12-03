import assert from 'node:assert/strict';
import { candidateFixture, sha } from './candidate-fixture.mjs';

const forbiddenMethods = ['chat.send', 'chat.abort', 'openclaw.chat', 'sessions.abort', 'sessions.create',
  'sessions.delete', 'sessions.reclaim', 'sessions.reset', 'sessions.dispatch', 'config.set', 'config.apply', 'config.patch'];

const { origin, page, assets, blocked, missingAssets, errors, wire, manifest, manifestSha256, required, close } =
  await candidateFixture('reconnect');
let stage = 'load compiled candidate Chat';
try {
  await page.clock.setFixedTime(new Date(wire.epoch));
  stage = 'load-exact-chat-with-fixture-links';
  const initial = await page.goto(origin + wire.pathname, { timeout: 15_000 });
  assert.ok(initial?.ok());
  assert.equal(sha(await initial.body()), manifest.files['control-ui/index.html']);
  await page.waitForFunction(() => window.openclawControlUi?.snapshot().gatewayPhase === 'connected',
    undefined, { polling: 50 });
  await page.clock.install({ time: new Date(wire.epoch) });

  const card = page.locator('.link-reader-hovercard');
  const title = card.locator('.link-reader-hovercard__title');
  const loading = page.locator('.link-reader-hovercard[data-loading="true"]');
  const previews = () => page.evaluate(() =>
    window.openclawControlUiE2eGateway.findRequests('forge.preview').map(call => call.params));
  const target = ({ href }) => page.locator(`openclaw-link-reader-hovercard-provider a[href=${JSON.stringify(href)}]`);
  const holdScope = async (entry, count) => {
    await page.waitForFunction(({ href, expected }) => window.openclawControlUiE2eGateway
      .findRequests('forge.preview').filter(call => call.params.url === href).length === expected,
    { href: entry.href, expected: count });
  };
  const resolve = (entry, preview) => page.evaluate(({ url, value }) => {
    window.openclawControlUiE2eGateway.resolveDeferred('forge.preview', value, { match: { url } });
  }, { url: entry.href, value: preview });
  async function openTitle(expected) {
    await title.filter({ hasText: expected.title }).waitFor();
    assert.equal(await title.getAttribute('href'), expected.href);
  }
  async function dropFocus(link) {
    await link.evaluate(element => element.blur());
    await page.mouse.move(1, 1);
    await page.clock.runFor(350);
    await card.waitFor({ state: 'detached' });
  }
  const [first, abandoned, disconnected] = wire.links;
  const warmHrefs = wire.warmLinks.map(link => link.href);
  async function settleWarmBudget(perHref, expectedInteractiveCounts) {
    await page.waitForFunction(({ urls, count }) => {
      const requests = window.openclawControlUiE2eGateway.findRequests('forge.preview');
      return urls.every(url => requests.filter(call => call.params.url === url).length === count);
    }, { urls: warmHrefs, count: perHref });
    await page.clock.runFor(600);
    const calls = await previews();
    assert.equal(calls.length, 8 * perHref + expectedInteractiveCounts.reduce((sum, count) => sum + count, 0));
    for (const [index, link] of wire.links.entries()) {
      assert.equal(calls.filter(call => call.url === link.href).length, expectedInteractiveCounts[index]);
    }
  }
  async function verifyScopedChipStates() {
    const tracked = wire.warmLinks.filter(link => link.status);
    assert.equal(tracked.length, 5);
    for (const { href, status } of tracked) {
      const chip = target({ href });
      assert.equal(await chip.count(), 1);
      assert.equal(await chip.getAttribute('aria-label'), `${status.repository}#${status.id}`);
      const appearance = await chip.evaluate((element, colorVariable) => {
        const style = getComputedStyle(element);
        return {
          state: element.getAttribute('aria-description'),
          tone: element.getAttribute('data-link-reader-tone'),
          color: style.getPropertyValue('--github-item-tone').trim(),
          expectedColor: style.getPropertyValue(colorVariable).trim(),
        };
      }, status.colorVariable);
      assert.equal(appearance.state, status.state);
      assert.equal(appearance.tone, status.tone);
      assert.ok(appearance.expectedColor);
      assert.equal(appearance.color, appearance.expectedColor);
    }
  }

  stage = 'settle the eight-item visible warm budget without touching interactive URLs';
  await target(first).waitFor();
  assert.equal(await target(first).innerText(), first.label);
  await settleWarmBudget(1, [0, 0, 0]);
  stage = 'render muted and colored chip states by exact repository and item';
  await verifyScopedChipStates();

  stage = 'show the first activated result after a silent pending request';
  await target(first).focus();
  await page.clock.runFor(400);
  await holdScope(first, 1);
  await page.clock.runFor(400);
  assert.equal(await card.count(), 0);
  await resolve(first, first.preview);
  await openTitle(first);
  await dropFocus(target(first));

  stage = 'show a loading card after the first result, then abandon the pending activation';
  await target(abandoned).focus();
  await page.clock.runFor(400);
  await holdScope(abandoned, 1);
  await page.clock.runFor(400);
  await loading.waitFor();
  await dropFocus(target(abandoned));
  await resolve(abandoned, abandoned.preview);
  await page.clock.runFor(400);
  assert.equal(await card.count(), 0, 'The abandoned activation reopened on its late response');

  stage = 'retain one pending old activation before an authenticated reconnect';
  await target(disconnected).focus();
  await page.clock.runFor(400);
  await holdScope(disconnected, 1);
  await page.clock.runFor(400);
  await loading.waitFor();
  await page.evaluate(() => {
    const provider = [...document.querySelectorAll('openclaw-link-reader-hovercard-provider')]
      .find(element => element.querySelector('a.markdown-github-link') && element.client?.connected);
    if (!provider) throw new Error('The mounted Chat preview owner was unavailable');
    window.l30OriginalPreviewClient = provider.client;
    window.l30OriginalPreviewScope = provider.client.recoveryScope;
    window.l30OriginalPreviewGeneration = provider.client.connectionGeneration;
    window.l30OriginalPreviewAgent = provider.agentId;
    window.openclawControlUiE2eGateway.setOnline(false);
  });
  await page.waitForFunction(() => window.openclawControlUi?.snapshot().gatewayPhase === 'reconnecting');
  await page.clock.runFor(1200);
  await page.evaluate(url => {
    const gateway = window.openclawControlUiE2eGateway;
    gateway.deferNext('forge.preview', { url });
    gateway.setOnline(true);
  }, first.href);
  await page.waitForFunction(() => window.openclawControlUi?.snapshot().gatewayPhase === 'connected');
  await dropFocus(target(disconnected));
  await settleWarmBudget(2, [1, 1, 1]);
  stage = 'restore scoped chip colors after the reconnect';
  await verifyScopedChipStates();
  const connection = await page.evaluate(() => {
    const provider = [...document.querySelectorAll('openclaw-link-reader-hovercard-provider')]
      .find(element => element.querySelector('a.markdown-github-link') && element.client?.connected);
    return {
      sameClient: provider?.client === window.l30OriginalPreviewClient,
      sameRecoveryScope: Boolean(provider?.client.recoveryScope) &&
        provider.client.recoveryScope === window.l30OriginalPreviewScope,
      generationAdvanced: provider?.client.connectionGeneration > window.l30OriginalPreviewGeneration,
      sameAgent: provider?.agentId === 'main' && provider.agentId === window.l30OriginalPreviewAgent,
    };
  });
  assert.deepEqual(connection, { sameClient: true, sameRecoveryScope: true, generationAdvanced: true, sameAgent: true });

  stage = 'measure whether a fresh authenticated connection enables loaders before its first success';
  await target(first).focus();
  await page.clock.runFor(400);
  await holdScope(first, 2);
  await page.clock.runFor(400);
  const freshConnectionSilent = await card.count() === 0;
  const loadingBeforeLate = await loading.count();

  stage = 'reject an old-generation response without settling the replacement activation';
  await resolve(disconnected, disconnected.preview);
  await page.clock.runFor(400);
  assert.equal(await title.filter({ hasText: disconnected.title }).count(), 0);
  assert.equal(await loading.count(), loadingBeforeLate);
  const refreshed = { ...first, title: 'Synthetic result from the reconnected Gateway' };
  await resolve(first, { ...first.preview, title: refreshed.title });
  await openTitle(refreshed);
  console.log(JSON.stringify({ event: 'same-auth-reconnect-preview-observed', ...connection,
    initialActivationSilent: true, priorSuccessEnabledLoading: true, abandonedActivationStayedClosed: true,
    retiredSocketCouldNotSettleNewActivation: true, currentResultArrivedWithExactDestination: true,
    freshConnectionSilent, loadingShownBeforeFreshResult: loadingBeforeLate > 0 }));
  stage = 'allow a loader after the replacement Gateway shows its first preview';
  await dropFocus(target(first));
  await page.evaluate(url => window.openclawControlUiE2eGateway.deferNext('forge.preview', { url }), abandoned.href);
  await target(abandoned).focus();
  await page.clock.runFor(400);
  await holdScope(abandoned, 2);
  await page.clock.runFor(400);
  await loading.waitFor();
  const afterSuccess = { ...abandoned, title: 'Synthetic preview after current Gateway warmed' };
  await resolve(abandoned, { ...abandoned.preview, title: afterSuccess.title });
  await openTitle(afterSuccess);

  stage = 'verify synthetic provider request conservation and no external side effects';
  const calls = await previews();
  assert.equal(calls.length, 21);
  const permittedHrefs = new Set([...warmHrefs, ...wire.links.map(link => link.href)]);
  assert.ok(calls.every(call => call.agentId === 'main' && permittedHrefs.has(call.url)));

  const methods = await page.evaluate(() => window.openclawControlUiE2eGateway.findRequests().map(call => call.method));
  const unexpectedMethods = methods.filter(method => forbiddenMethods.includes(method) || method === 'forge.detail');
  console.log(JSON.stringify({ event: 'fixture-isolation', unexpectedMethods: [...new Set(unexpectedMethods)],
    outsideConnections: blocked.length, unservedAssets: missingAssets.size, browserErrors: errors.length,
    requiredAssets: required.filter(name => assets.has(name)).length }));
  assert.deepEqual(unexpectedMethods, []);
  assert.deepEqual(blocked, []);
  assert.deepEqual([...missingAssets], []);
  assert.deepEqual(errors, []);
  assert.ok(required.every(name => assets.has(name)));
  console.log(JSON.stringify({ canonicalCandidateLinkPreviewContext: freshConnectionSilent,
    source: manifest.source, manifestSha256, verifiedAssets: assets.size, sameAuthenticatedRecoveryScope: true,
    connectionGenerationAdvanced: true, sameAgent: true,
    initialActivationSilent: true, priorSuccessEnabledLoading: true,
    abandonedActivationStayedClosed: true, retiredSocketCouldNotSettleNewActivation: true,
    currentResultArrivedWithExactDestination: true, freshConnectionSilent, scopedChipStates: true,
    laterLoaderAfterFreshSuccess: true, syntheticPublicPreviews: calls.length, realProviderCalls: 0, externalConnections: 0, browserErrors: 0 }));
  if (!freshConnectionSilent) process.exitCode = 1;
} catch (error) {
  const facts = await page?.evaluate(() => {
    const ready = window.openclawControlUi?.snapshot();
    const wire = window.openclawControlUiE2eGateway;
    return { chatRoute: location.pathname.startsWith('/chat'), readinessHook: Boolean(ready),
      ready: ready?.ready === true, booted: ready?.booted === true,
      gatewayPhase: ['connecting', 'reconnecting', 'connected', 'offline', 'reload-required'].includes(ready?.gatewayPhase)
        ? ready.gatewayPhase : 'unavailable', mockAttached: Boolean(wire),
      connectRequests: wire?.findRequests('connect').length ?? 0,
      historyRequests: wire?.findRequests('chat.history').length ?? 0,
      cardCount: document.querySelectorAll('.link-reader-hovercard').length,
      previewRequests: wire?.findRequests('forge.preview').length ?? 0 };
  }).catch(() => null);
  console.error(JSON.stringify({ canonicalCandidateLinkPreviewContext: false, stage, facts, verifiedAssets: assets.size,
    forbiddenConnections: blocked.length, browserErrors: errors.length,
    reason: String(error?.message ?? '').split('\n')[0].slice(0, 160) }));
  process.exitCode = 1;
} finally {
  await close();
}
