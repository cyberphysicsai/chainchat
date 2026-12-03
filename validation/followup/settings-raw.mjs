import assert from 'node:assert/strict';
import { settingsFixture } from './settings-fixture.mjs';

const { openSettings, assets, blocked, missingAssets, errors, wire, manifest, manifestSha256, required, close } =
  await settingsFixture('settings-raw');
let stage = 'existing configuration has withheld Raw';
let page;

try {
  page = await openSettings('?section=logging');
  const raw = page.getByRole('button', { name: 'Raw', exact: true });
  const form = page.getByRole('button', { name: 'Form', exact: true });
  const editor = page.locator('.config-raw-field textarea');
  const logLevel = page.locator('#config-section-panel').getByRole('textbox', { name: 'Log level', exact: true });
  const held = page.locator('.config-content-callout').filter({ hasText: 'Your Raw draft is still here.' });
  const requests = (method) => page.evaluate((name) => window.openclawControlUiE2eGateway.findRequests(name), method);
  const count = (method) => requests(method).then((matches) => matches.length);
  const waitForRead = (previous) => page.waitForFunction((before) =>
    window.openclawControlUiE2eGateway.findRequests('config.get').length > before, previous);
  const changeCleanSnapshot = async (snapshot) => {
    const before = await page.evaluate((next) => {
      const gateway = window.openclawControlUiE2eGateway;
      const reads = gateway.findRequests('config.get').length;
      gateway.setMethodResponse('config.get', next);
      gateway.emit('config.changed', { hash: next.hash, ts: Date.now() });
      return reads;
    }, snapshot);
    await waitForRead(before);
  };
  const reconnectWith = async (snapshot) => {
    const before = await page.evaluate((next) => {
      const gateway = window.openclawControlUiE2eGateway;
      const reads = gateway.findRequests('config.get').length;
      gateway.setMethodResponse('config.get', next);
      gateway.setOnline(false);
      return reads;
    }, snapshot);
    await page.waitForFunction(() => window.openclawControlUi?.snapshot().gatewayPhase === 'reconnecting');
    await page.evaluate(() => window.openclawControlUiE2eGateway.setOnline(true));
    await page.waitForFunction(() => window.openclawControlUi?.snapshot().gatewayPhase === 'connected');
    await waitForRead(before);
  };
  const checkBlockedForm = async ({ draftBlocked }) => {
    const rawDisabled = page.getByRole('button', { name: 'Raw', exact: true, pressed: false });
    await logLevel.waitFor();
    await page.getByRole('button', { name: 'Form', exact: true, pressed: true }).waitFor();
    assert.equal(await form.getAttribute('aria-pressed'), 'true');
    assert.equal(await rawDisabled.isDisabled(), true);
    assert.equal(await rawDisabled.getAttribute('title'), 'Raw mode unavailable for this snapshot');
    assert.equal(await editor.count(), 0);
    assert.equal(await logLevel.inputValue(), 'info');
    assert.equal(await logLevel.isEditable(), !draftBlocked);
    assert.equal(await held.isVisible(), draftBlocked);
  };
  const checkNoWrites = async () => {
    for (const method of ['config.set', 'config.patch', 'config.apply', 'config.openFile', 'chat.send', 'agent']) {
      assert.deepEqual(await requests(method), [], 'Unexpected ' + method);
    }
  };

  await page.waitForFunction(() => ['config.get', 'config.schema'].every((method) =>
    window.openclawControlUiE2eGateway.findRequests(method).length > 0));
  await checkBlockedForm({ draftBlocked: false });

  stage = 'new empty configuration allows fresh Raw';
  await changeCleanSnapshot(wire.missing);
  await raw.click();
  await editor.waitFor();
  assert.equal(await raw.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(JSON.parse(await editor.inputValue()), {});

  stage = 'safe authored Raw retains exact comments and layout';
  await changeCleanSnapshot(wire.safe);
  await page.waitForFunction((expected) => document.querySelector('.config-raw-field textarea')?.value === expected, wire.safe.raw);
  assert.equal(await editor.inputValue(), wire.safe.raw);
  const draft = wire.safe.raw.replace("'info'", "'warn'").replace('Safe authored fixture', 'Unsaved fixture draft');
  await editor.fill(draft);
  await checkNoWrites();

  stage = 'a same-auth reconnect preserves an unavailable dirty Raw draft';
  const freshWithheld = { ...wire.withheld, hash: 'withheld-raw-3', configRevisionHash: 'withheld-raw-3',
    appliedConfigHash: 'withheld-raw-3' };
  await reconnectWith(freshWithheld);
  await held.waitFor();
  await checkBlockedForm({ draftBlocked: true });
  assert.equal(await page.locator('.config-raw-actions').count(), 0);
  assert.equal(await held.getByRole('button', { name: 'Discard', exact: true }).isEnabled(), true);
  assert.equal((await page.content()).includes('Unsaved fixture draft'), false);
  await checkNoWrites();

  stage = 'Reload restores the exact retained Raw draft without submitting it';
  const beforeReload = await count('config.get');
  await page.evaluate((snapshot) => window.openclawControlUiE2eGateway.setMethodResponse('config.get', snapshot), wire.safe);
  await held.getByRole('button', { name: 'Reload', exact: true }).click();
  await waitForRead(beforeReload);
  await held.waitFor({ state: 'hidden' });
  await page.waitForFunction((expected) => document.querySelector('.config-raw-field textarea')?.value === expected, draft);
  assert.equal(await raw.getAttribute('aria-pressed'), 'true');
  assert.equal(await editor.inputValue(), draft);
  assert.equal(await editor.isEditable(), true);
  await checkNoWrites();

  stage = 'discard keeps withheld config in editable Form without writing';
  await reconnectWith(freshWithheld);
  await held.waitFor();
  const beforeDiscard = await count('config.get');
  await held.getByRole('button', { name: 'Discard', exact: true }).click();
  await waitForRead(beforeDiscard);
  await held.waitFor({ state: 'hidden' });
  await checkBlockedForm({ draftBlocked: false });
  await checkNoWrites();

  assert.deepEqual(required.filter((asset) => !assets.has(asset)), [], 'Expected routed Settings modules');
  assert.deepEqual([...missingAssets], []);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ settingsRawRendererPass: true, source: manifest.source, manifestSha256,
    withheldExistingForcedForm: true, missingAllowedRaw: true, authoredRawExact: true,
    unavailableDraftReadOnlyForm: true, reloadRestoredExactDraft: true, explicitDiscardRestoredFormEditing: true,
    verifiedUiAssetCount: assets.size, configWriteRequests: 0, actualGatewayCalls: 0 }));
} catch (error) {
  console.error(JSON.stringify({ stage, error: error.message, verifiedUiAssetCount: assets.size,
    missingAssetCount: missingAssets.size, blocked, errors }));
  process.exitCode = 1;
} finally {
  await close();
}
