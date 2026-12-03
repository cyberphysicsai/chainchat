import assert from 'node:assert/strict';
import { settingsFixture } from './settings-fixture.mjs';

const { openSettings, assets, blocked, missingAssets, errors, wire, manifest, manifestSha256, required, close } =
  await settingsFixture('settings-rejection');
const rejectedTitle = 'Settings not applied';
const permissionTitle = 'Couldn’t save settings. Try again.';
const validation = (message) => ({
  code: 'INVALID_REQUEST', message: 'invalid config: logging.level: ' + message,
  details: { issues: [{ path: 'logging.level', message }] },
});
let stage = 'initialize Settings validation pages';

async function openRaw() {
  const page = await openSettings();
  await page.getByRole('button', { name: 'Raw', exact: true }).click();
  const field = page.locator('.config-raw-field');
  const editor = field.locator('textarea');
  await editor.waitFor();
  assert.equal(await editor.inputValue(), wire.original.raw);
  return { page, editor,
    save: page.locator('.config-raw-actions').getByRole('button', { name: 'Save', exact: true }),
    apply: page.getByRole('button', { name: 'Apply changes', exact: true }),
    card: page.locator('.settings-save-indicator--failure:visible'),
    requests: (method) => page.evaluate((name) => window.openclawControlUiE2eGateway.findRequests(name), method),
  };
}

async function checkWrite(view, method, control, expectedRaw, refusal) {
  const before = refusal
    ? await view.page.evaluate((name) => window.openclawControlUiE2eGateway.deferNext(name), method)
    : (await view.requests(method)).length;
  await control.click();
  await view.page.waitForFunction(({ name, count }) =>
    window.openclawControlUiE2eGateway.findRequests(name).length > count, { name: method, count: before });
  const requests = await view.requests(method);
  assert.equal(requests.length, before + 1);
  assert.equal(requests.at(-1).params.baseHash, wire.original.hash);
  assert.equal(requests.at(-1).params.raw, expectedRaw);
  if (refusal) {
    await view.page.evaluate(({ name, error }) => window.openclawControlUiE2eGateway.rejectDeferred(name, error),
      { name: method, error: refusal });
  }
}

async function feedback(view, title, reason) {
  await view.card.getByText(title, { exact: true }).waitFor();
  await view.card.getByText(reason, { exact: true }).waitFor();
  assert.equal(await view.card.locator('.settings-save-indicator__reason').innerText(), reason);
}

try {
  stage = 'validation rejects before Save and preserves the editable Raw draft';
  const save = await openRaw();
  const invalid = validation('Use a supported log level');
  const invalidRaw = wire.original.raw.replace("'info'", "'fixture-invalid-level'");
  const corrected = invalidRaw.replace("'fixture-invalid-level'", "'warn'");
  await save.editor.fill(invalidRaw);
  await checkWrite(save, 'config.set', save.save, invalidRaw, invalid);
  await feedback(save, rejectedTitle, invalid.message);
  assert.equal(await save.editor.inputValue(), invalidRaw);
  assert.equal(await save.editor.isEditable(), true);
  assert.equal(await save.save.isEnabled(), true);

  stage = 'the visible Retry keeps the rejected bytes and original base';
  const retry = save.card.getByRole('button', { name: 'Retry', exact: true });
  await checkWrite(save, 'config.set', retry, invalidRaw, invalid);
  await feedback(save, rejectedTitle, invalid.message);
  assert.equal(await save.editor.inputValue(), invalidRaw);
  assert.equal(await save.page.evaluate(() =>
    JSON.parse(sessionStorage.getItem('openclaw.control-ui-e2e.configState') ?? 'null')?.revision ?? 0), 0);

  stage = 'a corrected Save succeeds from the unchanged base';
  await save.editor.fill(corrected);
  await checkWrite(save, 'config.set', save.save, corrected);
  await save.page.waitForFunction((raw) => {
    const state = JSON.parse(sessionStorage.getItem('openclaw.control-ui-e2e.configState') ?? 'null');
    return state?.revision === 1 && state.raw === raw;
  }, corrected);
  await save.card.waitFor({ state: 'hidden' });
  assert.equal(await save.editor.inputValue(), corrected);
  assert.equal((await save.requests('config.set')).length, 3);
  assert.deepEqual(await save.requests('config.apply'), []);
  assert.deepEqual(await save.requests('config.patch'), []);
  await save.page.close();

  stage = 'Apply validation keeps the staged Raw and reasons visible';
  const apply = await openRaw();
  const invalidApply = validation('The staged level no longer passes validation');
  await checkWrite(apply, 'config.apply', apply.apply, wire.original.raw, invalidApply);
  await feedback(apply, rejectedTitle, invalidApply.message);
  assert.equal(await apply.editor.inputValue(), wire.original.raw);
  assert.equal(await apply.editor.isEditable(), true);
  assert.deepEqual(await apply.requests('config.set'), []);

  stage = 'permission rejection stays distinct from pre-write validation';
  const forbidden = { code: 'FORBIDDEN', message: 'Fixture operator may only read settings' };
  await apply.editor.fill(corrected);
  await checkWrite(apply, 'config.set', apply.save, corrected, forbidden);
  await feedback(apply, permissionTitle, forbidden.message);
  assert.equal(await apply.card.getByText(rejectedTitle, { exact: true }).count(), 0);
  assert.equal(await apply.editor.inputValue(), corrected);
  assert.equal((await apply.requests('config.apply')).length, 1);
  assert.equal((await apply.requests('config.set')).length, 1);
  assert.deepEqual(await apply.requests('config.patch'), []);

  assert.deepEqual(required.filter((asset) => !assets.has(asset)), [], 'Expected routed Settings modules');
  assert.deepEqual([...missingAssets], []);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ settingsRejectionRendererPass: true, source: manifest.source, manifestSha256,
    title: rejectedTitle, saveAndApplyReasons: true, editableRawDraft: true, retryKeptOriginalBase: true,
    correctedSaveAccepted: true, permissionDistinct: true, rejectedMutations: 4, acceptedSyntheticWrites: 1,
    verifiedUiAssetCount: assets.size, actualGatewayWrites: 0 }));
} catch (error) {
  console.error(JSON.stringify({ stage, error: error.message, verifiedUiAssetCount: assets.size,
    missingAssetCount: missingAssets.size, blocked, errors }));
  process.exitCode = 1;
} finally {
  await close();
}
