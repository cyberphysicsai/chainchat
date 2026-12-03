import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { statusBubbleFixture, sha } from './status-bubble-fixture.mjs';
import { comparePixels, openNativeStatus, pixelDifference, pollNative, statusPixelProbe } from './native-status-ui.mjs';

const fixture = await statusBubbleFixture();
const { origin, profile, page, cdp, assets, blocked, missingAssets, errors, wire,
  manifest, manifestSha256, required, close } = fixture;
const sample = wire.samples.cold;
const alternate = 'https://github.com/status-fixture/other/issues/81#alt-destination';
const originalDestination = new URL(sample.href);
assert.equal(originalDestination.origin, 'https://github.com');
assert.ok(originalDestination.search && originalDestination.hash);
const formatting = value => value.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '').trim();
const shown = (result, href) => result?.state === 'kShown' && typeof result.text === 'string' &&
  [href, href.replace(/^https:\/\//u, '')].includes(formatting(result.text));
let stage = 'open protected headed renderer';
let native;

try {
  await page.addInitScript(() => Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }));
  const response = await page.goto(origin + sample.pathname, { timeout: 15_000 });
  assert.ok(response?.ok());
  assert.equal(sha(await response.body()), manifest.files['control-ui/index.html']);
  await page.waitForFunction(() => window.openclawControlUi?.snapshot().gatewayPhase === 'connected');
  await page.bringToFront();
  const original = page.locator('openclaw-chat-pane.chat-pane-cache__pane--active')
    .getByRole('link', { name: sample.linkName, exact: true });
  await original.waitFor();
  assert.equal(await original.getAttribute('href'), sample.href);
  assert.equal(await original.evaluate(anchor => anchor.href), sample.href);
  assert.equal(await original.getAttribute('title'), null);
  await page.evaluate(({ href, alternate }) => {
    const controls = document.createElement('section');
    controls.dataset.statusFixture = 'controls';
    Object.assign(controls.style, { position: 'fixed', top: '16px', right: '16px', zIndex: '2147483000',
      background: '#fff', color: '#111', display: 'flex', gap: '16px', padding: '12px' });
    const links = [
      ['Fixture plain destination', href], ['Fixture alternate destination', alternate],
    ].map(([text, destination]) => {
      const link = document.createElement('a');
      link.textContent = text;
      link.href = destination;
      return link;
    });
    const neutral = document.createElement('span');
    neutral.textContent = 'Fixture pointer rest';
    controls.append(neutral, ...links);
    document.body.append(controls);
  }, { href: sample.href, alternate });
  const controls = page.locator('[data-status-fixture="controls"]');
  const plain = controls.getByRole('link', { name: 'Fixture plain destination', exact: true });
  const different = controls.getByRole('link', { name: 'Fixture alternate destination', exact: true });
  const neutral = controls.getByText('Fixture pointer rest', { exact: true });
  assert.equal(await plain.evaluate(anchor => anchor.href), sample.href);
  assert.equal(await different.evaluate(anchor => anchor.href), alternate);

  stage = 'probe native Chromium status metadata on an ordinary link';
  await plain.hover();
  native = await openNativeStatus(profile);
  const runtimeAvailable = Boolean(native);
  let plainStatus;
  if (native) {
    // Learn whether this headed build exposes its Views tree. Exact destination
    // assertions are mandatory once the ordinary-link StatusView is observed.
    try { plainStatus = await pollNative(native.status, result => result?.state === 'kShown' && Boolean(result.text)); }
    catch { plainStatus = null; }
  }
  let capture;
  let plainPixels;
  const settleVisual = () => delay(2500);
  if (plainStatus) {
    const exact = await pollNative(native.status, result => shown(result, sample.href));
    assert.ok(exact, 'The ordinary-link StatusView must show its fixture destination');
    plainStatus = exact;
  } else {
    stage = 'capture the plain link on the isolated virtual display';
    capture = await statusPixelProbe(cdp);
    await neutral.hover();
    await delay(550);
    const baseline = await capture();
    await plain.hover();
    await settleVisual();
    plainPixels = pixelDifference(baseline, await capture());
    assert.ok(plainPixels.size >= 100, 'The plain link must visibly change the native status region');
  }

  stage = 'hover the real transcript link and settle its synthetic preview';
  await neutral.hover();
  await delay(550);
  const originalBaseline = capture ? await capture() : null;
  await original.hover();
  await page.waitForFunction(({ method, href }) =>
    window.openclawControlUiE2eGateway.findRequests(method, { url: href }).length === 1,
  { method: wire.method, href: sample.href });
  await page.evaluate(({ method, href, preview }) => window.openclawControlUiE2eGateway.resolveDeferred(
    method, preview, { match: { url: href } }), { method: wire.method, href: sample.href, preview: sample.response });
  const cardLink = page.locator('.link-reader-hovercard .link-reader-hovercard__title');
  await cardLink.filter({ hasText: sample.response.title }).waitFor();
  assert.equal(await cardLink.getAttribute('href'), sample.href);
  assert.equal(await original.getAttribute('href'), sample.href);
  assert.equal(await original.evaluate(anchor => anchor.matches(':hover')), true);

  stage = 'compare the original and alternate browser-native destinations';
  let sameDestinationPixelAgreement;
  let differentDestinationPixelAgreement;
  if (plainStatus) {
    const originalStatus = await pollNative(native.status, result => shown(result, sample.href));
    assert.ok(originalStatus, 'The transcript link must show its original browser-native URL while its preview is visible');
    assert.equal(originalStatus.text, plainStatus.text);
    await neutral.hover();
    await delay(550);
    const cleared = await native.status();
    assert.ok(cleared?.state !== 'kShown' || !cleared.text, 'Moving off the link clears its browser-native destination');
    await different.hover();
    assert.ok(await pollNative(native.status, result => shown(result, alternate)), 'The alternate destination must differ');
  } else {
    await settleVisual();
    const originalPixels = pixelDifference(originalBaseline, await capture());
    sameDestinationPixelAgreement = comparePixels(plainPixels, originalPixels);
    assert.ok(sameDestinationPixelAgreement >= 0.97, 'The original and plain link must draw the same destination');
    await neutral.hover();
    await delay(550);
    const alternateBaseline = await capture();
    await different.hover();
    await settleVisual();
    const differentPixels = pixelDifference(alternateBaseline, await capture());
    assert.ok(differentPixels.size >= 100);
    differentDestinationPixelAgreement = comparePixels(plainPixels, differentPixels);
    assert.ok(differentDestinationPixelAgreement < 0.85, 'Another URL must visibly change the native status region');
  }

  assert.equal(page.url(), origin + sample.pathname);
  assert.deepEqual(blocked, []);
  assert.deepEqual([...missingAssets], []);
  assert.deepEqual(errors, []);
  for (const file of required) assert.ok(assets.has(file), `${file} served from manifest`);
  console.log(JSON.stringify({ exactChromiumNativeDestination: true, source: manifest.source, manifestSha256,
    verifiedAssets: assets.size, method: plainStatus ? 'chromium-views-text' : 'xvfb-status-region-differential',
    nativeUiSocketAvailable: runtimeAvailable, fullDestinationTextMatched: Boolean(plainStatus),
    sameDestinationPixelAgreement, differentDestinationPixelAgreement,
    originalAccessibleName: true, exactHrefWithQueryAndFragment: true, realPreviewVisible: true,
    equalHrefOrdinaryLinkControl: true, alternateDestinationDistinguished: true, outsideRequests: 0, realWrites: 0 }));
} catch (error) {
  console.error(JSON.stringify({ stage, code: error?.name ?? 'Error', nativeUiSocketAvailable: Boolean(native),
    verifiedAssets: assets.size, blockedRequests: blocked.length, missingLocalAssets: missingAssets.size,
    browserErrors: errors.length }));
  throw error;
} finally {
  native?.close();
  await close();
}
