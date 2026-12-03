import assert from 'node:assert/strict';
import { X509Certificate, createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { fixtureIdentities } from './github-fixture-data.mjs';

export const controlHost = 'cc-control.test';
export const gatewayHost = 'cc-gateway.test';
const gatewayRejections = new Set([
  'AUTH_REQUIRED', 'AUTH_UNAUTHORIZED', 'AUTH_TOKEN_MISSING', 'AUTH_TOKEN_MISMATCH', 'AUTH_RATE_LIMITED',
  'CONTROL_UI_ORIGIN_NOT_ALLOWED', 'CONTROL_UI_DEVICE_IDENTITY_REQUIRED', 'DEVICE_IDENTITY_REQUIRED',
  'DEVICE_AUTH_INVALID', 'DEVICE_AUTH_NONCE_REQUIRED', 'DEVICE_AUTH_NONCE_MISMATCH',
  'DEVICE_AUTH_SIGNATURE_INVALID', 'PROTOCOL_MISMATCH', 'PAIRING_REQUIRED', 'PAIRING_REJECTED', 'PAIRING_EXPIRED',
]);
const networkFailures = ['ERR_CERT_AUTHORITY_INVALID', 'ERR_CERT_COMMON_NAME_INVALID', 'ERR_SSL_PROTOCOL_ERROR',
  'ERR_CONNECTION_REFUSED', 'ERR_NAME_NOT_RESOLVED', 'ERR_PROXY_CONNECTION_FAILED', 'ERR_BLOCKED_BY_CLIENT'];

async function until(check, label, timeoutMs = 35_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(125);
  }
  throw new Error(label);
}

