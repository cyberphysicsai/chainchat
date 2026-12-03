import assert from 'node:assert/strict';
import { settingsRedactionFixture } from './settings-redaction-fixture.mjs';

const { openSettings, assets, blocked, missingAssets, errors, wire, manifest, manifestSha256, required, close } =
  await settingsRedactionFixture();
const configStateKey = 'openclaw.control-ui-e2e.configState';
let stage = 'open the Hook Settings Form';

const requests = (page, method) => page.evaluate((name) =>
  window.openclawControlUiE2eGateway.findRequests(name), method);
const storedConfig = (page) => page.evaluate((key) =>
  JSON.parse(sessionStorage.getItem(key) ?? 'null'), configStateKey);
const failure = (page) => page.locator('.settings-save-indicator--failure:visible');

async function beginPendingSave(page) {
  const before = await page.evaluate(() => window.openclawControlUiE2eGateway.deferNext('config.set'));
  assert.equal(before, 0);
}

async function readSave(page, expectedParams) {
  await page.waitForFunction(() => window.openclawControlUiE2eGateway.findRequests('config.set').length > 0);
  const writes = await requests(page, 'config.set');
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].params, expectedParams);
  for (const method of ['config.patch', 'config.apply', 'config.openFile', 'chat.send', 'agent']) {
    assert.deepEqual(await requests(page, method), []);
  }
  // The fixture's exact-response selector compares serialized property order.
  return writes[0].params;
}

try {
  const formCase = await openSettings('form');
  const formPage = formCase.page;
  const hooks = formPage.locator('#config-section-panel #config-section-hooks');
  await hooks.waitFor();
  const idSelector = 'input[aria-label="Hook mapping ID"]';
  const inputs = hooks.locator(idSelector + ':visible');
  if (await inputs.count() < 2) {
    const advanced = hooks.locator('details.config-advanced-disclosure:not([open]) > summary:visible');
    if (await advanced.count()) await advanced.first().click();
    for (let index = 0; index < 6 && (await inputs.count()) < 2; index++) {
      const disclosure = hooks.locator('details.cfg-object:not([open]) > summary:visible').first();
      if (!(await disclosure.count())) break;
      await disclosure.click();
    }
  }
  await formPage.waitForFunction(({ selector, expected }) => {
    const fields = [...document.querySelectorAll(selector)].filter(input => input.getClientRects().length > 0);
    return fields.length === expected.length && fields.every((input, index) => input.value === expected[index]);
  }, { selector: '#config-section-hooks ' + idSelector, expected: [wire.originalId, wire.retainedId] });
  assert.ok(await inputs.first().isEditable());
  assert.ok((await requests(formPage, 'config.schema')).length > 0);

  stage = 'rename one row and assert the precise Form autosave and base revision';
  await beginPendingSave(formPage);
  await inputs.first().fill(wire.renamedId);
  await inputs.first().blur();
  const actualFormParams = await readSave(formPage, wire.formParams);
  const formRows = JSON.parse(wire.formParams.raw).hooks.mappings;
  assert.deepEqual(formRows.map(row => [row.id, Object.hasOwn(row, 'sessionKey'), row.sessionKey]), [
    [wire.renamedId, false, undefined], [wire.retainedId, true, wire.marker],
  ]);
  assert.equal((await storedConfig(formPage))?.revision ?? 0, 0);
  console.log(JSON.stringify({ stage, orphanRemoved: true, matchingMarkerRetained: true, exactCas: true }));

  stage = 'acknowledge the exact Form write through the mock Gateway CAS';
  await formPage.evaluate((params) => window.openclawControlUiE2eGateway.resolveDeferred('config.set', null,
    { match: params, exactParams: true }), actualFormParams);
  await formPage.waitForFunction(({ key, raw, baseHash }) => {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    return saved?.revision === 1 && saved.raw === raw && saved.hash !== baseHash;
  }, { key: configStateKey, ...wire.formParams });
  await formPage.locator('.settings-save-indicator--saved').getByText('Saved', { exact: true }).waitFor();
  assert.equal(await failure(formPage).count(), 0);
  assert.deepEqual(await inputs.evaluateAll(elements => elements.map(input => input.value)),
    [wire.renamedId, wire.retainedId]);
  assert.doesNotMatch(await formPage.content(), /fixture-target-(?:one|two)/u);
  assert.equal((await requests(formPage, 'config.set')).length, 1);
  await formCase.close();

  stage = 'open Advanced Settings with its Logging schema';
  const rawCase = await openSettings('raw');
  const rawPage = rawCase.page;
  await rawPage.waitForFunction(() => window.openclawControlUiE2eGateway.findRequests('config.schema').length > 0);
  stage = 'switch Advanced Settings to the Raw editor';
  await rawPage.getByRole('button', { name: 'Raw', exact: true }).click();
  const rawField = rawPage.locator('.config-raw-field');
  await rawField.waitFor();
  stage = 'unlock editing only for the synthetic redacted Raw text';
  await rawField.locator('button.config-raw-toggle').click();
  const editor = rawPage.locator('.config-raw-field textarea');
  await editor.waitFor();
  assert.equal(await editor.inputValue(), wire.original.raw);
  assert.deepEqual(await requests(rawPage, 'config.set'), []);
  stage = 'submit the handwritten Raw orphan';
  await editor.fill(wire.rawParams.raw);
  await beginPendingSave(rawPage);
  await rawPage.locator('.config-raw-actions').getByRole('button', { name: 'Save', exact: true }).click();
  const actualRawParams = await readSave(rawPage, wire.rawParams);
  assert.equal(JSON.parse(wire.rawParams.raw.split('\n').slice(1).join('\n')).hooks.mappings[0].sessionKey,
    wire.marker);

  stage = 'show the source restore refusal and keep the exact editable Raw draft';
  await rawPage.evaluate(({ error, params }) => window.openclawControlUiE2eGateway.rejectDeferred('config.set', error,
    { match: params, exactParams: true }), { error: wire.refusal, params: actualRawParams });
  const rejection = failure(rawPage);
  // The stock redaction refusal is a bare INVALID_REQUEST without schema issues.
  await rejection.getByText('Couldn’t save settings. Try again.', { exact: true }).waitFor();
  const reason = await rejection.locator('.settings-save-indicator__reason').innerText();
  assert.equal(reason.replace(/^GatewayRequestError: /u, ''), wire.refusal.message);
  assert.equal(await editor.inputValue(), wire.rawParams.raw);
  assert.equal(await editor.isEditable(), true);
  assert.equal((await storedConfig(rawPage))?.revision ?? 0, 0);
  assert.equal((await requests(rawPage, 'config.set')).length, 1);
  assert.doesNotMatch(await rawPage.content(), /fixture-target-(?:one|two)/u);
  await rawCase.close();

  assert.deepEqual(required.filter(asset => !assets.has(asset)), []);
  assert.deepEqual([...missingAssets], []);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ settingsRedactionRendererPass: true, source: manifest.source, manifestSha256,
    verifiedUiAssetCount: assets.size, sourceSchemaAndRestoreOwner: true, formOrphanRemoved: true,
    matchingMarkerAndValuePreserved: true, exactOutgoingFormAndRawCas: true, syntheticFormWrites: 1,
    rawOrphanRefusedAndDraftEditable: true, rawWritesAccepted: 0, actualGatewayWrites: 0 }));
} catch (error) {
  console.error(JSON.stringify({ stage, error: String(error?.message ?? '').split('\n')[0].slice(0, 180),
    verifiedUiAssetCount: assets.size, missingAssetCount: missingAssets.size, blocked, errors }));
  process.exitCode = 1;
} finally {
  await close();
}
