import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const source = '33c4a1428c55337d7f0c06b9eeae8c3cb51113d0';
const [release, playwright, chrome] = await Promise.all(process.argv.slice(2).map(file => fs.realpath(file)));
const scratch = await fs.realpath(process.cwd());
assert.equal(process.argv.length, 5);
assert.equal(process.platform, 'win32');
assert.match(path.basename(scratch), /^cc-threads-fork-[0-9a-f]{32}$/u);
assert.equal(process.env.HOME, scratch);
assert.equal(process.env.USERPROFILE, scratch);
assert.equal(process.env.OPENCLAW_STATE_DIR, path.join(scratch, 'state'));
assert.equal(await fs.realpath(process.execPath), path.join(release, 'node', 'node.exe'));
const workspace = path.join(scratch, 'workspace');
const state = path.join(scratch, 'state');
const configPath = path.join(state, 'openclaw.json');
assert.equal(process.env.OPENCLAW_CONFIG_PATH, configPath);
const packageRoot = path.join(release, 'node_modules', 'openclaw');
const cli = path.join(packageRoot, 'openclaw.mjs');
const installedUi = path.join(release, 'control-ui');
const manifest = JSON.parse(await fs.readFile(path.join(release, 'release-manifest.json'), 'utf8'));
const buildInfo = JSON.parse(await fs.readFile(path.join(packageRoot, 'dist', 'build-info.json'), 'utf8'));
assert.equal(manifest.version, '2.0.3');
assert.equal(manifest.source, source);
assert.equal(manifest.forkRuntime.source, source);
assert.equal(buildInfo.commit, source);
assert.equal(manifest.openclaw, buildInfo.version);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
async function checked(file, expected) {
  assert.equal(await fs.realpath(file), file);
  assert.match(expected, /^[a-f0-9]{64}$/u);
  const bytes = await fs.readFile(file);
  assert.equal(sha(bytes), expected);
  return bytes;
}
const gatewayRuntime = path.join(packageRoot, 'dist', 'plugin-sdk', 'gateway-runtime.js');
const broker = path.join(packageRoot, 'dist', 'process', 'spawn-broker', 'worker.js');
const html = await checked(path.join(installedUi, 'index.html'), manifest.files['control-ui/index.html']);
const sessionsRendererAsset = 'assets/sessions-page-ZWUIZkG1.js';
const sessionsRendererDigest = '4f4b21dbec9e240f8a0221f93721f9f0962ef148fbf7e924a5e8f91ff9911136';
assert.equal(manifest.files['control-ui/' + sessionsRendererAsset], sessionsRendererDigest);
await checked(cli, 'eebed013b2713107b1ff2bda6efac3a101b639c75db73a56d748255a6d39d05a');
await checked(gatewayRuntime, '00f7f0bd3a746ebc7469ad5206feb41872c6b86a171cc989c67ecc0ca5b65a80');
await checked(broker, '03105e4edb9a32530ee8b044ef0a50a6291cab6a337b8e88a61affbcbf9c6a5c');
await checked(path.join(playwright, 'index.mjs'), '3d36e2132d3c8b62397d23f0bb4177336aaee503203ae2a2c90fbeb5bf3317dd');
const { chromium } = await import(pathToFileURL(path.join(playwright, 'index.mjs')).href);

const token = randomUUID();
const parentKey = 'agent:main:l42-disposable-fork-source';
const parentLabel = 'L42 disposable Fork source';
const renamedLabel = 'L42 renamed Fork source';
const first = 'Synthetic saved checkpoint alpha.';
const second = 'Synthetic saved checkpoint beta.';
const childOnly = 'Synthetic fork-only checkpoint gamma.';
const UI = { hello: 0, pageErrors: 0, blocked: 0, generation: 0, deprecatedFork: 0, adminInject: 0 };
let gateway;
let browser;
let client;
let page;
let browserAdmission;
let stage = 'reserve-owned-loopback-and-configure';
let guardRejected = false;
const guardDenials = [];
let brokerWaited = false;
let brokerConnected = false;
let officialCatalogOffline = false;
let unexpectedDnsBlocked = false;
let offlineFeedPinMismatch = false;
let gatewayError = false;
let gatewayFailureKind;
const calls = [];
const forkLocations = [];
const topologyMethods = new Set(['sessions.resolve', 'sessions.subscribe', 'sessions.unsubscribe',
  'sessions.messages.subscribe', 'sessions.messages.unsubscribe', 'chat.subscribe', 'chat.unsubscribe',
  'chat.history', 'chat.startup']);
