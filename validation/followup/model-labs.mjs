import assert from 'node:assert/strict';
import { deviceSecurityFixture } from './device-security-fixture.mjs';

const modelsPath = '/settings/model-providers';
const labsPath = '/settings/labs';
const advisorPath = '/settings/plugins/advisor';
const { openSettings, assets, deviceMenuAssets, blocked, missingAssets, errors, wire,
  manifest, manifestSha256, required, close } = await deviceSecurityFixture({
  source: '823e60fcb418a5edbb139d0f3b54ae087a865ac4',
  tree: 'a2c96ada950c17413e00288c92b99230e95a2362',
  paths: new Set([modelsPath, labsPath, advisorPath]), scenario: 'model-labs',
  assetMarker: 'localSpend', clipboardFixture: false,
});

const requests = (page, method) => page.evaluate((name) =>
  window.openclawControlUiE2eGateway.findRequests(name), method);
const waitForRequest = (page, method) => page.waitForFunction((name) =>
  window.openclawControlUiE2eGateway.findRequests(name).length > 0, method);
const row = (page, title) => page.locator('.settings-row').filter({
  has: page.getByText(title, { exact: true }),
});
const writes = async (page) => (await requests(page)).filter(({ method }) =>
  /^(?:config\.(?:set|patch|apply)|gateway\.restart\.request|plugins\.(?:install|setEnabled|reload)|chat\.send|agent)$/u.test(method));
let stage = 'Models loads provider status with no local spend request';
try {
  const models = await openSettings(modelsPath, 'admin');
  const page = models.page;
  await waitForRequest(page, 'models.authStatus');
  await waitForRequest(page, 'models.list');
  const show = page.getByRole('button', { name: 'Show local spend', exact: true });
  await show.waitFor();
  assert.deepEqual(await requests(page, 'sessions.usage'), []);
  assert.deepEqual(await writes(page), []);

  stage = 'Models opens one scoped spend report and renders amounts and message counts';
  await show.click();
  await waitForRequest(page, 'sessions.usage');
  const observed = await requests(page, 'sessions.usage');
  assert.equal(observed.length, 1);
  assert.deepEqual(observed[0].params, { range: '30d', agentScope: 'all', mode: 'utc',
    groupBy: 'family', limit: 50, projection: 'overview', includeContextWeight: false });
  const reported = row(page, 'Anthropic').filter({ hasText: '5 messages with usage records' });
  await reported.getByText('$2.00', { exact: true }).waitFor();
  const unpriced = row(page, 'OpenAI').filter({ hasText: '1 without a recorded price' });
  await unpriced.getByText('Unpriced', { exact: true }).waitFor();
  assert.ok((await unpriced.innerText()).includes('1 message with a usage record'));
  assert.deepEqual(await writes(page), []);
  const closeReport = page.getByRole('button', { name: 'Hide local spend', exact: true });
  await closeReport.click();
  await reported.waitFor({ state: 'detached' });
  assert.equal((await requests(page, 'sessions.usage')).length, 1);
  await models.close();

  stage = 'Labs shows the observed off default and sends Auto on explicit opt-in';
  const labs = await openSettings(labsPath, 'admin');
  const labPage = labs.page;
  await waitForRequest(labPage, 'config.get');
  const code = row(labPage, 'Code Mode').getByRole('switch');
  await code.waitFor();
  assert.equal(await code.isChecked(), false);
  assert.deepEqual(await writes(labPage), []);
  await labPage.evaluate(() => window.openclawControlUiE2eGateway.deferNext('config.patch'));
  await code.check();
  await waitForRequest(labPage, 'config.patch');
  const changes = await writes(labPage);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].method, 'config.patch');
  const patch = changes[0].params;
  assert.deepEqual(JSON.parse(patch.raw), { tools: { codeMode: { enabled: 'auto' } } });
  assert.equal(patch.baseHash, wire.revision);
  assert.equal(patch.note, 'labs: update codeMode');
  await labPage.evaluate(({ params, config }) => {
    const mock = window.openclawControlUiE2eGateway;
    mock.setMethodResponse('config.get', config);
    mock.resolveDeferred('config.patch', { ok: true, hash: config.hash, config: config.config },
      { match: params, exactParams: true });
  }, { params: patch, config: wire.autoConfig });
  await labPage.waitForFunction(() => [...document.querySelectorAll('.settings-row')].some(element =>
    element.querySelector('.settings-row__title')?.textContent?.trim() === 'Code Mode' &&
    element.querySelector('input[role="switch"]')?.checked === true));

  stage = 'Labs opens the canonical Advisor settings without enabling the plugin';
  const advisor = row(labPage, 'Advisor');
  assert.ok((await advisor.innerText()).includes('Advisor is off by default.'));
  await advisor.getByRole('button', { name: 'Configure Advisor', exact: true }).click();
  await labPage.waitForURL((url) => url.pathname === advisorPath && url.searchParams.get('view') === 'settings');
  await waitForRequest(labPage, 'plugins.inspect');
  for (const label of wire.reviewLabels) {
    await labPage.getByText(label, { exact: true }).waitFor();
  }
  assert.equal((await writes(labPage)).length, 1);
  await labs.close();
  assert.deepEqual(required.filter((asset) => !assets.has(asset)), []);
  assert.ok(deviceMenuAssets.size > 0);
  assert.deepEqual([...missingAssets], []);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ canonicalModelLabsControlsPass: true, source: manifest.source, manifestSha256,
    verifiedAssets: assets.size, overviewReads: 1, scopedRetainedFamilies: true, usageMessageCounts: [5, 1],
    reportedCost: 2, unpricedMessages: 1, codeModeDefaultsOff: true, explicitAutoPatch: true,
    configuredAdvisorOwner: true, advisorManifestSha256: wire.advisorManifestSha256,
    actualGatewayWrites: 0, actualProviderCalls: 0 }));
} catch (error) {
  console.error(JSON.stringify({ stage, reason: String(error?.message ?? '').split('\n')[0].slice(0, 180),
    verifiedAssets: assets.size, missingAssets: [...missingAssets].slice(0, 12), blocked, errors }));
  process.exitCode = 1;
} finally {
  await close();
}
