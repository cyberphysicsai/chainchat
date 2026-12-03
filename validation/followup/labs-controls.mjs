import assert from 'node:assert/strict';
import { labsControlsFixture } from './labs-controls-fixture.mjs';

const labsPath = '/settings/labs';
const newPath = '/new';
const systemsPath = '/systems';
const { openSettings, assets, deviceMenuAssets, blocked, missingAssets, errors, wire, manifest, manifestSha256,
  required, close } = await labsControlsFixture({ source: 'c8fb7d547db1af6a2669e4ff816e52f1915c64d6',
  tree: '288a28ae4aac5d093adfe2c16b6ad4350f6774e2', paths: new Set([labsPath, systemsPath, newPath]),
  scenario: 'labs-controls', assetMarker: 'usageRankedToolIndex', clipboardFixture: false });

const requests = (page, method) => page.evaluate(name => window.openclawControlUiE2eGateway.findRequests(name), method);
const awaited = (page, method, count) => page.waitForFunction(({ method, count }) =>
  window.openclawControlUiE2eGateway.findRequests(method).length >= count, { method, count });
const noExecution = frames => assert.deepEqual(frames.filter(frame =>
  /^(?:chat\.(?:send|inject|abort)|agent|tools?\.invoke|config\.(?:set|apply)|gateway\.restart\.request|plugins\.(?:install|setEnabled|reload)|desktop\.(?:control|release|resize|input)|terminal\.(?:open|input)|sessions\.(?:create|dispatch)|sessions\.catalog\.startTerminal|worktrees\.create|environments\.(?:create|start|stop))$/u.test(frame.method)), []);
let stage = 'open Labs defaults in the admitted fixture Gateway';
let diagnosticsPage;