const childHydrationMethods = new Set(['chat.history', 'chat.startup']);
const watchedMethods = new Set(['sessions.create', 'sessions.patch', 'sessions.list', ...topologyMethods]);
let forkedKey;
let observeFork = false;
let sessionsRendererServed = false;
let forkRouteError = false;
const mark = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields }));
function chatRouteEvidence(url, key) {
  const target = new URL(url);
  const [, namespace, agent, segment, nested] = target.pathname.split('/');
  const uuid = key?.split(':').at(-1);
  const uuidMatches = Boolean(uuid && (
    segment?.endsWith(uuid.replaceAll('-', '')) || nested === uuid
  ));
  return {
    chatRoute: namespace === 'chat',
    threadsRoute: namespace === 'sessions',
    mainAgentPath: agent === 'main',
    scopedDestination: namespace === 'chat' && agent === 'main' && Boolean(segment),
    childUuidInRoute: uuidMatches,
    carriesChildKey: target.searchParams.get('__openclawSessionKey') === key,
  };
}
const denialKinds = {
  reason: ['unexpected-pipe-server', 'unexpected-listener', 'unregistered-pipe', 'invalid-broker-registration',
    'unexpected-tcp-connection'],
  operation: ['listen', 'connect'],
  kind: ['broker-pipe', 'other-pipe', 'ipv4-loopback', 'ipv6-loopback', 'localhost', 'other-address', 'unspecified'],
  portClass: ['fixture-port', 'ephemeral', 'other-port', 'unspecified'],
  actor: ['gateway-cli', 'spawn-broker', 'other'],
  shape: ['options', 'positional', 'other'],
  program: ['gateway-run', 'dashboard-json', 'spawn-broker', 'other'],
  targetClass: ['missing', 'explicit-loopback', 'bind-wildcard', 'other-loopback-notation', 'other-ip-literal',
    'github-api', 'github', 'npm-registry', 'clawhub-official-catalog', 'openclaw-catalog', 'openclaw-telemetry', 'unclassified'],
  servicePort: ['https-default', 'http-default', 'other'],
};
const allowedDnsOptionKeys = ['all', 'family', 'hints', 'order', 'verbatim'];
const allowedCatalogOwners = ['pinned-lookup', 'guarded-fetch', 'hosted-catalog'];
const boundedCoordinate = value => Number.isInteger(value) && value >= 1 && value <= 9_999_999;

function collectDeniedLookup(line) {
  const marker = 'CHAINCHAT_FIXTURE_UNEXPECTED_DNS_BLOCKED';
  if (line !== marker && !line.startsWith(marker + ' ')) return false;
  unexpectedDnsBlocked = true;
  guardRejected = true;
  const encoded = line.slice(marker.length + 1);
  if (encoded.length === 0 || encoded.length > 1500) return true;
  let receipt;
  try { receipt = JSON.parse(encoded); } catch { return true; }
  if (receipt == null || typeof receipt !== 'object') return true;
  const enumField = (value, members) => members.includes(value) ? value : 'unknown';
  const owners = input => Array.isArray(input) ? input.slice(0, 8).filter(frame =>
    frame && allowedCatalogOwners.includes(frame.owner) &&
    boundedCoordinate(frame.line) && boundedCoordinate(frame.column)).map(frame => ({
    owner: frame.owner, line: frame.line, column: frame.column,
  })) : [];
  mark('fixture-dns-guard-denial', {
    program: 'gateway-run',
    targetClass: enumField(receipt.targetClass, denialKinds.targetClass),
    exactCatalogName: receipt.exactCatalogName === true,
    optionsKind: enumField(receipt.optionsKind, ['null', 'object', 'array', 'numeric', 'omitted', 'other']),
    optionKeys: allowedDnsOptionKeys.filter(key => Array.isArray(receipt.optionKeys) && receipt.optionKeys.includes(key)),
    otherKeyCount: Number.isInteger(receipt.otherKeyCount) && receipt.otherKeyCount >= 0 &&
      receipt.otherKeyCount <= 9 ? receipt.otherKeyCount : null,
    ownAll: enumField(receipt.ownAll, ['absent', 'true', 'false', 'other', 'accessor']),
    defaultOrderedCatalog: receipt.defaultOrderedCatalog === true,
    extendedOrderedCatalog: receipt.extendedOrderedCatalog === true,
    defaultOwners: owners(receipt.defaultOwners),
    extendedOwners: owners(receipt.extendedOwners),
  });
  return true;
}

