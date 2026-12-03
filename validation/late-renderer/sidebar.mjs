import assert from 'node:assert/strict';
import { candidateFixture, sha } from './candidate-fixture.mjs';
import { destinations } from './sidebar-plugin.mjs';

const { origin, page, assets, blocked, missingAssets, errors, wire, manifest, manifestSha256, required, close,
  pluginDigest, pluginReads } = await candidateFixture('sidebar');
const [parent, alpha, beta] = destinations;
const sidebar = page.locator('openclaw-app-sidebar:visible');
const pages = sidebar.locator('.sidebar-pages');
const rail = sidebar.locator('.sidebar-rail__pins');
const prefix = `plugin:${wire.pluginId}/`;
const key = (item) => prefix + item.id;
const entry = (item) => `[data-sidebar-entry="${key(item)}"]`;
const nav = (item) => pages.locator(entry(item)).getByRole('link', { name: item.label, exact: true });
const pageEntry = (item) => pages.locator('.sidebar-pages__entry').filter({ has: page.locator(entry(item)) });
const pin = (item) => rail.locator(`.sidebar-rail__pin${entry(item)}`);
const pinLink = (item) => pin(item).getByRole('link', { name: item.label, exact: true });
const icon = (link) => link.locator('.nav-item__icon .session-glyph__emoji').textContent();
const nested = () => pages.locator(`.sidebar-pages__children [data-sidebar-entry^="${prefix}"]`);
const nestedKeys = () => nested().evaluateAll((rows) => rows.map((row) => row.getAttribute('data-sidebar-entry')));
let committed = [];
let stage = 'connect isolated sidebar';

async function openPages() {
  if (!(await pages.isVisible())) await sidebar.getByRole('button', { name: 'Pages', exact: true }).click();
  await pages.waitFor();
}

async function pinOrder(expected) {
  await page.waitForFunction((order) => JSON.stringify(Array.from(
    document.querySelectorAll('openclaw-app-sidebar .sidebar-rail__pin'),
    (element) => element.dataset.sidebarEntry,
  )) === JSON.stringify(order), expected);
}

async function commitPins(next, action) {
  const after = await page.evaluate(() => window.openclawControlUiE2eGateway.deferNext('users.prefs.set'));
  await action();
  await page.waitForFunction((previous) =>
    window.openclawControlUiE2eGateway.findRequests('users.prefs.set').length > previous, after);
  const write = await page.evaluate((previous) =>
    window.openclawControlUiE2eGateway.findRequests('users.prefs.set')[previous].params, after);
  assert.deepEqual(write, { entries: { 'ui.railShortcuts': next }, expectedEntries: { 'ui.railShortcuts': committed } });
  await page.evaluate((order) => {
    const gateway = window.openclawControlUiE2eGateway;
    gateway.setMethodResponse('users.prefs.get', { status: 'ok', entries: {
      'ui.railShortcuts': order, 'ui.themeMode': 'dark', 'new-session.migration.v1': true,
    } });
    gateway.resolveDeferred('users.prefs.set', { status: 'ok' });
  }, next);
  committed = next;
  await pinOrder(next);
}

async function checkNested(item) {
  await page.getByRole('heading', { name: item.label + ' loaded', exact: true }).waitFor();
  await openPages();
  await nested().filter({ has: page.getByRole('link', { name: alpha.label, exact: true }) }).waitFor();
  await pages.locator(`${entry(item)} a[aria-current="page"]`).waitFor();
  assert.deepEqual(await nestedKeys(), [key(alpha), key(beta)]);
  const active = await pages.locator(`[data-sidebar-entry^="${prefix}"] a[aria-current="page"]`)
    .evaluateAll((links) => links.map((link) => link.closest('[data-sidebar-entry]').getAttribute('data-sidebar-entry')));
  assert.deepEqual(active, [key(item)]);
  for (const destination of destinations) {
    assert.equal(await nav(destination).count(), 1);
    assert.equal(await icon(nav(destination)), destination.icon);
  }
  assert.equal(await rail.locator('.sidebar-pages__children, .nav-item--child').count(), 0);
}