try {
  const session = await openSettings(labsPath, 'admin');
  const labsPage = session.page;
  diagnosticsPage = labsPage;
  const toggle = name => labsPage.getByRole('switch', { name, exact: true });
  const [tool, host, worker] = [wire.mutations[0], wire.mutations[2], wire.mutations[4]];
  await awaited(labsPage, 'config.get', 1);
  for (const [item, expected] of [[tool, true], [host, false], [worker, false]]) {
    const control = toggle(item.label);
    await control.waitFor();
    assert.equal(await control.isChecked(), expected);
  }
  assert.equal(await labsPage.getByRole('switch', { name: /native plugin ui|swarm|cli agents/iu }).count(), 0);

  stage = 'verify each Labs toggle writes only its exact revision-bound owner path';
  let hash = wire.initial.hash;
  for (const [index, mutation] of wire.mutations.entries()) {
    const control = toggle(mutation.label);
    await labsPage.evaluate(() => window.openclawControlUiE2eGateway.deferNext('config.patch'));
    await control.setChecked(mutation.enabled);
    await awaited(labsPage, 'config.patch', index + 1);
    const sent = (await requests(labsPage, 'config.patch')).at(-1).params;
    assert.equal(sent.baseHash, hash);
    assert.equal(sent.note, 'labs: update ' + mutation.id);
    assert.deepEqual(JSON.parse(sent.raw), mutation.raw);
    assert.equal(mutation.next.config.tools.profile, 'minimal');
    await labsPage.evaluate(({ sent, next }) => {
      const mock = window.openclawControlUiE2eGateway;
      mock.setMethodResponse('config.get', next);
      mock.resolveDeferred('config.patch', { ok: true, hash: next.hash, config: next.config },
        { match: sent, exactParams: true });
    }, { sent, next: mutation.next });
    const idleSwitch = labsPage.locator(`input:not(:disabled)${mutation.enabled ? ':checked' : ':not(:checked)'}`);
    await control.and(idleSwitch).waitFor({ state: 'attached' });
    hash = mutation.next.hash;
  }
  assert.equal((await requests(labsPage, 'config.patch')).length, wire.mutations.length);
  assert.equal((await requests(labsPage, 'desktop.observe')).length, 0);
  noExecution(await requests(labsPage));
  await session.close();

  stage = 'open the stock Systems route with its explicit off snapshot';
  const systemSession = await openSettings(systemsPath, 'systems');
  const { page } = systemSession;
  diagnosticsPage = page;
  const document = await page.evaluateHandle(() => window.document);
  const systems = page.locator('openclaw-systems-page .systems-workspace');
  const inventory = page.locator('.systems-sidebar');
  const hostRow = inventory.getByRole('button', { name: /^Fixture Gateway\b/u });
  const workerRow = inventory.getByRole('button', { name: /^Fixture Cloud device\b/u });
  const desktopState = systems.locator('.systems-desktop .systems-state');
  const enableHost = desktopState.getByRole('button', { name: 'Enable desktop access in OpenClaw', exact: true });
  await systems.waitFor();
  await awaited(page, 'environments.list', 1);
  assert.deepEqual((await requests(page, 'environments.list'))[0].params, { includeDesktopSetup: true });
  await awaited(page, 'config.get', 1);
  await hostRow.and(inventory.locator('[aria-pressed="true"][data-status="available"]')).waitFor();
  await systems.locator('.systems-toolbar').getByRole('heading', { name: 'Fixture Gateway', exact: true }).waitFor();
  stage = 'observe the selected managed Gateway with Host Desktop disabled';
  await desktopState.getByRole('heading', { name: 'A managed desktop is configured', exact: true }).waitFor();
  await enableHost.waitFor();
  assert.equal(await enableHost.isEnabled(), true);
  assert.equal((await requests(page, 'desktop.observe')).length, 0);
  const publish = async (snapshot, inventory) => {
    const count = (await requests(page, 'environments.list')).length;
    const configReads = (await requests(page, 'config.get')).length;
    await page.evaluate(({ snapshot, inventory }) => {
      const mock = window.openclawControlUiE2eGateway;
      mock.setMethodResponse('config.get', snapshot);
      mock.setMethodResponse('environments.list', inventory);
      mock.emit('config.changed', { hash: snapshot.hash });
    }, { snapshot, inventory });
    await awaited(page, 'environments.list', count + 1);
    await awaited(page, 'config.get', configReads + 1);
    assert.equal(await page.evaluate(reference => window.document === reference, document), true);
    assert.equal(await page.evaluate(() => window.openclawControlUi.snapshot().gatewayPhase), 'connected');
  };
  const totalConnect = (await requests(page, 'connect')).length;

  stage = 'refresh Host Desktop on the already connected page';
  await publish(wire.desktopRevisions.hostOn, wire.desktopOff);
  await desktopState.getByRole('heading', { name: 'Desktop access is enabled', exact: true }).waitFor();
  assert.equal(await enableHost.count(), 0);
  assert.equal((await requests(page, 'desktop.observe')).length, 0);
  await publish(wire.desktopRevisions.hostOff, wire.desktopOff);
  await enableHost.waitFor();

  stage = 'refresh one synthetic Cloud device availability and refuse its desktop observation';
  await workerRow.click();
  await workerRow.and(inventory.locator('[aria-pressed="true"][data-status="available"]')).waitFor();
  await desktopState.getByRole('heading', { name: 'No desktop available', exact: true }).waitFor();
  const desktop = systems.locator('openclaw-desktop-panel');
  assert.equal(await desktop.count(), 0);
  await publish(wire.desktopRevisions.workerOn, wire.workerOn);
  await desktop.waitFor({ state: 'attached' });
  // The synthetic Gateway rejects this projection. No observation ticket or websocket is created.
  await awaited(page, 'desktop.observe', 1);
  const observations = await requests(page, 'desktop.observe');
  assert.deepEqual(observations[0].params, { source: { kind: 'environment', environmentId: wire.workerId }, control: false });
  await publish(wire.desktopRevisions.workerOff, wire.desktopOff);
  await desktop.waitFor({ state: 'detached' });
  await desktopState.getByRole('heading', { name: 'No desktop available', exact: true }).waitFor();
  assert.equal((await requests(page, 'config.patch')).length, 0);
  assert.equal((await requests(page, 'connect')).length, totalConnect);
  noExecution(await requests(page));
  await document.dispose();
  await systemSession.close();

  stage = 'verify the native new-session CLI picker and independently applied explicit opt-out';
  const visible = await openSettings(newPath, 'cliDefault');
  const cliPage = visible.page;
  diagnosticsPage = cliPage;
  await awaited(cliPage, 'sessions.catalog.list', 1);
  await cliPage.locator('[data-chat-model-select="true"]').click();
  await cliPage.locator('[data-chat-model-provider-toggle="target:cliAgents"]').click();
  const choice = cliPage.locator('[data-chat-model-target-group="cliAgents"]')
    .getByRole('option', { name: 'Claude Code', exact: true });
  await choice.waitFor();
  noExecution(await requests(cliPage));
  await visible.close();

  const refused = await openSettings(newPath, 'cliOff', '?catalog=claude');
  diagnosticsPage = refused.page;
  await refused.page.locator('.new-session-page__runtime').waitFor();
  const launch = refused.page.getByRole('button', { name: 'Start in terminal', exact: true });
  await launch.waitFor();
  assert.equal(await launch.getAttribute('aria-disabled'), 'true');
  noExecution(await requests(refused.page));
  await refused.close();

  assert.deepEqual(wire.nativePolicy, { default: true, disabled: true, explicitEnabled: true });
  assert.deepEqual(wire.swarm, { default: true, globalOff: true, agentOff: true, siblingAvailable: true });
  assert.deepEqual(wire.toolOwner, [true, false, true]);
  assert.ok(required.every(asset => assets.has(asset)) && deviceMenuAssets.size > 0);
  assert.deepEqual([...missingAssets], []);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ canonicalLabsControlsPass: true, source: manifest.source, manifestSha256,
    verifiedAssets: assets.size, revisionQualifiedToggleWrites: wire.mutations.length,
    toolSearchDefaultOnAndReset: true, toolSearchOwnerProjection: wire.toolOwner,
    bothDesktopDefaultsOff: true, connectedHostFlagRefresh: true,
    connectedCloudDeviceAvailabilityRefresh: true, cloudDesktopObservationRefused: true,
    nativePluginUiSwitchAbsent: true, nativePluginUiPolicyProjection: wire.nativePolicy,
    cliPickerVisibleAndExplicitlyDenied: true, swarmDefaultsAndOptOutProjection: wire.swarm,
    actualGatewayWrites: 0, actualDesktops: 0, actualWorkerCalls: 0, actualTerminalStarts: 0, outsideConnections: 0 }));
} catch (error) {
  const observed = await diagnosticsPage?.evaluate(() => {
    const systems = document.querySelector('openclaw-systems-page .systems-workspace');
    const heading = systems?.querySelector('.systems-desktop .systems-state h2')?.textContent?.trim();
    const desk = {
      'A managed desktop is configured': 'managed-off', 'Desktop access is enabled': 'enabled',
      'A desktop is available': 'ready-off', 'No desktop available': 'unavailable',
      'Desktop access unavailable': 'access-denied', 'Set up a desktop server': 'needs-server',
    };
    const selected = document.querySelector('.systems-sidebar .systems-machine[aria-pressed="true"] .systems-machine__name')
      ?.textContent?.trim();
    const wire = window.openclawControlUiE2eGateway;
    const counts = Object.fromEntries(['connect', 'config.get', 'config.patch', 'environments.list', 'desktop.observe']
      .map(method => [method, wire?.findRequests(method).length ?? 0]));
    return { systemsPresent: Boolean(systems), desktopState: desk[heading] ?? (heading ? 'other' : 'absent'),
      selected: selected === 'Fixture Gateway' ? 'gateway' : selected === 'Fixture Cloud device' ? 'worker' : 'other',
      desktopPanel: Boolean(systems?.querySelector('openclaw-desktop-panel')), counts };
  }).catch(() => null);
  console.error(JSON.stringify({ stage, reason: String(error?.message ?? '').split('\n')[0].slice(0, 180),
    observed, verifiedAssets: assets.size, missingAssetCount: missingAssets.size, blockedCount: blocked.length,
    browserErrors: errors.length }));
  throw error;
} finally {
  await close();
}
