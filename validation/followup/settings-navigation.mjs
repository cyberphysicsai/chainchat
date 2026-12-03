import assert from 'node:assert/strict';
import { deviceSecurityFixture } from './device-security-fixture.mjs';

const { openSettings, assets, blocked, missingAssets, errors, manifest, manifestSha256, required, close } =
  await deviceSecurityFixture();
let stage = 'render all canonical Settings links';
try {
  const view = await openSettings('/settings/appearance', 'admin');
  const page = view.page;
  const groups = page.locator('.settings-sidebar__group:not([aria-hidden="true"])');
  await groups.getByRole('link', { name: 'Labs', exact: true }).waitFor();
  const actual = await groups.evaluateAll(elements => elements.map(group => ({
    label: group.querySelector(':scope > .settings-sidebar__group-label')?.textContent.trim() ?? null,
    links: [...group.querySelectorAll('a.settings-sidebar__item')].map(link => ({
      label: link.querySelector('.settings-sidebar__item-label')?.textContent.trim(),
      path: new URL(link.href).pathname,
    })),
  })));
  assert.deepEqual(actual.map(({ label, links }) => [label, links.map(link => link.path)]), [
    [null, ['/custodian', '/settings/profile', '/settings/appearance', '/settings/notifications']],
    ['Connections', ['/settings/connection', '/settings/channels', '/settings/communications', '/settings/talk',
      '/settings/devices', '/settings/cloud-workers']],
    ['Agents & Tools', ['/settings/agents', '/settings/labs', '/settings/model-providers', '/settings/mcp',
      '/settings/memory', '/settings/automation', '/settings/search', '/settings/plugins', '/settings/skills']],
    ['Privacy & security', ['/settings/security', '/settings/secrets', '/settings/approvals']],
    ['System', ['/settings/infrastructure', '/settings/advanced', '/debug', '/logs', '/settings/about',
      '/settings/updates']],
  ]);
  assert.deepEqual(actual[0].links.map(link => link.label), ['Ask OpenClaw', 'Profile', 'Appearance', 'Notifications']);

  stage = 'Language is the first Appearance setting ahead of Theme';
  const language = page.locator('#settings-language');
  await language.getByText('Language', { exact: true }).waitFor();
  await language.locator('openclaw-select-picker').waitFor();
  await page.locator('#settings-appearance-theme').waitFor();
  const order = await language.evaluate(element => {
    const section = element.closest('section');
    const theme = document.getElementById('settings-appearance-theme');
    return {
      firstGroupOnPage: section?.parentElement?.firstElementChild === section,
      firstRowInGroup: element.parentElement?.firstElementChild === element,
      section: section?.id,
      aheadOfTheme: Boolean(element.compareDocumentPosition(theme) & Node.DOCUMENT_POSITION_FOLLOWING),
    };
  });
  assert.deepEqual(order, { firstGroupOnPage: true, firstRowInGroup: true,
    section: 'settings-appearance-typography', aheadOfTheme: true });

  stage = 'the grouped Labs link opens its actual owner';
  const labs = groups.getByRole('link', { name: 'Labs', exact: true });
  await labs.click();
  await page.waitForURL(url => url.pathname === '/settings/labs');
  await page.getByRole('heading', { name: 'Labs', exact: true }).waitFor();
  assert.equal(await labs.getAttribute('aria-current'), 'page');
  await language.waitFor({ state: 'detached' });
  const writes = await page.evaluate(() => window.openclawControlUiE2eGateway.findRequests().filter(({ method }) =>
    /^(?:config\.(?:set|patch|apply)|users\.prefs\.set|themes\.set|device\.pair\.setupCode|chat\.send|agent)$/u.test(method)));
  assert.deepEqual(writes, []);
  await view.close();

  assert.deepEqual(required.filter(asset => !assets.has(asset)), []);
  assert.deepEqual([...missingAssets], []);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ canonicalSettingsNavigationPass: true, source: manifest.source, manifestSha256,
    verifiedAssets: assets.size, groups: actual.length, languageFirst: true, groupedLabsNavigates: true,
    realGatewayCalls: 0, settingsWrites: 0 }));
} catch (error) {
  console.error(JSON.stringify({ stage, reason: String(error?.message ?? '').split('\n')[0].slice(0, 160),
    verifiedAssets: assets.size, missingAssets: [...missingAssets].slice(0, 12), blocked, errors }));
  process.exitCode = 1;
} finally {
  await close();
}
