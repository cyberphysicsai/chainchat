import assert from 'node:assert/strict';
import { deviceSecurityFixture } from './device-security-fixture.mjs';

const { openSettings, assets, deviceMenuAssets, blocked, missingAssets, errors,
  wire, manifest, manifestSha256, required, close } = await deviceSecurityFixture();
const deviceRoute = '/settings/devices';
const securityRoute = '/settings/security';
let stage = 'curated Security navigation';
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const dialog = page => page.locator('openclaw-modal-dialog').last();
const setupOverlay = page => page.locator('.device-pair-setup');
const pairMobile = page => button(page.locator('.security-page'), 'Pair mobile device');
const selector = id => `details.device-entry[data-device-id="${id}"]`;
const byId = (page, id) => page.locator(selector(id));
const securityNav = page => page.locator('.security-page').getByRole('button', { name: /^Device authentication/u });
const writeMethod = /^(?:(?:device|node)\.pair\.(?:setupCode|setupStatus|approve|reject|remove|rename)|device\.token\.(?:rotate|revoke)|node\.invoke|config\.(?:set|patch|apply)|exec\.approvals\.set|chat\.send|agent)$/u;

const requests = (page, method) => page.evaluate(name => window.openclawControlUiE2eGateway.findRequests(name)
  .map(({ method, params }) => ({ method, params })), method);
const writes = async page => (await requests(page)).filter(frame => writeMethod.test(frame.method));
const waitWrite = (page, expected) => page.waitForFunction(({ method, params }) =>
  window.openclawControlUiE2eGateway.findRequests(method, params, { exactParams: true }).length === 1, expected);
const defer = (page, { method, params }) => page.evaluate(({ name, match }) =>
  window.openclawControlUiE2eGateway.deferNext(name, match, { exactParams: true }), { name: method, match: params });
const clipboard = page => page.evaluate(() => window.deviceSecurityClipboard());

async function settle(page, { method, params }, payload, roster) {
  await page.evaluate(({ method, params, payload, roster }) => {
    const gateway = window.openclawControlUiE2eGateway;
    if (roster) {
      gateway.setMethodResponse('device.pair.list', { pending: [], paired: roster.paired });
      gateway.setMethodResponse('node.list', { nodes: roster.nodes });
    }
    gateway.resolveDeferred(method, payload, { match: params, exactParams: true });
  }, { method, params, payload, roster });
}

async function openMenu(row) {
  if (!(await row.evaluate(element => element.open))) await row.locator(':scope > summary').click();
  const actions = row.locator(':scope > .device-entry__body > .device-entry__actions');
  const trigger = button(actions, 'Actions');
  await trigger.click();
  const menu = actions.getByRole('menu', { name: 'Actions', exact: true });
  await menu.waitFor();
  assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(await trigger.getAttribute('data-device-action'), 'pairedActions');
  return menu;
}

const item = (menu, name) => menu.getByRole('menuitem', { name, exact: true });
async function choose(row, name) {
  const menu = await openMenu(row);
  await item(menu, name).click();
  await menu.waitFor({ state: 'hidden' });
}

async function navigateDevices(page, visibleName) {
  await securityNav(page).click();
  await page.waitForURL(url => url.pathname === deviceRoute);
  await page.getByText(visibleName, { exact: true }).waitFor();
}

async function checkDeniedMobile(page) {
  const pairing = pairMobile(page);
  await pairing.waitFor();
  assert.ok(await pairing.isDisabled());
  await pairing.evaluate(element => element.click());
  assert.equal(await setupOverlay(page).count(), 0);
  assert.deepEqual(await writes(page), []);
}

