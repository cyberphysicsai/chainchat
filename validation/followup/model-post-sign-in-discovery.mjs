import assert from 'node:assert/strict';
import { deviceSecurityFixture } from './device-security-fixture.mjs';

const modelsPath = '/settings/model-providers';
const { openSettings, assets, deviceMenuAssets, blocked, missingAssets, errors, wire,
  manifest, manifestSha256, required, close } = await deviceSecurityFixture({
  source: 'c8fb7d547db1af6a2669e4ff816e52f1915c64d6',
  tree: '288a28ae4aac5d093adfe2c16b6ad4350f6774e2',
  paths: new Set([modelsPath]), scenario: 'model-post-sign-in-discovery',
  assetMarker: 'model-providers__catalog-feedback', clipboardFixture: false,
});

const authMethod = 'models.authStatus';
const inventoryMethod = 'models.list';
const scope = { agentId: wire.agentId };
const forced = { ...scope, refresh: true };
const facts = {};
let stage = 'startup';

try {
  const models = await openSettings(modelsPath, 'admin');
  const { page } = models;
  const settings = page.locator('openclaw-model-providers-page');
  const primary = settings.locator('.model-providers__defaults openclaw-select-picker').first();
  const trigger = primary.locator('.picker-select__trigger');
  const progress = settings.locator('.model-providers__catalog-feedback [role="status"]');
  const option = reference => primary.locator(`[role="option"][data-value="${reference}"]`);
  const starter = option(wire.modelRefs.starter);
  const discovered = option(wire.modelRefs.discovered);
  const dialog = page.locator('openclaw-modal-dialog');
  const reads = (method, match) => page.evaluate(({ method, match }) =>
    window.openclawControlUiE2eGateway.findRequests(method, match), { method, match });
  const waitAfter = (method, offset, match) => page.waitForFunction(({ method, offset, match }) =>
    window.openclawControlUiE2eGateway.findRequests(method, match).length > offset, { method, offset, match });
  const hold = (method, match) => page.evaluate(({ method, match }) =>
    window.openclawControlUiE2eGateway.deferNext(method, match), { method, match });
  const release = (method, match, result, publish = true) => page.evaluate(({ method, match, result, publish }) => {
    const gateway = window.openclawControlUiE2eGateway;
    if (publish) gateway.setMethodResponse(method, result);
    gateway.resolveDeferred(method, result, { match });
  }, { method, match, result, publish });

  stage = 'start stock credential-only device sign-in';
  await waitAfter(authMethod, 0, scope);
  await waitAfter(inventoryMethod, 0, scope);
  await trigger.waitFor();
  const defaultLabel = (await trigger.textContent()).trim();
  assert.match(defaultLabel, /Fixture starter/u);
  assert.equal(await progress.isVisible(), false);
  await settings.locator('[data-models-connect]').click();
  await dialog.locator(`[data-models-login-provider="${wire.provider}"]`).click();
  await dialog.locator('[data-models-login-choice] button').filter({
    has: page.getByText(wire.methodLabel, { exact: true }),
  }).click();
  await waitAfter('models.authLogin', 0, scope);
  const login = await reads('models.authLogin');
  assert.equal(login.length, 1);
  const sessionId = login[0].params.sessionId;
  assert.equal(typeof sessionId, 'string');
  assert.ok(sessionId.length > 0);
  assert.deepEqual(login[0].params, { ...scope, authChoice: wire.authChoice, sessionId });
  const wizard = { sessionId };
  stage = 'deliver the observed stock gateway-owned device progress';
  await waitAfter('wizard.next', 0, wizard);
  const wizardOffset = await hold('wizard.next', wizard);
  await release('wizard.next', wizard, { done: false, status: 'running', step: wire.device }, false);
  await dialog.getByText(wire.device.deviceCode.code, { exact: true }).waitFor();
  assert.equal(await dialog.getByRole('link', { name: 'Reopen browser tab', exact: true }).count(), 0);
  assert.equal(await dialog.getByRole('button', { name: 'Continue', exact: true }).count(), 0);
  await waitAfter('wizard.next', wizardOffset, wizard);
  assert.deepEqual((await reads('wizard.next')).map(request => request.params), [wizard, wizard]);
  facts.stockCredentialWizardStarted = true;

  stage = 'native invalidation waits for the pending terminal wizard receipt';
  const authOffset = await hold(authMethod, forced);
  const catalogOffset = await hold(inventoryMethod, forced);
  await page.evaluate((agentId) => window.openclawControlUiE2eGateway.emit('chat.metadata.changed', {
    agentId, authChanged: true, modelCatalogChanged: true, commandsChanged: false,
  }), wire.agentId);
  assert.equal((await reads(authMethod, forced)).length, authOffset);
  assert.equal((await reads(inventoryMethod, forced)).length, catalogOffset);
  await release('wizard.next', wizard, { done: true, status: 'done' }, false);
  stage = 'read scoped auth before starting provider inventory';
  await waitAfter(authMethod, authOffset, forced);
  assert.equal((await reads(inventoryMethod, forced)).length, catalogOffset);
  await release(authMethod, forced, wire.signedIn);
  await waitAfter(inventoryMethod, catalogOffset, forced);
  await release(inventoryMethod, forced, wire.pending);
  stage = 'show the completed sign-in receipt while account discovery is pending';
  await dialog.getByRole('status').getByRole('heading', {
    name: `${wire.methodLabel} is ready`, exact: true,
  }).waitFor();
  stage = 'publish the saved-credentials notice in the Models workspace before dismissal';
  const savedCredentials = `${wire.methodLabel}: Provider credentials saved.`;
  const workspaceNotice = settings.locator('.callout.success[role="status"]').filter({ hasText: savedCredentials });
  await workspaceNotice.waitFor({ state: 'attached' });
  assert.equal((await workspaceNotice.textContent()).trim(), savedCredentials);
  facts.signInDialogAndWorkspaceNoticeVerified = true;
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal((await reads(authMethod, forced)).length, authOffset + 1);
  assert.equal((await reads(inventoryMethod, forced)).length, catalogOffset + 1);
  facts.completedSignInRefreshedScopedAuthThenInventory = true;

  stage = 'signed-in account and pending catalog keep the previous default and give usable starter choices';
  const providerRow = settings.locator(`li.provider-row[data-provider-id="${wire.provider}"]`);
  const summary = providerRow.locator('button.provider-row__summary');
  await summary.waitFor();
  if ((await summary.getAttribute('aria-expanded')) !== 'true') await summary.click();
  await providerRow.getByText(wire.account, { exact: true }).waitFor();
  assert.equal((await trigger.textContent()).trim(), defaultLabel);
  await trigger.click();
  await starter.waitFor({ state: 'visible' });
  await progress.waitFor({ state: 'visible' });
  assert.equal((await progress.textContent()).trim(), 'Checking models…');
  assert.equal(await starter.isEnabled(), true);
  assert.notEqual(await starter.getAttribute('aria-disabled'), 'true');
  assert.equal(await discovered.count(), 0);
  assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
  facts.signedInAccountAndStarterVisibleDuringDiscovery = true;

  stage = 'normal post-login gateway publication reaches the same open picker';
  const listOffset = (await reads(inventoryMethod, scope)).length;
  await page.evaluate(({ agentId, catalog }) => {
    const gateway = window.openclawControlUiE2eGateway;
    gateway.setMethodResponse('models.list', catalog);
    gateway.emit('chat.metadata.changed', { agentId, authChanged: false,
      modelCatalogChanged: true, commandsChanged: false });
  }, { agentId: wire.agentId, catalog: wire.loaded });
  await waitAfter(inventoryMethod, listOffset, scope);
  await discovered.waitFor({ state: 'visible' });
  await progress.waitFor({ state: 'hidden' });
  assert.equal(await discovered.isEnabled(), true);
  assert.equal(await starter.isVisible(), true);
  assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
  facts.discoveredAccountModelAppearedInSameOpenPicker = true;

  stage = 'verify asset manifest and absence of model activation, provider requests or settings writes';
  const requests = await page.evaluate(() => window.openclawControlUiE2eGateway.requests.map(({ method }) => method));
  assert.deepEqual(requests.filter(method =>
    /^(?:agent|chat\.send|config\.(?:set|patch|apply)|wizard\.(?:start|cancel))$/u.test(method) ||
    /^models\.(?!list$|authStatus$|authLogin$)/u.test(method)), []);
  await models.close();
  assert.deepEqual(required.filter(asset => !assets.has(asset)), []);
  assert.ok(deviceMenuAssets.size > 0);
  assert.deepEqual([...missingAssets], []);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ canonicalPostSignInDiscoveryPass: true, source: manifest.source, manifestSha256,
    verifiedAssets: assets.size, ...facts, activeDefaultRetained: true, actualProviderCalls: 0, actualConfigWrites: 0 }));
} catch (error) {
  console.error(JSON.stringify({ stage, kind: error?.code === 'ERR_ASSERTION' ? 'assertion' : error?.name === 'TimeoutError' ? 'timeout' : 'runtime',
    ...facts, verifiedAssets: assets.size, missingAssets: [...missingAssets].slice(0, 12), blocked, errors }));
  process.exitCode = 1;
} finally {
  await close();
}