try {
  const documentResponse = await page.goto(origin + wire.pathname, { timeout: 14_000 });
  assert.ok(documentResponse?.ok());
  assert.equal(sha(await documentResponse.body()), manifest.files['control-ui/index.html']);
  await page.waitForFunction(() => window.openclawControlUiE2eGateway.findRequests('users.prefs.get').length > 0);
  await openPages();
  for (const item of destinations) {
    await nav(item).waitFor();
    assert.equal(await icon(nav(item)), item.icon);
  }
  assert.deepEqual(await nestedKeys(), []);
  await pinOrder([]);

  stage = 'expand active parent and navigate its nested child';
  await commitPins([key(parent)], () => pageEntry(parent).getByRole('button', { name: 'Pin', exact: true }).click());
  await nav(parent).click();
  await checkNested(parent);
  await pages.locator(`.sidebar-pages__children ${entry(alpha)}`)
    .getByRole('link', { name: alpha.label, exact: true }).click();
  await checkNested(alpha);

  stage = 'pin children independently and open one outside the parent route';
  await commitPins([key(parent), key(alpha)], () => pageEntry(alpha).getByRole('button', { name: 'Pin', exact: true }).click());
  await commitPins([key(parent), key(alpha), key(beta)], () => pageEntry(beta).getByRole('button', { name: 'Pin', exact: true }).click());
  await pages.getByRole('link', { name: 'Sessions', exact: true }).click();
  await page.waitForURL((url) => url.pathname === '/sessions');
  await openPages();
  await nested().first().waitFor({ state: 'detached' });
  assert.deepEqual(await nestedKeys(), []);
  for (const child of [alpha, beta]) {
    assert.equal(await nav(child).count(), 1);
    await pinLink(child).waitFor();
    assert.equal(await icon(pinLink(child)), child.icon);
  }
  await pinLink(alpha).click();
  await page.getByRole('heading', { name: alpha.label + ' loaded', exact: true }).waitFor();

  stage = 'reorder independent pins by pointer drag';
  const target = await pinLink(alpha).boundingBox();
  assert.ok(target && target.height > 4);
  await commitPins([key(parent), key(beta), key(alpha)], () => pinLink(beta).dragTo(pinLink(alpha), {
    targetPosition: { x: target.width / 2, y: 2 },
  }));

  stage = 'unpin a child and retain its nested Pages link';
  await openPages();
  await commitPins([key(parent), key(beta)], () => pageEntry(alpha).getByRole('button', { name: 'Unpin', exact: true }).click());
  assert.equal(await pin(alpha).count(), 0);
  await checkNested(alpha);
  const requests = await page.evaluate(() => window.openclawControlUiE2eGateway.findRequests());
  assert.equal(requests.filter(({ method }) => method === 'users.prefs.set').length, 5);
  assert.ok(requests.some(({ method }) => method === 'plugins.controlUi.list'));
  assert.equal(requests.some(({ method }) => /^(chat\.(send|abort)|config\.(apply|patch|set)|plugins\.(install|update|uninstall))/u.test(method)), false);
  assert.ok(required.every((asset) => assets.has(asset)));
  assert.ok(pluginReads() > 0);
  assert.deepEqual([...missingAssets], []);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ sidebarRendererPass: true, source: manifest.source, manifestSha256,
    verifiedUiAssetCount: assets.size, pluginDigest, pluginReads: pluginReads(), nestedOnParentAndChild: true,
    duplicatePagesRows: 0, exactPluginIcons: true, standaloneChildPin: true, pointerDragReorder: true,
    unpinRetainsNestedPage: true, revisionBoundPreferenceWrites: 5, realGatewayOrProviderCalls: 0 }));
} catch (error) {
  console.error(JSON.stringify({ stage, error: error.message, verifiedUiAssetCount: assets.size,
    pluginReads: pluginReads(), missingAssetCount: missingAssets.size, blocked, errors }));
  process.exitCode = 1;
} finally {
  await close();
}