function collectGuardDenial(line, stream = 'gateway-pipe') {
  if (line === 'CHAINCHAT_FIXTURE_OWNED_PIPE_WAIT') brokerWaited = true;
  if (line === 'CHAINCHAT_FIXTURE_OWNED_PIPE_CONNECTED') brokerConnected = true;
  if (line === 'CHAINCHAT_FIXTURE_OFFICIAL_CATALOG_OFFLINE') {
    officialCatalogOffline = true;
    mark('official-catalog-stayed-offline', { knownSource: 'clawhub-official-catalog', resolverInvoked: false });
  }
  if (collectDeniedLookup(line)) return;
  if (line === 'CHAINCHAT_FIXTURE_OFFLINE_FEED_PIN_MISMATCH') {
    offlineFeedPinMismatch = true;
    guardRejected = true;
  }
  const marker = 'CHAINCHAT_FIXTURE_NETWORK_BLOCKED ';
  const start = line.indexOf(marker);
  if (start < 0) return;
  guardRejected = true;
  if (guardDenials.length >= 4) return;
  const encoded = line.slice(start + marker.length);
  if (encoded.length > 1200) return;
  let received;
  try { received = JSON.parse(encoded); } catch { return; }
  if (received == null || typeof received !== 'object') return;
  const typed = {
    stream,
    mainThread: received.mainThread === true,
    normalized: received.normalized === true,
    fields: ['host', 'hostname', 'port', 'path', 'socketPath', 'localAddress', 'lookup',
      'servername', 'family', 'autoSelectFamily', 'ALPNProtocols']
      .filter(value => Array.isArray(received.fields) && received.fields.includes(value)),
    stackFamilies: ['node-undici', 'package-undici', 'package-ws', 'node-tls', 'node-net',
      'package-openclaw', 'other-dependency', 'node-internal']
      .filter(value => Array.isArray(received.stackFamilies) && received.stackFamilies.includes(value)),
  };
  for (const [key, values] of Object.entries(denialKinds)) {
    if (!values.includes(received[key])) return;
    typed[key] = received[key];
  }
  typed.frames = (Array.isArray(received.frames) ? received.frames : []).slice(0, 3).flatMap(frame =>
    frame && typeof frame.name === 'string' && /^[a-zA-Z0-9_.-]{1,96}\.(?:mjs|js)$/u.test(frame.name) &&
      Number.isInteger(frame.line) && frame.line > 0 && frame.line < 10_000_000 &&
      Number.isInteger(frame.column) && frame.column > 0 && frame.column < 10_000_000
      ? [{ name: frame.name, line: frame.line, column: frame.column }] : []);
  const registration = received.brokerRegistration;
  if (typed.reason === 'invalid-broker-registration' && registration) {
    const stages = ['not-single-file', 'empty', 'oversize', 'redirected', 'invalid-json',
      'file-busy', 'file-access', 'other-file-error', 'run-mismatch', 'endpoint-mismatch',
      'invalid-owner-pid', 'pending-other-endpoint'];
    typed.brokerRegistration = {
      stage: stages.includes(registration.stage) ? registration.stage : 'unknown',
      afterOwnedConnect: registration.afterOwnedConnect === true,
      pendingEndpoint: ['none', 'same', 'different'].includes(registration.pendingEndpoint)
        ? registration.pendingEndpoint : 'unknown',
    };
  }
  guardDenials.push(typed);
  mark('fixture-network-guard-denial', typed);
}
async function waitFor(predicate, milliseconds = 30_000) {
  const deadline = performance.now() + milliseconds;
  while (performance.now() < deadline) {
    assert.ok(!gatewayError && !guardRejected);
    assert.ok(!gateway || (gateway.exitCode === null && gateway.signalCode === null));
    const value = await predicate();
    if (value) return value;
    await delay(125);
  }
  throw new Error('Timed out waiting for fixture-owned state.');
}
const getText = content => typeof content === 'string' ? content
  : (content ?? []).filter(item => item.type === 'text').map(item => item.text).join('\n');
const transcript = history => history.messages.filter(message => message.role === 'assistant')
  .map(message => getText(message.content).trim());

