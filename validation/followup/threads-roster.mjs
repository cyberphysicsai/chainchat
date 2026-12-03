import assert from 'node:assert/strict';
import { threadsRosterFixture } from './threads-roster-fixture.mjs';

const { openThreads, assets, blocked, missingAssets, errors, wire, manifest, manifestSha256, required, close } =
  await threadsRosterFixture();
let stage = 'load the configured Threads roster';
let page;

try {
  page = await openThreads();
  const table = page.locator('.sessions-table');
  const rows = table.locator('tr.session-data-row');
  const header = table.locator('thead');
  const overview = page.locator('dl.sessions-overview-stats[aria-label="Loaded roster"]');
  const sessionRow = (entry) => rows.filter({ hasText: entry.displayName });
  const direct = sessionRow(wire.live);
  const group = sessionRow(wire.group);
  const cron = sessionRow(wire.cron);
  const keyOf = (row) => row.locator('td.data-table-checkbox-col [aria-label]').getAttribute('aria-label');
  const meter = (row) => row.locator('.session-context-meter');
  const fill = (row) => meter(row).locator('.session-context-meter__fill').evaluate((element) => element.style.width);
  const readText = async (locator) => (await locator.innerText()).trim();
  const checkOverview = async (runs) => {
    await overview.waitFor();
    await overview.locator('div').filter({ has: page.getByText('Live runs', { exact: true }) })
      .getByText(String(runs), { exact: true }).waitFor();
    const stats = await overview.locator('div').evaluateAll((tiles) => tiles.map((tile) =>
      [tile.querySelector('dt')?.textContent.trim(), tile.querySelector('dd')?.textContent.trim()]));
    assert.deepEqual(stats, [['Loaded sessions', '3'], ['Live runs', String(runs)], ['Unread sessions', '1'], ['Reported tokens', '800']]);
  };
  const checkGlyph = async (row, kind, name, live) => {
    const glyph = row.getByRole('img', { name: `Session kind: ${name}`, exact: true });
    await glyph.waitFor();
    assert.equal(await glyph.getAttribute('data-session-kind'), kind);
    assert.equal(await glyph.locator('.session-kind-glyph__live').count(), Number(live));
    assert.equal(await glyph.locator('.session-css-icon').evaluate((icon) => getComputedStyle(icon).maskImage !== 'none'), true);
  };
  const checkMeter = async (row, label, width) => {
    assert.equal(await meter(row).getAttribute('aria-label'), label);
    assert.equal(await fill(row), width);
  };

  await direct.waitFor();
  await group.waitFor();
  await cron.waitFor();
  assert.equal(await rows.count(), 3);
  await checkOverview(2);
  assert.ok((await keyOf(direct)).endsWith(wire.live.key));

  stage = 'verify desktop status, kind and context meter';
  await checkGlyph(direct, 'direct', 'Direct', true);
  await checkGlyph(group, 'group', 'Group', false);
  await checkGlyph(cron, 'cron', 'Automation', true);
  for (const [row, label] of [[direct, 'Live'], [group, 'Done'], [cron, 'Queued']]) {
    assert.equal(await readText(row.locator('.session-status-cell')), label);
  }
  for (const label of ['Status', 'Tokens', 'Updated']) {
    await header.getByRole('columnheader', { name: label, exact: true }).waitFor();
  }
  assert.equal(await readText(direct.locator('.session-token-cell')), '300 / 600');
  await checkMeter(direct, 'Context usage: 300 of 600 tokens (50%)', '50%');
  assert.equal(await readText(group.locator('.session-token-cell')), '~500 / 400');
  await checkMeter(group, 'Context usage: ~500 of 400 tokens (100%)', '100%');
  assert.equal(await meter(group).evaluate((element) => element.classList.contains('session-context-meter--stale')), true);
  assert.equal(await readText(cron.locator('.session-token-cell')), '0');
  assert.equal(await meter(cron).count(), 0);
  const desktopColumns = await header.locator('th').count();

  stage = 'settle the running conversation on its existing row';
  await direct.evaluate((element) => { window.threadsRosterOriginalRow = element; });
  await page.evaluate(({ settled, group: groupRow, cron: cronRow, epoch }) => {
    const gateway = window.openclawControlUiE2eGateway;
    gateway.setSessionsListResponse({ sessions: [settled, groupRow, cronRow] });
    gateway.emit('sessions.changed', { ...settled, sessionKey: settled.key, reason: 'agent.run.ended',
      phase: 'end', ts: epoch, session: settled });
  }, { settled: wire.settled, group: wire.group, cron: wire.cron, epoch: wire.epoch });
  await direct.locator('.session-status-cell').getByText('Done', { exact: true }).waitFor();
  assert.equal(await direct.evaluate((element) => element === window.threadsRosterOriginalRow), true);
  assert.ok((await keyOf(direct)).endsWith(wire.live.key));
  await checkGlyph(direct, 'direct', 'Direct', false);
  await checkGlyph(cron, 'cron', 'Automation', true);
  await checkOverview(1);

  stage = 'open the settled row drawer for runtime and duration';
  const detailsToggle = direct.locator('.session-details-toggle');
  await detailsToggle.click();
  const detailsId = await detailsToggle.getAttribute('aria-controls');
  assert.ok(detailsId);
  const details = table.locator('tr.session-details-row[id=' + JSON.stringify(detailsId) + ']');
  await details.locator('[aria-label="Runtime: openclaw"]').waitFor();
  await details.locator('[aria-label="Run duration: 42s"]').waitFor();
  await detailsToggle.click();
  await details.waitFor({ state: 'detached' });

  stage = 'verify compact mobile columns and preserve row facts';
  await page.setViewportSize({ width: 390, height: 844 });
  const facts = direct.locator('.session-list-cell__facts');
  await facts.waitFor();
  await header.waitFor({ state: 'hidden' });
  const mobileColumns = await header.locator('th').count();
  assert.equal(mobileColumns, desktopColumns - 3);
  for (const row of [direct, group, cron]) assert.equal(await row.locator(':scope > td').count(), mobileColumns);
  assert.equal(await direct.locator('.session-status-cell, .session-token-cell').count(), 0);
  assert.equal(await readText(facts.locator('.settings-status')), 'Done');
  assert.equal(await readText(facts.locator('.session-token-usage')), 'Tokens 300 / 600');
  await checkGlyph(direct, 'direct', 'Direct', false);
  await checkGlyph(group, 'group', 'Group', false);
  await checkGlyph(cron, 'cron', 'Automation', true);
  await checkMeter(direct, 'Context usage: 300 of 600 tokens (50%)', '50%');
  await checkOverview(1);

  const requests = await page.evaluate(() => window.openclawControlUiE2eGateway.findRequests());
  assert.ok(requests.some(({ method }) => method === 'sessions.list'));
  assert.equal(requests.some(({ method }) => /^(?:agent$|chat\.(?:send|abort)|sessions\.(?:patch|reset|delete|compact|create|cancel|archive)|cron\.(?:add|update|remove|run)|config\.(?:set|patch|apply))/u.test(method)), false);
  assert.deepEqual(required.filter((asset) => !assets.has(asset)), [], 'Expected routed Threads modules');
  assert.deepEqual([...missingAssets], []);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ threadsRosterRendererPass: true, source: manifest.source, manifestSha256,
    verifiedUiAssetCount: assets.size, loadedRows: 3, overviewLiveRuns: [2, 1], glyphKinds: ['direct', 'group', 'cron'],
    sameDomRowAfterSettlement: true, contextUsagePercent: [50, 100], noUnboundedMeter: true,
    desktopColumns, mobileColumns, drawerRuntimeAndDuration: true, actualGatewayWrites: 0 }));
} catch (error) {
  console.error(JSON.stringify({ stage, error: error.message, verifiedUiAssetCount: assets.size,
    missingAssetCount: missingAssets.size, blocked, errors }));
  process.exitCode = 1;
} finally {
  await close();
}
