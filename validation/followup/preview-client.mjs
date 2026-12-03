import assert from 'node:assert/strict';
import { candidateFixture, sha } from './preview-scope-fixture.mjs';

const { origin, page, assets, blocked, missingAssets, errors, wire, manifest, manifestSha256, required, close } =
  await candidateFixture();
let stage = 'open the native Chat route with an isolated Gateway';

try {
  const { cold, shared: oldPending, afterCancel: replacement } = wire.samples;
  assert.ok([cold, oldPending, replacement].every(item => item.agentId === 'main'));
  // Keep prefetch from claiming the uncached focus target before its UI activation.
  await page.addInitScript(() => Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }));
  await page.clock.setFixedTime(new Date(wire.epoch));
  const documentResponse = await page.goto(origin + cold.pathname, { timeout: 15_000 });
  assert.ok(documentResponse?.ok());
  assert.equal(sha(await documentResponse.body()), manifest.files['control-ui/index.html']);
  await page.waitForFunction(() => window.openclawControlUi?.snapshot().gatewayPhase === 'connected');
  await page.clock.install({ time: new Date(wire.epoch) });

  const oldDocument = await page.evaluateHandle(() => document);
  const pane = page.locator('openclaw-chat-pane.chat-pane-cache__pane--active');
  const provider = pane.locator('openclaw-link-reader-hovercard-provider');
  const card = page.locator('.link-reader-hovercard');
  const loader = page.locator('.link-reader-hovercard[data-loading="true"]');
  const title = card.locator('.link-reader-hovercard__title');
  const anchor = sample => pane.getByRole('link', { name: sample.linkName, exact: true });
  const matching = url => page.evaluate(({ method, url }) =>
    window.openclawControlUiE2eGateway.findRequests(method, { url }), { method: wire.method, url });
  const settle = sample => page.evaluate(({ method, url, payload }) =>
    window.openclawControlUiE2eGateway.resolveDeferred(method, payload, { match: { url } }),
  { method: wire.method, url: sample.href, payload: sample.response });
  const navigate = async (route, pathname) => {
    await page.evaluate(({ route, pathname }) => window.openclawControlUi.navigate(route, { pathname }), { route, pathname });
    await page.waitForFunction(pathname => location.pathname === pathname, pathname);
  };
  const focus = async sample => {
    await anchor(sample).waitFor();
    assert.equal(await anchor(sample).getAttribute('href'), sample.href);
    assert.equal((await matching(sample.href)).length, 0);
    await anchor(sample).focus();
    await page.waitForFunction(({ method, url }) => window.openclawControlUiE2eGateway
      .findRequests(method, { url }).length === 1, { method: wire.method, url: sample.href });
    await page.clock.runFor(325);
  };
  const show = async sample => {
    await settle(sample);
    await title.filter({ hasText: sample.response.title }).waitFor();
    assert.equal(await title.getAttribute('href'), sample.href);
  };

  stage = 'establish visible success and then a held loader on the original client';
  await focus(cold);
  assert.equal(await card.count(), 0);
  await show(cold);
  const oldClient = await provider.evaluateHandle(element => element.client);
  assert.ok(await oldClient.evaluate(client => client?.connected === true));
  assert.equal(await provider.evaluate(element => element.agentId), 'main');
  await anchor(cold).blur();
  await page.clock.runFor(220);
  await card.waitFor({ state: 'detached' });
  await navigate('chat', oldPending.pathname);
  await focus(oldPending);
  await loader.waitFor();
  const [oldRequest] = await matching(oldPending.href);
  assert.equal(typeof oldRequest.id, 'string');

  stage = 'apply a different loopback Gateway in ordinary Connection settings';
  await navigate('connection', '/settings/connection');
  const setting = page.locator('openclaw-connection-page .settings-section').filter({
    has: page.locator('.settings-section__heading').getByText('Connection', { exact: true }),
  });
  await setting.getByText('Connected', { exact: true }).waitFor();
  const field = setting.getByLabel('Gateway URL', { exact: true });
  const original = new URL(await field.inputValue());
  assert.equal(original.hostname, '127.0.0.1');
  assert.equal(original.origin, origin.replace(/^http:/u, 'ws:'));
  const nextGateway = `ws://127.0.0.1:${original.port === '19998' ? '19999' : '19998'}`;
  const oldAddresses = await page.evaluate(() => window.openclawControlUiE2eGateway.socketUrls());
  assert.ok(oldAddresses.length > 0 && !oldAddresses.includes(nextGateway));
  await field.fill(nextGateway);
  await setting.getByRole('button', { name: 'Apply and reconnect', exact: true }).click();
  await page.waitForFunction(url => window.openclawControlUiE2eGateway.socketUrls().at(-1) === url &&
    window.openclawControlUi?.snapshot().gatewayPhase === 'connected', nextGateway);
  assert.equal(await field.inputValue(), nextGateway);
  assert.equal(await page.evaluate(documentRef => document === documentRef, oldDocument), true);

  stage = 'bind the same agent to a distinct client without carrying loader success';
  await navigate('chat', replacement.pathname);
  await focus(replacement);
  assert.equal(await page.evaluate(documentRef => document === documentRef, oldDocument), true);
  const clientFacts = await provider.evaluate((element, prior) => ({
    sameAgent: element.agentId === 'main', stoppedPrior: prior?.connected === false,
    activeReplacement: Boolean(element.client && element.client !== prior && element.client.connected),
  }), oldClient);
  assert.deepEqual(clientFacts, { sameAgent: true, stoppedPrior: true, activeReplacement: true });
  assert.equal(await card.count(), 0);
  const [replacementRequest] = await matching(replacement.href);
  assert.notEqual(replacementRequest.id, oldRequest.id);
  assert.equal(replacementRequest.params.agentId, 'main');
  await settle(oldPending);
  await page.evaluate(({ id, payload }) => window.openclawControlUiE2eGateway.deliverLatest({
    type: 'res', id, ok: true, payload,
  }), { id: oldRequest.id, payload: oldPending.response });
  await page.clock.runFor(325);
  assert.equal(await card.count(), 0, 'Retired preview success must not unlock the replacement client');
  await show(replacement);
  await oldClient.dispose();
  await oldDocument.dispose();

  stage = 'verify immutable assets, owned synthetic sockets and read-only requests';
  const { addresses, methods } = await page.evaluate(() => ({
    addresses: window.openclawControlUiE2eGateway.socketUrls(),
    methods: window.openclawControlUiE2eGateway.findRequests().map(frame => frame.method),
  }));
  assert.ok(addresses.every(address => address === nextGateway || new URL(address).origin === original.origin));
  assert.deepEqual(methods.filter(method => /^(?:chat\.(?:send|inject|abort)|agent|tools?\.invoke|config\.(?:set|patch|apply)|sessions\.(?:create|delete|reset|dispatch|send|patch)|sessions\.github\.(?:publish|confirm)|github\.(?:detail|image))$/u.test(method)), []);
  assert.ok(required.every(file => assets.has(file)));
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  assert.deepEqual([...missingAssets], []);
  console.log(JSON.stringify({ exactCanonicalPreviewClientReplacement: true, source: manifest.source,
    manifestSha256, verifiedAssets: assets.size, oldAndNewClientObserved: true, sameDocument: true,
    sameAgent: true, nativeApplyAndReconnect: true, oldClientStopped: true, staleResultIgnored: true,
    replacementLoaderWaitedForSuccess: true, syntheticSockets: addresses.length, outsideRequests: 0, realWrites: 0 }));
} catch (error) {
  console.error(JSON.stringify({ previewClientStage: stage, browserErrors: errors.length,
    verifiedAssets: assets.size, blockedRequests: blocked.length, missingLocalAssets: missingAssets.size }));
  throw error;
} finally {
  await close();
}
