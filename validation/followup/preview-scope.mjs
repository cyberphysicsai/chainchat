import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { candidateFixture, sha } from './preview-scope-fixture.mjs';

const { origin, page, assets, blocked, missingAssets, errors, wire, manifest, manifestSha256, required, close } =
  await candidateFixture();
let stage = 'hold the verified hovercard runtime';
const gate = Promise.withResolvers();
const entered = Promise.withResolvers();
const modulePath = required.find(name => name.startsWith('assets/link-reader-hovercard-'));
assert.ok(modulePath, 'The manifest must identify the hovercard runtime');
// Match the same nested asset paths as the fixture server while holding only the pinned module.
const moduleRequest = url => url.origin === origin &&
  url.pathname.replace(/^.*\/assets\//u, '/assets/') === '/' + modulePath;
const hovercardDefined = () => page.evaluate(() =>
  Boolean(customElements.get('openclaw-link-reader-hovercard-provider')));
let moduleHits = 0;
let nestedModuleRequest = false;
let capturedRoutes = 0;
const hold = async route => {
  if (route.request().method() !== 'GET') return route.fallback();
  moduleHits++;
  nestedModuleRequest ||= new URL(route.request().url()).pathname !== '/' + modulePath;
  entered.resolve();
  await gate.promise;
  return route.fallback();
};

try {
  // A loader can only be measured before background warming owns that target.
  // Freeze the warmer's visibility input and keep the application page active for focus and Activity reads.
  await page.addInitScript(() => Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }));
  await page.route(moduleRequest, hold);
  const { cold, afterCancel, shared, alternate, retired, reconnected } = wire.samples;
  await page.clock.setFixedTime(new Date(wire.epoch));
  const document = await page.goto(origin + cold.pathname, { timeout: 15_000 });
  assert.ok(document?.ok());
  assert.equal(sha(await document.body()), manifest.files['control-ui/index.html']);
  await page.waitForFunction(() => window.openclawControlUi?.snapshot().gatewayPhase === 'connected');
  await page.clock.install({ time: new Date(wire.epoch) });

  const pane = page.locator('openclaw-chat-pane.chat-pane-cache__pane--active');
  const card = page.locator('.link-reader-hovercard');
  const loader = page.locator('.link-reader-hovercard[data-loading="true"]');
  const title = card.locator('.link-reader-hovercard__title');
  const activity = page.locator('openclaw-activity-page');
  const popup = page.locator('openclaw-tooltip .tooltip-surface[popover]:popover-open');
  const chatLink = sample => pane.getByRole('link', { name: sample.linkName, exact: true });
  const pullLink = item => activity.locator(`.activity-feed__pr[href=${JSON.stringify(item.row.url)}]`);
  const awaitRequests = (url, count = 1) => page.waitForFunction(({ method, url, count }) =>
    window.openclawControlUiE2eGateway.findRequests(method, { url }).length === count,
  { method: wire.method, url, count });
  const rpcFrames = () => page.evaluate(() => window.openclawControlUiE2eGateway.findRequests());
  const matchingPreviews = url => page.evaluate(({ method, url }) =>
    window.openclawControlUiE2eGateway.findRequests(method, { url }), { method: wire.method, url });
  const settle = (url, value) => page.evaluate(({ method, url, value }) =>
    window.openclawControlUiE2eGateway.resolveDeferred(method, value, { match: { url } }), { method: wire.method, url, value });
  const reject = ({ row, failure }) => page.evaluate(({ method, url, failure }) => {
    const { message, retryable, retryAfterMs } = failure;
    window.openclawControlUiE2eGateway.rejectDeferred(method, {
      code: 'UNAVAILABLE', message, retryable,
      ...(retryAfterMs === undefined ? {} : { details: { retryAfterMs } }),
    }, { match: { url } });
  }, { method: wire.method, url: row.url, failure });
  const navigate = async (route, pathname) => {
    capturedRoutes++;
    await page.evaluate(({ route, pathname }) => window.openclawControlUi.navigate(route, { pathname }), { route, pathname });
    await page.waitForFunction(pathname => location.pathname === pathname, pathname);
  };
  const navigateChat = async sample => {
    await navigate('chat', sample.pathname);
    await page.waitForFunction(key => window.openclawControlUi?.snapshot().sessionKey === key, sample.key);
    await chatLink(sample).waitFor();
  };
  const dismiss = async link => {
    await link.blur();
    await page.mouse.move(1, 1);
    await page.clock.runFor(220);
    await card.waitFor({ state: 'detached' });
  };
  const focusChat = async (sample, loading) => {
    assert.equal((await matchingPreviews(sample.href)).length, 0, 'Warming must not own this activation');
    await chatLink(sample).focus();
    await awaitRequests(sample.href);
    await page.clock.runFor(325);
    if (loading) await loader.waitFor();
    else assert.equal(await card.count(), 0, 'The new scope must remain silent before a visible success');
  };
  const showChatResult = async sample => {
    await settle(sample.href, sample.response);
    await title.filter({ hasText: sample.response.title }).waitFor();
    assert.equal(await title.getAttribute('href'), sample.href);
    assert.equal(await card.locator('.link-reader-hovercard__subtitle').getAttribute('href'), sample.href);
  };
  const assertDestination = async (link, href) => {
    assert.equal(await link.getAttribute('href'), href);
    assert.equal(await link.evaluate(anchor => anchor.href), href);
  };

  stage = 'preserve exact named destination before the preview module loads';
  const first = chatLink(cold);
  await first.waitFor();
  await assertDestination(first, cold.href);
  assert.equal(await first.getAttribute('title'), null, 'GitHub link rendering already strips the authored title');
  assert.equal((await matchingPreviews(cold.href)).length, 0);
  assert.equal(await hovercardDefined(), false, 'Preview runtime is still cold before native focus');
  await first.evaluate(anchor => { anchor.title = 'Fixture competing title'; });
  assert.equal(await first.getAttribute('title'), 'Fixture competing title');
  await first.focus();
  await page.clock.runFor(450);
  await Promise.race([entered.promise, delay(8000, undefined, { ref: false }).then(() => {
    throw new Error('The exact hovercard module was not requested');
  })]);
  assert.ok(moduleHits >= 1, 'The manifest-verified optional renderer is still held');
  assert.equal(assets.has(modulePath), false);
  assert.equal(await hovercardDefined(), false);
  assert.equal((await matchingPreviews(cold.href)).length, 0);
  assert.equal(await first.getAttribute('title'), '', 'The competing native title should be suppressed');
  assert.equal(await popup.count(), 0);
  assert.equal(await card.count(), 0);
  await assertDestination(first, cold.href);
  gate.resolve();
  await awaitRequests(cold.href);
  assert.equal(await hovercardDefined(), true);
  assert.ok(assets.has(modulePath), 'The held module was served by the manifest verifier');
  await page.unroute(moduleRequest, hold);
  assert.equal(await first.getAttribute('title'), '');
  assert.equal(await popup.count(), 0);
  await assertDestination(first, cold.href);
  assert.equal(await card.count(), 0);

  stage = 'retire the cold Chat activation before its settled result returns';
  await dismiss(first);
  await settle(cold.href, cold.response);
  await page.clock.runFor(325);
  await navigateChat(afterCancel);
  await focusChat(afterCancel, false);
  await dismiss(chatLink(afterCancel));

  stage = 'open the native Activity provider and its scoped session data';
  await navigate('activity', '/activity');
  await activity.locator(`[data-activity-session=${JSON.stringify(wire.activity.key)}]`).waitFor();
  await page.waitForFunction(({ method, key }) => window.openclawControlUiE2eGateway.findRequests(method)
    .some(frame => frame.params?.sessionKeys?.includes(key)), { method: wire.subscribeMethod, key: wire.activity.key });
  await page.evaluate(({ event, key, pullRequests }) => window.openclawControlUiE2eGateway.emit(event,
    { sessions: { [key]: { status: 'ready', rateLimited: false, pullRequests } } }),
  { event: wire.snapshotEvent, key: wire.activity.key, pullRequests: wire.activityCases.map(item => item.row) });

  stage = 'keep genuine Activity session details through access, rate and timeout responses';
  const [positive, ...failures] = wire.activityCases;
  for (const item of failures) {
    const link = pullLink(item);
    await link.waitFor();
    assert.equal(await link.evaluate(anchor => Boolean(anchor.closest('openclaw-activity-session-git'))), true);
    await link.focus();
    await awaitRequests(item.row.url);
    await title.filter({ hasText: item.row.title }).waitFor();
    await reject(item);
    await card.getByRole('status').filter({ hasText: item.failure.message }).waitFor();
    assert.equal(await card.getAttribute('data-cached'), 'true');
    assert.ok((await card.textContent()).includes('Cached details'));
    await assertDestination(title, item.row.url);
    await dismiss(link);
    await link.focus();
    await card.getByRole('status').filter({ hasText: item.failure.message }).waitFor();
    await awaitRequests(item.row.url);
    await dismiss(link);
  }

  stage = 'settle a visible Activity preview and share success with the separate Chat provider';
  const activityLink = pullLink(positive);
  await activityLink.focus();
  await awaitRequests(positive.row.url);
  await title.filter({ hasText: positive.row.title }).waitFor();
  await settle(positive.row.url, positive.response);
  await title.filter({ hasText: positive.response.title }).waitFor();
  assert.equal(await card.getAttribute('data-cached'), 'false');
  await dismiss(activityLink);
  await navigateChat(shared);
  await focusChat(shared, true);
  await showChatResult(shared);
  await dismiss(chatLink(shared));

  stage = 'reset the loader for a different selected agent on the same client';
  await navigateChat(alternate);
  await focusChat(alternate, false);
  await showChatResult(alternate);
  await dismiss(chatLink(alternate));
  await navigateChat(retired);
  await focusChat(retired, true);
  const [retiredRequest] = await matchingPreviews(retired.href);
  assert.equal(typeof retiredRequest.id, 'string');

  stage = 'retire pending success on connection change and keep the new scope silent';
  await page.evaluate(() => window.openclawControlUiE2eGateway.setOnline(false));
  await page.waitForFunction(() => window.openclawControlUi?.snapshot().gatewayPhase === 'reconnecting');
  await page.clock.runFor(1350);
  await page.evaluate(() => window.openclawControlUiE2eGateway.setOnline(true));
  await page.waitForFunction(() => window.openclawControlUi?.snapshot().gatewayPhase === 'connected');
  await navigateChat(reconnected);
  await focusChat(reconnected, false);
  const [newRequest] = await matchingPreviews(reconnected.href);
  assert.notEqual(newRequest.id, retiredRequest.id);
  await settle(retired.href, retired.response);
  await page.evaluate(({ id, payload }) => window.openclawControlUiE2eGateway.deliverLatest({
    type: 'res', id, ok: true, payload,
  }), { id: retiredRequest.id, payload: retired.response });
  await page.clock.runFor(325);
  assert.equal(await card.count(), 0, 'A retired connection did not unlock the new scope');
  await showChatResult(reconnected);
  await dismiss(chatLink(reconnected));

  stage = 'verify the pre-reload wire was read-only and agent-scoped';
  const previousFrames = await rpcFrames();
  const assertPreviewFrames = frames => {
    const requests = frames.filter(frame => frame.method === wire.method);
    assert.ok(requests.length > 0);
    for (const { params } of requests) {
      assert.ok(wire.destinations.includes(params.url), 'Unexpected preview destination');
      const thread = Object.values(wire.samples).find(sample => sample.href === params.url);
      assert.equal(params.agentId ?? 'main', thread?.agentId ?? wire.activity.agentId);
      assert.equal(params.sessionKey, undefined);
    }
    assert.deepEqual(frames.filter(frame => /^(?:chat\.(?:send|inject|abort)|agent|tools?\.invoke|config\.(?:set|patch|apply)|sessions\.(?:create|delete|reset|dispatch|send|patch)|sessions\.github\.(?:publish|confirm)|github\.(?:detail|image))$/u.test(frame.method)), []);
  };
  assertPreviewFrames(previousFrames);

  stage = 'reload the same selected agent and require fresh visible success';
  await page.reload({ timeout: 15_000, waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.openclawControlUi?.snapshot().gatewayPhase === 'connected');
  await focusChat(reconnected, false);
  await showChatResult(reconnected);
  assertPreviewFrames(await rpcFrames());
  for (const file of required) assert.ok(assets.has(file), `${file} served from manifest`);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  assert.deepEqual([...missingAssets], []);
  console.log(JSON.stringify({ exactCanonicalPreviewScope: true, source: manifest.source, manifestSha256,
    verifiedAssets: assets.size, capturedRoutes, separateNativeProviders: ['Activity', 'Chat'],
    accessRateAndTimeoutWithCachedDetails: true, cachedFailuresReused: true,
    crossProviderLoader: true, agentReset: true, connectionReset: true, pageReloadReset: true,
    initialTitleSuppressed: true, preModuleTitleSuppressed: true, pendingResponseTitleSuppressed: true,
    originalAccessibleNameAndNavigableHref: true, moduleHits, nestedModuleRequest,
    lateAndRetiredResultsNeverShown: true, focusTestWithWarmingPaused: true,
    realProviderCalls: 0, unexpectedNetwork: 0, writes: 0 }));
} catch (error) {
  const facts = await page.evaluate(() => ({
    cards: document.querySelectorAll('.link-reader-hovercard').length,
    loading: document.querySelectorAll('.link-reader-hovercard[data-loading="true"]').length,
    activityPullRows: document.querySelectorAll('.activity-feed__pr').length,
    previews: window.openclawControlUiE2eGateway?.findRequests('github.preview').length ?? 0,
    hovercardDefined: Boolean(customElements.get('openclaw-link-reader-hovercard-provider')),
  })).catch(() => null);
  console.error(JSON.stringify({ previewScopeStage: stage, facts, moduleHits, nestedModuleRequest,
    verifiedModuleServed: assets.has(modulePath), browserErrors: errors.length,
    verifiedAssets: assets.size, blockedRequests: blocked.length, missingLocalAssets: missingAssets.size }));
  throw error;
} finally {
  gate.resolve();
  await close();
}
