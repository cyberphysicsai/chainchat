import assert from 'node:assert/strict';
import { deviceSecurityFixture } from './device-security-fixture.mjs';

const modelsPath = '/settings/model-providers';
const { openSettings, assets, deviceMenuAssets, blocked, missingAssets, errors, wire,
  manifest, manifestSha256, required, close } = await deviceSecurityFixture({
  source: 'c8fb7d547db1af6a2669e4ff816e52f1915c64d6',
  tree: '288a28ae4aac5d093adfe2c16b6ad4350f6774e2',
  paths: new Set([modelsPath]), scenario: 'model-discovery-publication',
  assetMarker: 'model-providers__catalog-feedback', clipboardFixture: false,
});

const authMethod = 'models.authStatus';
const inventoryMethod = 'models.list';
const forcedScope = { agentId: wire.agentId, refresh: true };
const forcedReads = (page) => page.evaluate(() => window.openclawControlUiE2eGateway.requests
  .filter(({ method, params }) => ['models.authStatus', 'models.list'].includes(method) && params?.refresh === true)
  .map(({ method, params }) => ({ method, agentId: params.agentId })));
const hold = (page, method) => page.evaluate(({ method, match }) =>
  window.openclawControlUiE2eGateway.deferNext(method, match), { method, match: forcedScope });
const waitAfter = (page, method, offset, match = forcedScope) => page.waitForFunction(({ method, offset, match }) =>
  window.openclawControlUiE2eGateway.findRequests(method, match).length > offset, { method, offset, match });
const release = (page, method, result) => page.evaluate(({ method, result, match }) => {
  const gateway = window.openclawControlUiE2eGateway;
  gateway.setMethodResponse(method, result);
  gateway.resolveDeferred(method, result, { match });
}, { method, result, match: forcedScope });
const scoped = method => ({ method, agentId: wire.agentId });
const facts = {};
let stage = 'startup';