try {
  const owner = await openSettings(securityRoute, 'admin');
  const page = owner.page;
  const security = page.locator('.security-page');
  await securityNav(page).waitFor();
  await pairMobile(page).and(page.locator('button:not([disabled])')).waitFor();
  const forwarding = security.getByText('Approval forwarding', { exact: true });
  const policies = security.getByText('Policies', { exact: true });
  await forwarding.waitFor();
  await policies.waitFor();
  assert.ok((await securityNav(page).boundingBox()).y < (await forwarding.boundingBox()).y);
  assert.ok((await pairMobile(page).boundingBox()).y < (await forwarding.boundingBox()).y);
  assert.deepEqual(await writes(page), []);

  await navigateDevices(page, wire.workstation.displayName);
  await page.waitForFunction(() => ['device.pair.list', 'node.list', 'system-presence'].every(method =>
    window.openclawControlUiE2eGateway.findRequests(method).length > 0));
  const workstation = byId(page, wire.workstation.deviceId);
  const companion = byId(page, wire.companion.nodeId);
  const managed = byId(page, wire.managed.deviceId);
  const summary = row => row.locator(':scope > summary');

  stage = 'copy from paired Actions and the original Details button';
  await summary(workstation).click();
  await choose(workstation, 'Copy device ID');
  await page.waitForFunction(() => window.deviceSecurityClipboard().copies.length === 1);
  await button(workstation, 'Copy device ID').click();
  await page.waitForFunction(() => window.deviceSecurityClipboard().copies.length === 2);
  assert.deepEqual(await clipboard(page), { copies: [wire.workstation.deviceId, wire.workstation.deviceId], fallback: 0 });
  assert.deepEqual(await writes(page), []);

  stage = 'renaming the paired browser trims the alias and retains its ID';
  await choose(workstation, 'Edit alias');
  const renameDialog = dialog(page);
  await renameDialog.getByRole('heading', { name: `Rename ${wire.workstation.displayName}`, exact: true }).waitFor();
  const aliasField = renameDialog.locator('input[name="value"]');
  const saveAlias = button(renameDialog, 'Save');
  assert.equal(await aliasField.inputValue(), '');
  await aliasField.fill('   ');
  assert.ok(await saveAlias.isDisabled());
  const renamed = { method: 'device.pair.rename', params: { deviceId: wire.workstation.deviceId, label: wire.alias } };
  await defer(page, renamed);
  await aliasField.fill(`  ${wire.alias}  `);
  await saveAlias.click();
  await waitWrite(page, renamed);
  assert.deepEqual(await writes(page), [renamed]);
  let paired = wire.paired.map(record => record.deviceId === wire.workstation.deviceId
    ? { ...record, operatorLabel: wire.alias } : record);
  let nodes = wire.nodes;
  await settle(page, renamed, { deviceId: wire.workstation.deviceId }, { paired, nodes });
  await renameDialog.waitFor({ state: 'hidden' });
  await summary(workstation).getByText(wire.alias, { exact: true }).waitFor();
  await choose(workstation, 'Copy device ID');
  await page.waitForFunction(() => window.deviceSecurityClipboard().copies.length === 3);
  assert.deepEqual(await clipboard(page), { copies: Array(3).fill(wire.workstation.deviceId), fallback: 0 });

  stage = 'managed browser retains OpenClaw ID ownership';
  await summary(managed).click();
  const managedMenu = await openMenu(managed);
  assert.ok(await item(managedMenu, 'Copy device ID').isEnabled());
  assert.ok(await item(managedMenu, 'Edit alias').isEnabled());
  assert.equal(await item(managedMenu, 'Remove…').count(), 0);
  await page.keyboard.press('Escape');
  await managedMenu.waitFor({ state: 'hidden' });
  assert.deepEqual(await writes(page), [renamed]);

  stage = 'paired browser and node-only removals dispatch separate exact RPCs only after confirmation';
  const expected = [renamed];
  for (const removal of [
    { row: workstation, name: wire.alias, method: 'device.pair.remove', params: { deviceId: wire.workstation.deviceId } },
    { row: companion, name: wire.companion.displayName, method: 'node.pair.remove', params: { nodeId: wire.companion.nodeId } },
  ]) {
    if (!(await removal.row.evaluate(element => element.open))) await summary(removal.row).click();
    await choose(removal.row, 'Remove…');
    const removeDialog = dialog(page);
    await removeDialog.getByRole('heading', { name: `Remove ${removal.name}?`, exact: true }).waitFor();
    assert.deepEqual(await writes(page), expected);
    await button(removeDialog, 'Cancel').click();
    await removeDialog.waitFor({ state: 'hidden' });
    assert.deepEqual(await writes(page), expected);
    await choose(removal.row, 'Remove…');
    const request = { method: removal.method, params: removal.params };
    await defer(page, request);
    await button(removeDialog, 'Remove').click();
    await waitWrite(page, request);
    expected.push(request);
    assert.deepEqual(await writes(page), expected);
    paired = paired.filter(record => record.deviceId !== removal.params.deviceId);
    nodes = nodes.filter(record => record.nodeId !== removal.params.nodeId);
    await settle(page, request, { ok: true }, { paired, nodes });
    await removal.row.waitFor({ state: 'detached' });
    assert.ok(await managed.isVisible());
  }
  assert.deepEqual(await writes(page), expected);
  await owner.close();

  stage = 'Security mobile overlay opens without a code and requests a limited setup only after selection';
  const mobile = await openSettings(securityRoute, 'admin');
  const mobilePage = mobile.page;
  stage = 'all curated Security rows render above policy and forwarding groups';
  const securityPanel = mobilePage.locator('.security-page');
  await securityPanel.getByRole('button', { name: /^Gateway authentication/u })
    .getByText('Token', { exact: true }).waitFor();
  await securityPanel.getByRole('button', { name: /^Gateway command defaults/u })
    .getByText('Deny', { exact: true }).waitFor();
  const browserTools = securityPanel.locator('.settings-row').filter({
    has: mobilePage.getByText('Browser tools', { exact: true }),
  }).locator('input');
  assert.equal(await browserTools.isChecked(), false);
  assert.equal(await securityPanel.locator('select[aria-label="Available tools"]').inputValue(), 'coding');
  await securityPanel.getByText('Approval forwarding', { exact: true }).waitFor();
  await securityPanel.getByText('Policies', { exact: true }).waitFor();
  assert.equal(await securityPanel.evaluate((panel) => {
    const headings = [...panel.querySelectorAll('h2, h3, legend, .settings-section__title')];
    const later = headings.filter((element) => ['Approval forwarding', 'Policies'].includes(element.textContent.trim()));
    const row = panel.querySelector('button[aria-label="Pair mobile device"]') ??
      [...panel.querySelectorAll('button')].find(element => element.textContent.trim() === 'Pair mobile device');
    return Boolean(row) && later.length >= 2 && later.every(element =>
      Boolean(row.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING));
  }), true);

  stage = 'Security mobile overlay opens without a code and requests a limited setup only after selection';
  const pair = pairMobile(mobilePage);
  const overlay = setupOverlay(mobilePage);
  await pair.click();
  await overlay.getByRole('heading', { name: 'Connect a device', exact: true }).waitFor();
  assert.deepEqual(await writes(mobilePage), []);
  await button(overlay, 'Dismiss').click();
  await overlay.waitFor({ state: 'hidden' });
  await pair.click();
  const limited = overlay.getByRole('radio', { name: /Limited access/u });
  await limited.check();
  const setup = { method: 'device.pair.setupCode', params: { bootstrapProfile: 'limited' } };
  await defer(mobilePage, setup);
  await button(overlay, 'Create setup code').click();
  await waitWrite(mobilePage, setup);
  assert.deepEqual(await writes(mobilePage), [setup]);
  await settle(mobilePage, setup, wire.setup);
  await overlay.getByText('QR unavailable. Copy the setup code instead.', { exact: true }).waitFor();
  await overlay.getByText('Show setup code', { exact: true }).click();
  assert.equal(await overlay.locator('.device-pair-setup__code code').textContent(), wire.setup.setupCode);
  await button(overlay, 'Dismiss').click();
  await overlay.waitFor({ state: 'hidden' });
  assert.deepEqual(await writes(mobilePage), [setup]);
  assert.equal(new URL(mobilePage.url()).pathname, securityRoute);
  await mobile.close();

  stage = 'Security keeps browsing available and denies mobile pairing without authority';
  const reader = await openSettings(securityRoute, 'reader');
  await checkDeniedMobile(reader.page);
  await navigateDevices(reader.page, wire.companion.displayName);
  const readerNode = byId(reader.page, wire.companion.nodeId);
  await summary(readerNode).click();
  const readerMenu = await openMenu(readerNode);
  const remove = item(readerMenu, 'Remove…');
  assert.ok(await remove.isDisabled());
  await remove.evaluate(element => element.click());
  assert.equal(await dialog(reader.page).count(), 0);
  await item(readerMenu, 'Copy device ID').click();
  await reader.page.waitForFunction(() => window.deviceSecurityClipboard().copies.length === 1);
  assert.deepEqual(await clipboard(reader.page), { copies: [wire.companion.nodeId], fallback: 0 });
  assert.deepEqual(await requests(reader.page, 'device.pair.list'), []);
  assert.deepEqual(await writes(reader.page), []);
  await reader.close();

  const noMethod = await openSettings(securityRoute, 'noMethod');
  await noMethod.page.waitForFunction(() =>
    window.openclawControlUiE2eGateway.findRequests('exec.approvals.get').length > 0);
  await checkDeniedMobile(noMethod.page);
  await noMethod.close();

  assert.deepEqual(required.filter(asset => !assets.has(asset)), []);
  assert.ok(deviceMenuAssets.size > 0);
  assert.deepEqual([...missingAssets], []);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ canonicalDeviceSecurityPass: true, source: manifest.source, manifestSha256,
    verifiedAssets: assets.size, pairedMenuCopyAndAlias: true, exactBrowserAndNodeRemoval: true,
    removalsCancelledWithoutDispatch: 2, managedRemovalProtected: true, deviceAuthNavigates: true,
    curatedSecurityRowsAndOrder: true,
    securityMobileOverlay: true, exactInertSetupRequests: 1, deniedMobileByRoleAndMethod: true,
    readOnlyCopyWithoutWrites: true, actualPairings: 0, actualGatewayWrites: 0 }));
} catch (error) {
  console.error(JSON.stringify({ stage, reason: String(error?.message ?? '').split('\n')[0].slice(0, 160),
    verifiedAssets: assets.size, missingAssets: [...missingAssets].slice(0, 12), blocked, errors }));
  process.exitCode = 1;
} finally {
  await close();
}