export async function startBrowserEgressFence() {
  let denied = 0;
  const server = createServer((_request, response) => {
    denied += 1;
    response.writeHead(403).end();
  });
  server.on('connect', (_request, socket) => {
    denied += 1;
    socket.destroy();
  });
  server.on('upgrade', (_request, socket) => {
    denied += 1;
    socket.destroy();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    address: 'http://127.0.0.1:' + server.address().port,
    denied: () => denied,
    close: () => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}

function observeRemoteWebSocket(page, cdp, endpoint, origin) {
  const handshakes = new Map();
  const socketFacts = [];
  let denied = 0;
  const allowedSocket = url => {
    const parsed = new URL(url);
    return parsed.origin === endpoint || parsed.origin === origin.replace(/^https:/u, 'wss:');
  };
  const get = id => {
    if (!handshakes.has(id)) handshakes.set(id, {});
    return handshakes.get(id);
  };
  cdp.on('Network.webSocketCreated', event => { get(event.requestId).remote = new URL(event.url).origin === endpoint; });
  cdp.on('Network.webSocketWillSendHandshakeRequest', event => {
    const header = Object.entries(event.request.headers).find(([name]) => name.toLowerCase() === 'origin');
    get(event.requestId).approvedOrigin = header?.[1] === origin;
  });
  cdp.on('Network.webSocketHandshakeResponseReceived', event => {
    get(event.requestId).upgrade = event.response.status === 101;
  });
  cdp.on('Network.webSocketClosed', event => { get(event.requestId).closed = true; });
  cdp.on('Network.webSocketFrameError', event => {
    const description = String(event.errorMessage);
    get(event.requestId).transportError = networkFailures.find(code => description.includes(code)) ?? 'other';
  });
  // Read challenge, connect, and preview frames from the same Network request ID.
  cdp.on('Network.webSocketFrameSent', event => {
    const socket = get(event.requestId);
    if (!socket.remote || event.response.opcode !== 1) return;
    let frame;
    try { frame = JSON.parse(event.response.payloadData); } catch { return; }
    if (frame.type !== 'req') return;
    if (frame.method === 'connect') {
      socket.connect = { id: frame.id, client: frame.params?.client?.id, mode: frame.params?.client?.mode,
        deviceId: frame.params?.device?.id, sharedAuthPresent: typeof frame.params?.auth?.token === 'string' };
    } else if (frame.method === 'github.preview') {
      socket.previewRequests ??= new Map();
      socket.previewRequests.set(frame.id, { agent: frame.params?.agentId, url: frame.params?.url });
    }
  });
  cdp.on('Network.webSocketFrameReceived', event => {
    const socket = get(event.requestId);
    if (!socket.remote || event.response.opcode !== 1) return;
    let frame;
    try { frame = JSON.parse(event.response.payloadData); } catch { return; }
    if (frame.type === 'event' && frame.event === 'connect.challenge') socket.challenge = true;
    if (frame.type === 'res') {
      if (frame.id === socket.connect?.id) {
        if (frame.ok === true && frame.payload?.type === 'hello-ok') {
          socket.hello = true;
          socket.connected = frame.payload.auth?.scopes?.includes('operator.read') === true;
        } else if (frame.ok === false) {
          const code = frame.error?.details?.code;
          socket.connectError = gatewayRejections.has(code) ? code : 'other';
        }
      }
      const request = socket.previewRequests?.get(frame.id);
      if (request) {
        socket.previewRequests.delete(frame.id);
        const serialized = JSON.stringify(frame.payload ?? null);
        const tokenInReply = Object.values(fixtureIdentities).some(({ token }) => serialized.includes(token));
        socketFacts.push({ socket, ...request, title: frame.payload?.title, ok: frame.ok,
          returnedUrl: frame.payload?.url, tokenInReply });
      }
    }
  });
  page.on('websocket', socket => { if (!allowedSocket(socket.url())) denied += 1; });
  return {
    handshakes,
    socketFacts,
    denied: () => denied,
    summarize: () => {
      const remote = [...handshakes.values()].filter(socket => socket.remote);
      const count = predicate => Math.min(16, remote.filter(predicate).length);
      return { remoteCreated: Math.min(16, remote.length), approvedOrigin: count(socket => socket.approvedOrigin),
        upgraded: count(socket => socket.upgrade), challenged: count(socket => socket.challenge),
        connectSent: count(socket => socket.connect), deviceIdSent: count(socket => socket.connect?.deviceId),
        sharedAuthPresent: count(socket => socket.connect?.sharedAuthPresent), hello: count(socket => socket.hello),
        readScope: count(socket => socket.connected), closed: count(socket => socket.closed),
        transportErrors: [...new Set(remote.map(socket => socket.transportError).filter(Boolean))].sort(),
        connectErrors: [...new Set(remote.map(socket => socket.connectError).filter(Boolean))].sort() };
    },
  };
}

export async function verifyBrowser({
  port, certificate, token, admin, browserFence, playwright, chrome, chromeEnv, references, manifestFiles, stage, mark,
}) {
  const origin = 'https://' + controlHost + ':' + port;
  const endpoint = 'wss://' + gatewayHost + ':' + port;
  const pin = createHash('sha256')
    .update(new X509Certificate(certificate).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  const { chromium } = await import(pathToFileURL(playwright).href);
  const browser = await chromium.launch({ executablePath: chrome, env: chromeEnv, headless: true, timeout: 30_000, args: [
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-quic',
    '--host-resolver-rules=MAP ' + controlHost + ' 127.0.0.1, MAP ' + gatewayHost + ' 127.0.0.1, MAP * ~NOTFOUND',
    '--ignore-certificate-errors-spki-list=' + pin,
    '--proxy-server=' + browserFence.address,
    '--proxy-bypass-list=' + controlHost + ';' + gatewayHost + ';<-loopback>',
  ] });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 930 }, locale: 'en-US', serviceWorkers: 'block' });
    let blockedHttp = 0;
    let browserErrors = 0;
    const assets = new Map();
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin === origin || (url.hostname === gatewayHost && url.protocol === 'https:' &&
          url.port === String(port) && ['/healthz', '/readyz'].includes(url.pathname))) {
        return route.continue();
      }
      blockedHttp += 1;
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(35_000);
    page.on('pageerror', () => { browserErrors += 1; });
    page.on('response', response => {
      const url = new URL(response.url());
      if (url.origin !== origin || !url.pathname.startsWith('/assets/') || !response.ok() || assets.has(url.pathname)) return;
      const expected = manifestFiles['control-ui' + url.pathname];
      const verified = response.body().then(bytes => createHash('sha256').update(bytes).digest('hex') === expected)
        .catch(() => false);
      assets.set(url.pathname, verified);
    });
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    const wire = observeRemoteWebSocket(page, cdp, endpoint, origin);

    stage('read the owned pairing queue before navigating Chromium');
    const initialPairings = await admin.request('device.pair.list');
    assert.equal(initialPairings.pending.length, 0);
    const routeFor = reference => {
      const url = new URL(reference.pathname, origin);
      url.hash = new URLSearchParams({ gatewayUrl: endpoint, token }).toString();
      return url;
    };
    const first = routeFor(references[0]);
    stage('navigate to the exact installed browser on its distinct TLS origin');
    const navigation = await page.goto(first.href, { waitUntil: 'domcontentloaded', timeout: 35_000 });
    const tls = await navigation?.securityDetails();
    assert.ok(tls?.protocol?.startsWith('TLS'));
    const dialog = page.getByRole('dialog', { name: 'Switch to a different Gateway?' });
    const switchButton = dialog.getByRole('button', { name: 'Switch to ' + gatewayHost + ':' + port, exact: true });
    stage('show the native Gateway switch confirmation before any remote handshake');
    await dialog.getByText(endpoint, { exact: true }).waitFor();
    assert.ok(![...wire.handshakes.values()].some(socket => socket.remote));
    stage('activate the native Gateway switch and clear the URL token');
    await switchButton.click();
    await page.waitForFunction(() => !location.hash.includes('token=') && !location.search.includes('token='));

    stage('approve only the observed remote browser device');
    const secureContext = await page.evaluate(() => ({ secureContext: globalThis.isSecureContext,
      deviceCrypto: typeof globalThis.crypto?.getRandomValues === 'function', subtle: Boolean(globalThis.crypto?.subtle) }));
    let queue = { pendingCount: 0, pairedDeviceObserved: false, pendingDeviceObserved: false };
    let request;
    try {
      request = await until(async () => {
        const ids = new Set([...wire.handshakes.values()].filter(socket => socket.remote)
          .map(socket => socket.connect?.deviceId).filter(Boolean));
        const { pending, paired } = await admin.request('device.pair.list');
        queue = { pendingCount: Math.min(16, pending.length),
          pairedDeviceObserved: paired.some(device => ids.has(device.deviceId)),
          pendingDeviceObserved: pending.some(device => ids.has(device.deviceId)) };
        assert.ok(!queue.pairedDeviceObserved && wire.summarize().hello === 0,
          'Browser acquired a durable device grant before approval');
        if (!pending.length) return null;
        assert.equal(pending.length, 1);
        const candidate = pending[0];
        if (!queue.pendingDeviceObserved) return null;
        assert.equal(candidate.clientId, 'openclaw-control-ui');
        assert.equal(candidate.clientMode, 'webchat');
        assert.equal(candidate.role, 'operator');
        assert.ok(candidate.scopes.includes('operator.read'));
        return candidate;
      }, 'The browser pairing request did not reach the normal device queue');
    } catch (error) {
      mark('packagedWssBrowserPairing', { requestObserved: false, ...secureContext, ...queue, ...wire.summarize(),
        blockedHttp, browserErrors, proxyDenials: browserFence.denied() });
      throw error;
    }
    mark('packagedWssBrowserPairing', { requestObserved: true, ...secureContext, ...queue, ...wire.summarize() });
    assert.ok(secureContext.secureContext && secureContext.deviceCrypto);
    const approval = await admin.request('device.pair.approve', { requestId: request.requestId });
    assert.equal(approval.requestId, request.requestId);
    assert.equal(approval.device.deviceId, request.deviceId);
    const connected = socket => socket.remote && socket.approvedOrigin && socket.upgrade &&
      socket.connected && socket.connect?.deviceId === request.deviceId;
    await until(() => [...wire.handshakes.values()].some(connected), 'No authenticated cross-origin WSS connection');

    const verified = [];
    for (const [index, reference] of references.entries()) {
      stage('read scoped GitHub metadata from the remote Gateway in Chat');
      const offset = index === 0 ? 0 : wire.socketFacts.length;
      const scopedLink = page.locator('a.markdown-github-link[href=' + JSON.stringify(reference.url) + ']');
      if (index > 0) {
        await page.goto(routeFor(reference).href, { waitUntil: 'domcontentloaded', timeout: 35_000 });
        await switchButton.or(scopedLink).first().waitFor();
        if (await switchButton.isVisible()) await switchButton.click();
        await page.waitForFunction(() => !location.hash.includes('token=') && !location.search.includes('token='));
      }
      await scopedLink.waitFor();
      assert.equal(await scopedLink.getAttribute('href'), reference.url);
      await scopedLink.focus();
      const prior = await until(() => wire.socketFacts.slice(offset).find(row => row.ok && connected(row.socket) &&
        (row.agent ?? 'main') === reference.agent && row.url === reference.url && row.title === reference.title),
      'Remote preview returned the wrong agent context');
      const title = page.locator('.link-reader-hovercard__title').filter({ hasText: reference.title });
      await title.waitFor();
      assert.equal(await title.getAttribute('href'), reference.url);
      assert.equal(prior.returnedUrl, reference.url);
      verified.push(reference.agent);
    }
    assert.ok(wire.socketFacts.every(row => !row.tokenInReply));
    assert.ok(assets.size > 0 && (await Promise.all(assets.values())).every(Boolean));
    assert.equal((await admin.request('device.pair.list')).pending.length, 0);
    assert.equal(blockedHttp + wire.denied() + browserFence.denied() + browserErrors, 0);
    return { verified, browserAssets: assets.size, remoteApprovedDevices: 1,
      authenticatedRemoteHandshakes: [...wire.handshakes.values()].filter(connected).length,
      blockedHttp, browserErrors, proxyDenials: browserFence.denied() };
  } finally {
    await browser.close();
  }
}