try {
  const models = await openSettings(modelsPath, 'admin');
  const { page } = models;
  const settings = page.locator('openclaw-model-providers-page');
  const primary = settings.locator('.model-providers__defaults openclaw-select-picker').first();
  const trigger = primary.locator('.picker-select__trigger');
  const warning = settings.locator('.model-providers__catalog-feedback [role="alert"]');
  const progress = settings.locator('.model-providers__catalog-feedback [role="status"]');
  const option = reference => primary.locator(`[role="option"][data-value="${reference}"]`);
  const starter = option(wire.modelRefs.starter);
  const discovered = option(wire.modelRefs.discovered);
  const recovered = option(wire.modelRefs.recovered);
  const requestMethods = () => page.evaluate(() => window.openclawControlUiE2eGateway.requests.map(({ method }) => method));

  stage = 'published starter stays selectable during pending discovery';
  const readScope = { agentId: wire.agentId };
  await waitAfter(page, authMethod, 0, readScope);
  await waitAfter(page, inventoryMethod, 0, readScope);
  await trigger.click();
  await starter.waitFor({ state: 'visible' });
  assert.equal(await starter.isEnabled(), true);
  assert.notEqual(await starter.getAttribute('aria-disabled'), 'true');
  assert.equal(await discovered.count(), 0);
  assert.equal(await warning.isVisible(), false);
  assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
  facts.starterSelectableWithPendingProvider = true;
  await progress.waitFor({ state: 'visible' });
  assert.equal((await progress.textContent()).trim(), 'Checking models…');
  facts.checkingModelsTextVisible = true;

  stage = 'catalog publication updates the open picker';
  const pastReads = await page.evaluate(({ method, match }) =>
    window.openclawControlUiE2eGateway.findRequests(method, match).length,
  { method: inventoryMethod, match: readScope });
  await page.evaluate(({ catalog, agentId }) => {
    const gateway = window.openclawControlUiE2eGateway;
    gateway.setMethodResponse('models.list', catalog);
    gateway.emit('chat.metadata.changed', { agentId, modelCatalogChanged: true,
      authChanged: false, commandsChanged: false });
  }, { catalog: wire.loaded, agentId: wire.agentId });
  await waitAfter(page, inventoryMethod, pastReads, readScope);
  await discovered.waitFor({ state: 'visible' });
  await progress.waitFor({ state: 'hidden' });
  assert.equal(await starter.isVisible(), true);
  assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
  facts.openPickerAdoptsPublishedModel = true;
  await page.keyboard.press('Escape');

  stage = 'Refresh waits for the scoped auth response before fresh inventory';
  assert.deepEqual(await forcedReads(page), []);
  const authOffset = await hold(page, authMethod);
  const inventoryOffset = await hold(page, inventoryMethod);
  await settings.getByRole('button', { name: 'Refresh', exact: true }).click();
  await waitAfter(page, authMethod, authOffset);
  // Let queued browser work settle while the reply is still held by the stock deferral contract.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.deepEqual(await forcedReads(page), [scoped(authMethod)]);
  await release(page, authMethod, { ...wire.auth, ts: wire.auth.ts + 1 });
  await waitAfter(page, inventoryMethod, inventoryOffset);
  assert.deepEqual(await forcedReads(page), [scoped(authMethod), scoped(inventoryMethod)]);
  facts.authResponsePrecedesForcedInventory = true;

  stage = 'failed inventory surfaces Retry and keeps the starter';
  await release(page, inventoryMethod, wire.failure);
  const retry = warning.getByRole('button', { name: 'Retry', exact: true });
  await retry.waitFor({ state: 'visible' });
  assert.equal(await retry.isEnabled(), true);
  await trigger.click();
  await starter.waitFor({ state: 'visible' });
  assert.notEqual(await starter.getAttribute('aria-disabled'), 'true');
  await page.keyboard.press('Escape');
  facts.failedInventoryKeepsStarterAndOffersRetry = true;

  stage = 'Retry sends catalog-only discovery and recovered choices reach the open picker';
  const retryOffset = await hold(page, inventoryMethod);
  await retry.click();
  await waitAfter(page, inventoryMethod, retryOffset);
  const ordered = [scoped(authMethod), scoped(inventoryMethod), scoped(inventoryMethod)];
  assert.deepEqual(await forcedReads(page), ordered);
  await trigger.click();
  await starter.waitFor({ state: 'visible' });
  assert.equal(await recovered.count(), 0);
  await release(page, inventoryMethod, wire.retried);
  await warning.waitFor({ state: 'hidden' });
  await recovered.waitFor({ state: 'visible' });
  assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(await recovered.isEnabled(), true);
  assert.deepEqual(await forcedReads(page), ordered);
  facts.retryUsesOneCatalogReadAndRecoversOpenPicker = true;

  stage = 'manifest and safety audit';
  const stateChanging = (await requestMethods()).filter(method =>
    /^(?:agent|chat\.send|config\.(?:set|patch|apply)|agents\.(?:update|create|delete)|gateway\.restart\.request)$/u.test(method)
    || /^(?:models\.(?!list$|authStatus$)|sessions\.(?:patch|create|delete|send)$)/u.test(method));
  assert.deepEqual(stateChanging, []);
  await models.close();
  assert.deepEqual(required.filter(asset => !assets.has(asset)), []);
  assert.ok(deviceMenuAssets.size > 0);
  assert.deepEqual([...missingAssets], []);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ canonicalModelsDiscoveryControlsPass: true, source: manifest.source, manifestSha256,
    verifiedAssets: assets.size, ...facts, forcedReads: ordered, modelSelectionWrites: 0,
    actualGatewayWrites: 0, actualProviderCalls: 0 }));
} catch (error) {
  console.error(JSON.stringify({ stage, reason: String(error?.message ?? '').split('\n')[0].slice(0, 180),
    ...facts, verifiedAssets: assets.size, missingAssets: [...missingAssets].slice(0, 12), blocked, errors }));
  process.exitCode = 1;
} finally {
  await close();
}