try {
  await Promise.all([workspace, state].map(folder => fs.mkdir(folder)));
  const portClaim = createServer().listen(0, '127.0.0.1');
  await once(portClaim, 'listening');
  const port = portClaim.address().port;
  await new Promise((resolve, reject) => portClaim.close(error => error ? reject(error) : resolve()));
  const origin = `http://127.0.0.1:${port}`;
  const endpoint = `ws://127.0.0.1:${port}`;
  const cfg = {
    gateway: { mode: 'local', bind: 'loopback', port, auth: { mode: 'token', token },
      controlUi: { root: installedUi }, reload: { mode: 'off' },
      nodes: { pairing: { autoApproveLocal: true, sshVerify: false } } },
    agents: { defaults: { workspace, skipBootstrap: true, utilityModel: '' } },
    browser: { enabled: false }, plugins: { enabled: false }, cron: { enabled: false },
    discovery: { mdns: { mode: 'off' } }, telemetry: { enabled: false },
    update: { checkOnStart: false, auto: { enabled: false } },
    models: { mode: 'replace', catalogRefresh: { enabled: false } },
    skills: { load: { watch: false } }, tools: { profile: 'minimal', deny: ['*'] },
    logging: { level: 'warn', consoleLevel: 'warn', file: path.join(scratch, 'gateway.log') },
  };
  await fs.writeFile(configPath, JSON.stringify(cfg), { flag: 'wx' });
  const guard = new URL('./loopback-only.mjs', import.meta.url).href;
  Object.assign(process.env, { CHAINCHAT_FIXTURE_SCRATCH: scratch, CHAINCHAT_FIXTURE_BROKER_ENTRY: broker,
    CHAINCHAT_FIXTURE_BROKER_NONCE: randomUUID().replaceAll('-', ''),
    CHAINCHAT_FIXTURE_GATEWAY_PORT: String(port) });
  await import(guard);
  const guardedEnv = { ...process.env, NODE_OPTIONS: '--max-old-space-size=800 --import ' + guard };
  stage = 'start-stock-instance-and-verify-packaged-control-ui';
  gateway = spawn(process.execPath, [cli, 'gateway', 'run'], {
    cwd: scratch, env: guardedEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  gateway.on('error', () => { gatewayError = true; });
  for (const stream of [gateway.stdout, gateway.stderr]) {
    let pendingLine = '';
    stream.setEncoding('utf8');
    stream.on('data', chunk => {
      const lines = (pendingLine + chunk).split(/\r?\n/u);
      pendingLine = lines.pop().slice(-2_048);
      for (const line of lines) collectGuardDenial(line);
      if (/invalid config|configuration is invalid|unknown configuration/iu.test(chunk)) gatewayFailureKind = 'config';
      if (/heap out of memory|allocation failed/iu.test(chunk)) gatewayFailureKind = 'memory';
    });
    stream.on('end', () => collectGuardDenial(pendingLine));
  }
  await waitFor(() => fetch(origin + '/readyz', {
    signal: AbortSignal.timeout(600), redirect: 'error',
  }).then(result => result.ok, () => false), 125_000);
  await waitFor(() => brokerConnected, 5_000);
  mark('owned-native-broker-connected', { waitedForBinding: brokerWaited });
  const document = await fetch(origin + '/', { redirect: 'error', headers: { accept: 'text/html' } });
  const entry = /<script[^>]+src="\.?\/(assets\/[^"/]+\.js)"/u.exec(html.toString('utf8'))?.[1];
  assert.ok(entry && document.ok && (await document.text()).includes(entry));
  const asset = await fetch(origin + '/' + entry, { redirect: 'error' });
  assert.ok(asset.ok);
  assert.equal(sha(Buffer.from(await asset.arrayBuffer())), manifest.files['control-ui/' + entry]);

  stage = 'seed-one-durable-native-transcript-with-no-inference';
  const { GatewayClient } = await import(pathToFileURL(gatewayRuntime).href);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  let hello;
  client = new GatewayClient({ url: endpoint, deviceAuthScope: endpoint, token,
    role: 'operator', clientName: 'cli', mode: 'backend', sharedStateMode: 'read-only',
    scopes: ['operator.admin', 'operator.read', 'operator.write', 'operator.pairing'],
    deviceIdentity: { deviceId: sha(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)),
      publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
      privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) },
    onHelloOk: value => { hello = value; }, onConnectError: () => { gatewayError = true; },
  });
  client.start();
  await waitFor(() => hello?.auth?.scopes?.includes('operator.admin'));
  const rpc = (method, params) => client.request(method, params, { timeoutMs: 20_000 });
  const parent = await rpc('sessions.create', { key: parentKey, agentId: 'main', label: parentLabel });
  assert.equal(parent.key, parentKey);
  assert.ok(parent.sessionId);
  const readHistory = key => rpc('chat.history', { sessionKey: key, limit: 12 });
  const inject = async (key, message) => {
    const receipt = await rpc('chat.inject', { sessionKey: key, agentId: 'main', message });
    assert.ok(receipt.ok && receipt.messageId);
    return receipt;
  };
  await inject(parentKey, first);
  await inject(parentKey, second);
  const parentHistory = await readHistory(parentKey);
  assert.equal(parentHistory.sessionId, parent.sessionId);
  assert.deepEqual(transcript(parentHistory), [first, second]);
  mark('parent-transcript-committed', { savedAssistantMessages: 2 });

  const originalDevices = await rpc('device.pair.list', {});
  assert.deepEqual(originalDevices.pending, []);
  stage = 'pair-fresh-browser-launch-chromium';
  browser = await chromium.launch({ executablePath: chrome, headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    UI.blocked++;
    return route.abort();
  });
  await context.routeWebSocket(url => url.origin !== endpoint, socket => {
    UI.blocked++;
    return socket.close();
  });
  page = await context.newPage();
  page.setDefaultTimeout(24_000);
  page.on('pageerror', () => { UI.pageErrors++; });
  page.on('console', message => {
    if (observeFork && message.type() === 'error' &&
        message.text().startsWith('[openclaw] route navigation failed')) forkRouteError = true;
  });
  page.on('response', response => {
    if (!response.ok() || response.url() !== origin + '/' + sessionsRendererAsset) return;
    void response.body().then(body => {
      sessionsRendererServed = sha(body) === sessionsRendererDigest;
    }, () => undefined);
  });
  page.on('framenavigated', frame => {
    if (observeFork && frame === page.mainFrame() && forkLocations.length < 8) {
      forkLocations.push(frame.url());
    }
  });
  page.on('websocket', socket => {
    const pending = new Map();
    const connects = new Map();
    const asFrame = raw => { try { return JSON.parse(String(raw)); } catch { return null; } };
    socket.on('framesent', ({ payload }) => {
      const frame = asFrame(payload);
      if (frame?.type !== 'req') return;
      if (frame.method === 'connect' && new URL(socket.url()).origin === endpoint) {
        const params = frame.params;
        const deviceId = params?.device?.id;
        connects.set(frame.id, {
          deviceId,
          signedBrowser: params?.client?.id === 'openclaw-control-ui' &&
            params.client.mode === 'webchat' && typeof deviceId === 'string' &&
            /^[a-f0-9]{64}$/u.test(deviceId) && typeof params.device.signature === 'string' &&
            params.device.signature.length > 0,
          usedFixtureToken: params?.auth?.token === token,
        });
      }
      if (['chat.send', 'chat.steer', 'agent', 'agent.start'].includes(frame.method)) UI.generation++;
      if (frame.method === 'sessions.fork') UI.deprecatedFork++;
      if (frame.method === 'chat.inject') UI.adminInject++;
      if (!watchedMethods.has(frame.method)) return;
      pending.set(frame.id, { method: frame.method, params: frame.params });
    });
    socket.on('framereceived', ({ payload }) => {
      const frame = asFrame(payload);
      if (frame?.type !== 'res') return;
      if (frame.ok && frame.payload?.type === 'hello-ok') {
        UI.hello++;
        const connected = connects.get(frame.id);
        if (connected?.signedBrowser && connected.usedFixtureToken &&
            frame.payload.auth?.role === 'operator' && frame.payload.auth.scopes?.includes('operator.read') &&
            typeof frame.payload.auth.deviceToken === 'string' && frame.payload.auth.deviceToken.length > 0) {
          browserAdmission ??= connected;
        }
      }
      if (!pending.has(frame.id)) return;
      calls.push({ ...pending.get(frame.id), ok: frame.ok, result: frame.payload,
        refusal: ['UNAVAILABLE', 'FORBIDDEN', 'INVALID_REQUEST', 'MISSING_SCOPE'].includes(frame.error?.code)
          ? frame.error.code : undefined });
      pending.delete(frame.id);
    });
  });
  const row = label => page.locator('tr.session-data-row').filter({ hasText: label });
  const openMenu = async label => {
    const selected = row(label);
    await selected.waitFor();
    await selected.getByRole('button', { name: `Open session menu: ${parentKey}`, exact: true }).click();
  };
  const menu = name => page.getByRole('menuitem', { name, exact: true });
  const browserReceipt = (offset, method, check = () => true) => waitFor(() =>
    calls.slice(offset).find(call => call.method === method && call.ok && check(call.params)));
  const panel = suffix => page.goto(origin + '/sessions' + suffix);
  stage = 'pair-fresh-browser-authenticate';
  // The stock Control UI reads the synthetic secret from its fragment. The
  // native, already verified loopback Gateway owns WebCrypto device pairing.
  const entryUrl = new URL('/', origin);
  entryUrl.hash = new URLSearchParams({ token }).toString();
  await page.goto(entryUrl.href);
  const admitted = await waitFor(() => browserAdmission);
  await page.waitForFunction(() => !new URLSearchParams(location.hash.slice(1)).has('token'));
  const devices = await rpc('device.pair.list', {});
  assert.deepEqual(devices.pending, []);
  assert.equal(originalDevices.paired.some(device => device.deviceId === admitted.deviceId), false);
  const paired = devices.paired.find(device => device.deviceId === admitted.deviceId);
  assert.ok(paired && paired.connected === true && paired.clientId === 'openclaw-control-ui');
  assert.equal(paired.clientMode, 'webchat');
  mark('stock-browser-signed-loopback-paired', { sharedFixtureTokenAccepted: true,
    newDevicePaired: true, browserFragmentCleared: true });
  await panel('');

  stage = 'activate-the-native-threads-fork-menu';
  await openMenu(parentLabel);
  stage = 'open-the-native-threads-advanced-actions';
  await menu('Advanced').click();
  const beforeFork = calls.length;
  stage = 'select-the-native-threads-fork-action';
  observeFork = true;
  await menu('Fork session').click();
  stage = 'verify-the-native-fork-creation-receipt';
  const fork = await browserReceipt(beforeFork, 'sessions.create');
  const child = fork.result;
  mark('native-fork-creation-shape', {
    requestFields: ['parentSessionKey', 'fork', 'agentId', 'forkFrom', 'label', 'key', 'idempotencyKey']
      .filter(field => fork.params && Object.hasOwn(fork.params, field)),
    extraRequestFieldCount: Object.keys(fork.params ?? {}).filter(field =>
      !['parentSessionKey', 'fork', 'agentId', 'forkFrom', 'label', 'key', 'idempotencyKey'].includes(field)).length,
    requestedParent: fork.params?.parentSessionKey === parentKey,
    requestedFork: fork.params?.fork === true,
    requestedAgent: fork.params?.agentId === 'main',
    requestedLastCompleted: fork.params?.forkFrom === 'last-completed',
    newScopedKey: typeof child?.key === 'string' && child.key.startsWith('agent:main:') && child.key !== parentKey,
    newSessionId: typeof child?.sessionId === 'string' && child.sessionId !== parent.sessionId,
    returnedParent: child?.entry?.parentSessionKey === parentKey,
    returnedSourceKey: child?.entry?.forkSource?.sessionKey === parentKey,
    returnedSourceId: child?.entry?.forkSource?.sessionId === parent.sessionId,
    sourceFieldCount: Object.keys(child?.entry?.forkSource ?? {}).length,
    returnedForkFlag: child?.entry?.forkedFromParent === true,
  });
  stage = 'verify-the-native-fork-request-fields';
  // The stock Threads page only sends an explicit agent for a global session. This scoped key already identifies main.
  assert.deepEqual(fork.params, { parentSessionKey: parentKey, fork: true });
  stage = 'verify-the-native-fork-child-lineage';
  assert.ok(child.key.startsWith('agent:main:') && child.key !== parentKey);
  assert.ok(child.sessionId && child.sessionId !== parent.sessionId);
  assert.equal(child.entry.parentSessionKey, parentKey);
  assert.deepEqual(child.entry.forkSource, { sessionKey: parentKey, sessionId: parent.sessionId });
  assert.equal(child.entry.forkedFromParent, true);
  forkedKey = child.key;
  stage = 'verify-the-durable-fork-transcript-through-the-owned-gateway';
  const forkedHistory = await readHistory(child.key);
  assert.equal(forkedHistory.sessionId, child.sessionId);
  assert.deepEqual(transcript(forkedHistory), [first, second]);
  mark('native-fork-history-readback', { distinctDurableHistory: true, copiedMessages: 2 });
  stage = 'verify-the-native-fork-chat-and-inherited-messages';
  await page.locator('.chat-bubble:visible').getByText(first, { exact: true }).waitFor();
  await page.locator('.chat-bubble:visible').getByText(second, { exact: true }).waitFor();
  const destination = chatRouteEvidence(page.url(), child.key);
  assert.ok(destination.chatRoute && destination.childUuidInRoute);
  mark('native-fork-inherited-messages-rendered', { messages: 2, ...destination });

  stage = 'verify-browser-history-hydration-of-the-confirmed-child';
  // The installed client can request its initial history in the subscription RPC.
  const hydration = await waitFor(() => calls.slice(beforeFork).find(call => call.ok &&
    call.method === 'sessions.messages.subscribe' && call.params?.key === child.key));
  assert.ok(hydration.params.initialHistory && hydration.result?.subscribed);
  assert.equal(hydration.result.key, child.key);
  const initial = hydration.result.initialHistory;
  assert.equal(initial?.ok, true);
  assert.equal(initial.payload.sessionId, child.sessionId);
  assert.deepEqual(transcript(initial.payload), [first, second]);
  mark('native-fork-chat-hydrated', { method: hydration.method });
  await page.waitForFunction(() => !new URL(location.href).searchParams.has('__openclawSessionKey'));
  assert.equal(sessionsRendererServed, true);

  stage = 'verify-independent-durable-fork-and-original';
  await inject(child.key, childOnly);
  assert.deepEqual(transcript(await readHistory(parentKey)), [first, second]);
  assert.deepEqual(transcript(await readHistory(child.key)), [first, second, childOnly]);
  await page.locator('.chat-bubble:visible').getByText(childOnly, { exact: true }).waitFor();
  mark('threads-fork-verified', { forkRequests: 1, savedPrefixMessages: 2, branchOnlyMessages: 1, parentUnchanged: true });

  stage = 'rename-the-parent-from-threads';
  await panel('');
  await openMenu(parentLabel);
  let after = calls.length;
  await menu('Rename…').click();
  const field = page.locator('openclaw-modal-dialog input');
  await field.fill(renamedLabel);
  await field.press('Enter');
  await browserReceipt(after, 'sessions.patch', input => input.key === parentKey && input.label === renamedLabel);
  await row(renamedLabel).waitFor();
  mark('native-threads-parent-renamed', { rosterUpdated: true });
  stage = 'pin-the-parent-and-verify-it-after-reload';
  await openMenu(renamedLabel);
  await menu('Pin session').click();
  await openMenu(renamedLabel);
  await menu('Unpin session').waitFor();
  await page.reload();
  await openMenu(renamedLabel);
  await menu('Unpin session').waitFor();
  mark('native-threads-parent-pin-restored', { retainedAfterReload: true });
  await page.keyboard.press('Escape');
  stage = 'archive-the-parent-and-verify-the-retained-transcript';
  await openMenu(renamedLabel);
  after = calls.length;
  await page.locator('[role="menuitem"][data-value="toggle-archived"]').click();
  const archiveChoice = page.locator('openclaw-modal-dialog:visible').filter({
    hasText: 'Also archive nested sessions?',
  });
  await archiveChoice.getByRole('button', { name: 'Archive all (2)', exact: true }).waitFor();
  await archiveChoice.getByRole('button', { name: 'Archive only this session', exact: true }).click();
  await browserReceipt(after, 'sessions.patch', input => input.key === parentKey && input.archived === true);
  mark('native-threads-parent-archive-applied', { patchAcknowledged: true });
  await row(renamedLabel).waitFor({ state: 'detached' });
  const durableRow = async key => (await rpc('sessions.list', { agentId: 'main', archived: 'all' })).sessions
    .find(value => value.key === key);
  const archived = await durableRow(parentKey);
  assert.equal(archived.archived, true);
  assert.equal(archived.archiveReason, 'manual');
  assert.equal(archived.sessionId, parent.sessionId);
  assert.deepEqual(transcript(await readHistory(parentKey)), [first, second]);
  const retainedChild = await durableRow(child.key);
  assert.notEqual(retainedChild?.archived, true);
  assert.equal(retainedChild?.sessionId, child.sessionId);
  stage = 'verify-the-mixed-all-roster-and-its-archived-overview-tile';
  after = calls.length;
  await panel('?status=all');
  const mixed = await browserReceipt(after, 'sessions.list',
    input => input.archived === 'all' && input.rowMode === 'compact' && input.excludeDock === true);
  const rows = mixed.result.sessions;
  assert.equal(rows.find(value => value.key === parentKey)?.archived, true);
  assert.equal(rows.find(value => value.key === child.key)?.archived, false);
  assert.equal(rows.filter(value => value.archived).length, 1);
  await row(renamedLabel).waitFor();
  await page.locator('tr.session-data-row').filter({
    has: page.getByRole('button', { name: `Open session menu: ${child.key}`, exact: true }),
  }).waitFor();
  const overview = page.locator('.sessions-overview-stats');
  await overview.locator('dt').nth(4).filter({ hasText: /^Archived$/u }).waitFor();
  await overview.locator('dd').nth(4).filter({ hasText: /^1$/u }).waitFor();
  mark('native-threads-mixed-roster-verified', { activeChild: true, archivedParent: true, archivedCount: 1 });

  stage = 'restore-the-parent-from-the-archived-roster';
  await panel('?status=archived');
  await openMenu(renamedLabel);
  after = calls.length;
  await page.locator('[role="menuitem"][data-value="toggle-archived"]').click();
  await browserReceipt(after, 'sessions.patch', input => input.key === parentKey && input.archived === false);
  await row(renamedLabel).waitFor({ state: 'detached' });
  const restored = await durableRow(parentKey);
  assert.equal(restored.archived, false);
  assert.equal(restored.sessionId, parent.sessionId);
  assert.deepEqual(transcript(await readHistory(parentKey)), [first, second]);
  assert.deepEqual(transcript(await readHistory(child.key)), [first, second, childOnly]);
  assert.equal(calls.filter(call => call.method === 'sessions.create').length, 1);
  assert.deepEqual({ blocked: UI.blocked, pageErrors: UI.pageErrors, generation: UI.generation,
    deprecatedFork: UI.deprecatedFork, adminInject: UI.adminInject },
  { blocked: 0, pageErrors: 0, generation: 0, deprecatedFork: 0, adminInject: 0 });
  assert.equal(guardRejected, false);
  mark('threads-fork-and-management-verified', { exactThreadsForkAndManagement: true, source,
    realGateway: true, packagedControlUi: true, savedPrefixMessages: 2, branchOnlyMessages: 1,
    renamed: true, pinRetainedAfterReload: true, archiveReason: 'manual', mixedRosterArchivedCount: 1,
    restored: true, modelRequests: 0,
    ownedBrokerConnected: brokerConnected, officialCatalogOffline });
} catch (error) {
  if (page && forkedKey) {
    const read = calls.filter(call => childHydrationMethods.has(call.method));
    const children = read.filter(call => call.params?.sessionKey === forkedKey);
    const topology = calls.filter(call => topologyMethods.has(call.method)).slice(-24).map(call => ({
      method: call.method,
      target: call.params?.sessionKey === forkedKey || call.params?.key === forkedKey ? 'child'
        : call.params?.sessionKey === parentKey || call.params?.key === parentKey ? 'parent' : 'other',
      succeeded: call.ok === true,
      ...(call.refusal ? { refusal: call.refusal } : {}),
    }));
    mark('native-fork-browser-route', {
      ...chatRouteEvidence(page.url(), forkedKey),
      routeTransitions: forkLocations.map(url => chatRouteEvidence(url, forkedKey)),
      forkRouteError,
      sessionsRendererServed,
      topology,
      childHistorySucceeded: children.some(call => call.ok),
      childHistoryRefusals: [...new Set(children.map(call => call.refusal).filter(Boolean))],
      observedHistoryKinds: [...new Set(read.map(call => call.method))],
      rosterRead: calls.some(call => call.method === 'sessions.list' && call.ok),
    });
  }
  mark('threads-fork-stopped', { stage, gatewayError, guardRejected, guardDenials, brokerWaited, brokerConnected, gatewayFailureKind,
    officialCatalogOffline, unexpectedDnsBlocked, offlineFeedPinMismatch,
    kind: error?.code === 'ERR_ASSERTION' ? 'assertion' : error?.name === 'TimeoutError' ? 'timeout' : 'runtime',
    hello: UI.hello, pageErrors: UI.pageErrors, blocked: UI.blocked,
    createReplies: calls.filter(call => call.method === 'sessions.create').length });
  process.exitCode = 1;
} finally {
  try {
    await browser?.close();
  } finally {
    client?.stop();
    if (gateway && gateway.exitCode === null && gateway.signalCode === null) {
      const retired = once(gateway, 'exit');
      gateway.kill();
      await Promise.race([retired, delay(15_000, null, { ref: false })]);
      if (gateway.exitCode === null && gateway.signalCode === null) process.exitCode = 1;
    }
  }
}
