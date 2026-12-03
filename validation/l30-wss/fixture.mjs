import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { get } from 'node:https';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { controlHost, gatewayHost, startBrowserEgressFence, verifyBrowser } from './browser.mjs';
import { fixtureIdentities, issueNumber, repository } from './github-fixture-data.mjs';

assert.equal(process.argv.length, 5);
const release = await fs.realpath(process.argv[2]);
assert.equal(process.platform, 'win32');
assert.equal(process.arch, 'x64');
assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert.equal(process.env.RUNNER_OS, 'Windows');
assert.match(process.env.GITHUB_RUN_ID, /^[1-9][0-9]*$/u);
const runnerTemp = await fs.realpath(process.env.RUNNER_TEMP);
const hostedRoot = path.dirname(path.dirname(path.dirname(release)));
assert.equal(path.dirname(hostedRoot), runnerTemp);
assert.match(path.basename(hostedRoot), /^cc-l30-hosted-[0-9a-f]{8}$/u);
assert.equal(release, path.join(hostedRoot, 'native', 'releases', '2.0.2'));
const playwright = await fs.realpath(process.argv[3]);
const chrome = await fs.realpath(process.argv[4]);
assert.equal(playwright, process.argv[3]);
assert.equal(chrome, process.argv[4]);
assert.equal(path.basename(playwright), 'index.mjs');
assert.equal(path.basename(chrome), 'chrome.exe');
const scratch = await fs.realpath(process.cwd());
assert.match(path.basename(scratch), /^cc-github-preview-rpc-[0-9a-f]{32}$/u);
assert.equal(path.dirname(scratch), hostedRoot);
assert.equal(await fs.realpath(process.execPath), path.join(release, 'node', 'node.exe'));
for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR', 'OPENCLAW_HOME', 'OPENCLAW_STATE_DIR']) {
  assert.equal(process.env[name], scratch);
}
for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_CONFIG_DIR', 'GITHUB_CONFIG_DIR', 'NODE_OPTIONS', 'OPENCLAW_GATEWAY_URL']) {
  assert.equal(process.env[name], undefined);
}
const configPath = path.join(scratch, 'openclaw.json');
assert.equal(process.env.OPENCLAW_CONFIG_PATH, configPath);
const sha = value => createHash('sha256').update(value).digest('hex');
const manifestBytes = await fs.readFile(path.join(release, 'release-manifest.json'));
assert.equal(sha(manifestBytes), 'f3b05f504af7a1a97cdc2eb8221c57458ee74279067a46d0afc18adad09e46e7');
const manifest = JSON.parse(manifestBytes);
assert.equal(manifest.version, '2.0.2');
assert.equal(manifest.source, '5e770ac7461276369d7e21d907409c60f3382202');
assert.equal(manifest.openclaw, '2026.11.13');
const packageRoot = path.join(release, 'node_modules', 'openclaw');
const build = JSON.parse(await fs.readFile(path.join(packageRoot, 'dist', 'build-info.json'), 'utf8'));
assert.equal(build.commit, manifest.source);
assert.equal(build.version, manifest.openclaw);
const packageFiles = {
  'openclaw.mjs': 'eebed013b2713107b1ff2bda6efac3a101b639c75db73a56d748255a6d39d05a',
  'dist/plugin-sdk/gateway-runtime.js': 'cedbc7a75f8da6d33ff9867212e28385af0e9f8a9c2c47d95b091cb351c0aa15',
  'dist/process/spawn-broker/worker.js': '03105e4edb9a32530ee8b044ef0a50a6291cab6a337b8e88a61affbcbf9c6a5c',
  'dist/infra/git-operation.worker.js': 'fbbbce8ea5509690c4184f9f4edbb70950cba46d473a3647200d92a2a5c1e662',
  'dist/control-ui-CaHWz39u.mjs': '01270a042f684edb99717611295ae5ea1619e150e9eaed19d41ac06ee5dbc452',
  'dist/github-reader-identity-BN-P0Mfk.mjs': '954eb14c5d7ff971b82baddba264778942593997bd5a83e3993f4c7629c26f5d',
  'dist/github-tool-identity-BeZPny0-.mjs': '5a9d0c613ca3cddec00ad4658f90d4f3f93b911cda5cbd5cac73781ccf601047',
  'dist/github-public-api-oVU11ON0.mjs': 'bbcecbd8d79d060f114ed508fbf987787a02a2d99f079ff7dcf0d65d9af1d623',
  'dist/extensions/github/api.js': 'ab8394805551214f43becbe22272e954661bafa10ea0af58527cd18d21929eb1',
  'dist/zod-schema-BZ5x0MkX.mjs': 'c10dc44814082a24bfa7ae7ef5d57f97211b527ebd7e748c02e2bed72b3db9e7',
  'dist/validation-core-CheZGR90.mjs': 'b11dd6356b1c61da2a5c8430ea9bb385ddce93da95153274b96b1c86cb72dcc5',
};
for (const [name, digest] of Object.entries(packageFiles)) {
  const file = path.join(packageRoot, name);
  assert.equal(await fs.realpath(file), file);
  assert.equal(sha(await fs.readFile(file)), digest, name);
}

function fromPackage(name) {
  assert.ok(Object.hasOwn(packageFiles, name));
  return import(pathToFileURL(path.join(packageRoot, name)).href);
}

const mark = (event, facts = {}) => console.log(JSON.stringify({ event, ...facts }));
let stage = 'owned state setup';
let gateway;
let gatewayDrained;
let browserFence;
let admin;
let blockedAttempt = false;
let childError = false;
let spawnStatus = 'not-started';
let brokerWaited = false;
let brokerConnected = false;
let officialCatalogOffline = false;
let readinessAttempts = 0;
let lastReadiness = 'not-attempted';
const networkDenials = new Set();
const knownNetworkDenials = new Set([
  'unexpected-pipe-server', 'unexpected-listener', 'unregistered-pipe', 'unexpected-tcp-connection',
  'unexpected-pipe-client', 'invalid-broker-registration', 'different-broker-endpoint',
  'unexpected-dns-lookup',
  'github-transport-target', 'github-transport-credential', 'github-transport-verification-subject',
  'github-transport-private-item',
]);
const deniedNetworkMarker = /^CHAINCHAT_FIXTURE_NETWORK_BLOCKED ([a-z-]{1,60})$/u;
const deniedTcpPrefix = 'CHAINCHAT_WSS_TCP_DENIAL ';
let deniedTcp;
const startupTags = new Set();
const startupPatterns = [
  ['agent-roster-default', /multi-agent rosters require agents\.ownership/u],
  ['legacy-agent-default-marker', /Legacy agents\.entries default markers/u],
  ['invalid-config', /invalid config|configuration validation failed|Gateway start blocked/iu],
  ['missing-node-module', /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND/u],
  ['invalid-node-url', /ERR_INVALID_URL|ERR_UNSUPPORTED_ESM_URL_SCHEME|ERR_INVALID_FILE_URL_PATH/u],
  ['port-in-use', /EADDRINUSE|address already in use/u],
  ['permission-denied', /EACCES|EPERM|ERR_ACCESS_DENIED/u],
  ['resource-broker', /spawn broker|resource broker|broker.*not registered/u],
  ['storage', /storage failure|SQLITE_CANTOPEN|SQLITE_IOERR|SQLITE_CORRUPT/u],
];
const running = () => gateway && !childError && gateway.exitCode === null && gateway.signalCode === null;

function decodeTcpDenial(encoded) {
  if (encoded.length > 1200) return undefined;
  let data;
  try { data = JSON.parse(encoded); } catch { return undefined; }
  if (!data || !['loopback', 'official-catalog', 'github-api', 'fixture-dns-name', 'other', 'missing'].includes(data.target) ||
      !['fixture', 'https', 'http', 'other'].includes(data.port)) return undefined;
  return { target: data.target, port: data.port, undici: data.undici === true,
    fields: ['host', 'hostname', 'servername', 'port', 'path', 'lookup']
      .filter(field => Array.isArray(data.fields) && data.fields.includes(field)),
    frames: (Array.isArray(data.frames) ? data.frames : []).slice(0, 3).filter(frame => frame &&
      typeof frame.name === 'string' && /^[a-z0-9_.-]{1,96}\.(?:mjs|js)$/iu.test(frame.name) &&
      Number.isInteger(frame.line) && frame.line > 0 && frame.line < 10_000_000 &&
      Number.isInteger(frame.column) && frame.column > 0 && frame.column < 10_000_000)
      .map(({ name, line, column }) => ({ name, line, column })) };
}
const traces = async () => {
  const serialized = await fs.readFile(path.join(scratch, 'github-fixture-transport.jsonl'), 'utf8')
    .catch(error => error?.code === 'ENOENT' ? '' : Promise.reject(error));
  return serialized.trim().split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line));
};

function httpsRead(url, ca) {
  return new Promise((resolve, reject) => {
    const request = get(url, { ca, rejectUnauthorized: true, timeout: 2_000 }, response => {
      const chunks = [];
      let length = 0;
      response.on('data', chunk => {
        length += chunk.length;
        if (length > 8 * 1024 * 1024) request.destroy(new Error('Fixture HTTPS response exceeds its bound'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks) }));
    });
    request.on('timeout', () => request.destroy(new Error('Owned HTTPS response timed out')));
    request.on('error', reject);
  });
}

try {
  const host = '127.0.0.1';
  browserFence = await startBrowserEgressFence();
  const reservation = createServer().listen(0, host);
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  Object.assign(process.env, {
    CHAINCHAT_FIXTURE_SCRATCH: scratch,
    CHAINCHAT_FIXTURE_BROKER_ENTRY: path.join(packageRoot, 'dist/process/spawn-broker/worker.js'),
    CHAINCHAT_FIXTURE_BROKER_NONCE: randomBytes(16).toString('hex'),
    CHAINCHAT_FIXTURE_GATEWAY_PORT: String(port),
  });
  await import('./loopback-only.mjs');

  const workspace = path.join(scratch, 'workspace');
  await fs.mkdir(workspace);
  const hostedProfile = await fromPackage('dist/github-tool-identity-BeZPny0-.mjs');
  const { h: resolveManagedGitHubProfileDir, _: writeManagedGitHubProfileFiles } = hostedProfile;
  for (const [role, scope] of [['research', 'agent'], ['system', 'system'], ['personal', 'personal']]) {
    const { profileId, token } = fixtureIdentities[role];
    const identityDir = resolveManagedGitHubProfileDir({ profileId, agentId: role, scope });
    const relative = path.relative(scratch, identityDir).split(path.sep);
    assert.deepEqual(relative.slice(0, 2), ['credentials', 'github']);
    assert.equal(relative.at(-1), profileId);
    await writeManagedGitHubProfileFiles(identityDir, { login: `fixture-${role}`, token });
    assert.equal(await fs.realpath(identityDir), identityDir);
    assert.equal(await fs.realpath(path.join(identityDir, 'hosts.yml')), path.join(identityDir, 'hosts.yml'));
  }

  const files = ['fixture-ca.pem', 'fixture-tls.pem', 'fixture-tls.key'].map(name => path.join(scratch, name));
  for (const file of files) assert.equal(await fs.realpath(file), file);
  const [caPath, certPath, keyPath] = files;
  const [ca, certificate] = await Promise.all([fs.readFile(caPath), fs.readFile(certPath)]);
  const leaf = new X509Certificate(certificate);
  assert.equal(leaf.checkIP(host), host);
  assert.equal(leaf.checkHost(controlHost), controlHost);
  assert.equal(leaf.checkHost(gatewayHost), gatewayHost);
  assert.ok(leaf.verify(new X509Certificate(ca).publicKey));
  const endpoint = `wss://${host}:${port}`;
  const httpsOrigin = `https://${host}:${port}`;
  const token = randomBytes(32).toString('hex');
  const uiRoot = path.join(release, 'control-ui');
  assert.equal(await fs.realpath(uiRoot), uiRoot);
  const config = {
    gateway: { mode: 'local', bind: 'loopback', port, auth: { mode: 'token', token },
      tls: { enabled: true, autoGenerate: false, certPath, keyPath },
      controlUi: { enabled: true, root: uiRoot, allowedOrigins: [`https://${controlHost}:${port}`],
        github: { token: fixtureIdentities.service.token } },
      // The browser routes distinct TLS names over loopback. Require explicit pairing on that socket.
      reload: { mode: 'off' }, nodes: { pairing: { autoApproveLocal: false, sshVerify: false } } },
    agents: { ownership: 'explicit', defaults: { workspace, skipBootstrap: true, utilityModel: '' },
      entries: { main: {}, research: { tools: { github: { profileId: fixtureIdentities.research.profileId } } } } },
    plugins: { allow: ['github'], slots: { memory: 'none' }, entries: { github: { enabled: true } } },
    browser: { enabled: false }, cron: { enabled: false },
    discovery: { mdns: { mode: 'off' } }, models: { mode: 'replace', providers: {}, catalogRefresh: { enabled: false } },
    skills: { load: { watch: false } }, telemetry: { enabled: false },
    update: { checkOnStart: false, auto: { enabled: false } },
    tools: { profile: 'minimal', deny: ['*'], codeMode: false, toolSearch: false,
      github: { profileId: fixtureIdentities.system.profileId } },
    logging: { level: 'warn', consoleLevel: 'warn', file: path.join(scratch, 'gateway.log') },
  };
  stage = 'validate the authored WSS configuration against exact packaged owners';
  const { t: schema } = await fromPackage('dist/zod-schema-BZ5x0MkX.mjs');
  const { r: validateRaw } = await fromPackage('dist/validation-core-CheZGR90.mjs');
  const schemaAccepted = schema.safeParse(config).success;
  const rawAccepted = validateRaw(config, { sourceRaw: config, validateBundledChannels: true, env: {} }).ok;
  mark('packagedWssConfigValidation', { schemaAccepted, rawAccepted });
  assert.ok(schemaAccepted && rawAccepted);
  const authored = Buffer.from(JSON.stringify(config, null, 2) + '\n');
  await fs.writeFile(configPath, authored, { flag: 'wx', mode: 0o600 });
  const preload = new URL('./github-fetch-guard.mjs', import.meta.url).href;
  stage = 'start owned packaged Gateway';
  gateway = spawn(process.execPath, [path.join(packageRoot, 'openclaw.mjs'), 'gateway', 'run'], {
    cwd: scratch, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NODE_OPTIONS: '--import ' + preload, GH_TOKEN: fixtureIdentities.ambient.token },
  });
  gatewayDrained = new Promise(resolve => gateway.once('close', resolve));
  spawnStatus = 'pending';
  gateway.once('spawn', () => { spawnStatus = 'spawned'; });
  gateway.on('error', error => {
    childError = true;
    spawnStatus = error?.code === 'ENOENT' ? 'missing-executable'
      : error?.code === 'EACCES' || error?.code === 'EPERM' ? 'permission-denied' : 'spawn-error';
  });
  for (const stream of [gateway.stdout, gateway.stderr]) {
    let receiptTail = '';
    stream.on('data', bytes => {
      const lines = (receiptTail + bytes.toString('utf8')).split(/\r?\n/u);
      receiptTail = lines.pop().slice(-3000);
      for (const line of lines) {
        if (line === 'CHAINCHAT_WSS_BROKER_WAIT') brokerWaited = true;
        if (line === 'CHAINCHAT_WSS_BROKER_CONNECTED') brokerConnected = true;
        if (line === 'CHAINCHAT_WSS_CATALOG_OFFLINE') officialCatalogOffline = true;
        if (line.startsWith(deniedTcpPrefix)) deniedTcp ??= decodeTcpDenial(line.slice(deniedTcpPrefix.length));
        if (line.includes('CHAINCHAT_FIXTURE_NETWORK_BLOCKED')) {
          const denial = deniedNetworkMarker.exec(line.trim())?.[1];
          blockedAttempt = true;
          networkDenials.add(knownNetworkDenials.has(denial) ? denial : 'unclassified-marker');
        }
        if (stage !== 'start owned packaged Gateway') continue;
        for (const [label, pattern] of startupPatterns) {
          if (pattern.test(line)) startupTags.add(label);
        }
      }
    });
  }
  const deadline = Date.now() + 95_000;
  let ready = false;
  while (!ready && Date.now() < deadline) {
    assert.ok(running() && !blockedAttempt, 'The owned Gateway stopped or hit its isolation boundary');
    readinessAttempts += 1;
    ready = await httpsRead(httpsOrigin + '/readyz', ca).then(response => {
      lastReadiness = response.status === 200 ? 'ready' : response.status === 503 ? 'not-ready' : 'unexpected-status';
      return response.status === 200;
    }).catch(error => {
      lastReadiness = error?.code === 'ECONNREFUSED' ? 'connection-refused'
        : error?.code === 'ERR_TLS_CERT_ALTNAME_INVALID' ? 'certificate-name'
        : ['SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
          'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED'].includes(error?.code) ? 'certificate-chain'
          : 'other-transport-error';
      return false;
    });
    if (!ready) await delay(100);
  }
  assert.ok(ready, 'The owned Gateway did not become ready');
  mark('packaged Gateway ready');

  stage = 'verify served immutable Control UI entry';
  const html = await fs.readFile(path.join(uiRoot, 'index.html'));
  assert.equal(sha(html), manifest.files['control-ui/index.html']);
  const mainAsset = /<script[^>]+src="\.?\/(assets\/[^"/]+\.js)"/u.exec(html.toString('utf8'))?.[1];
  assert.ok(mainAsset);
  const served = await httpsRead(httpsOrigin + '/' + mainAsset, ca);
  assert.equal(served.status, 200);
  assert.equal(sha(served.body), manifest.files['control-ui/' + mainAsset]);

  stage = 'seed only disposable saved Chat through the pinned admin socket';
  const { GatewayClient } = await fromPackage('dist/plugin-sdk/gateway-runtime.js');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  let resolveAdmin;
  let rejectAdmin;
  const admitted = new Promise((resolve, reject) => { resolveAdmin = resolve; rejectAdmin = reject; });
  admin = new GatewayClient({
    url: endpoint, deviceAuthScope: endpoint, tlsFingerprint: leaf.fingerprint256, token,
    // Native backend calls authenticate by the pinned local TLS endpoint and shared token.
    role: 'operator', clientName: 'gateway-client', mode: 'backend', sharedStateMode: 'read-only',
    scopes: ['operator.admin', 'operator.read', 'operator.write'],
    deviceIdentity: {
      deviceId: sha(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)),
      publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
      privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    },
    onHelloOk: resolveAdmin, onConnectError: rejectAdmin,
  });
  admin.start();
  await Promise.race([admitted, delay(15_000, undefined, { ref: false }).then(() => {
    throw new Error('Pinned owner did not authenticate');
  })]);
  assert.equal((await admin.request('system.info')).pid, gateway.pid);
  const references = [];
  for (const [agent, identity] of [['research', 'research'], ['main', 'system']]) {
    const stem = 'fixture-remote-wss-github-preview';
    const key = 'agent:' + agent + ':' + stem;
    const session = await admin.request('sessions.create', { agentId: agent, key, label: 'Synthetic remote preview' });
    assert.equal(session.key, key);
    const url = 'https://github.com/' + repository + '/issues/' + issueNumber + '?view=fixture#issuecomment-8121';
    const seeded = await admin.request('chat.inject', { sessionKey: key, message: 'Synthetic public issue ' + url });
    assert.ok(seeded.ok && seeded.messageId);
    references.push({ pathname: '/chat/' + agent + '/' + stem, agent,
      url, title: 'Synthetic ' + identity + ' issue preview' });
  }
  const chromeEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(?:SystemRoot|SYSTEMDRIVE|WINDIR|COMSPEC|PATH|PATHEXT|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|CI|NO_COLOR)$/iu.test(name)));
  const proof = await verifyBrowser({ port, certificate, token, admin, browserFence, playwright, chrome, chromeEnv,
    references, manifestFiles: manifest.files, stage: value => { stage = value; }, mark });
  stage = 'validate admitted identity, exact provider trace and unchanged configuration';
  const calls = await traces();
  for (const role of ['research', 'system']) {
    assert.deepEqual(calls.filter(call => call.role === role).map(call => call.operation),
      ['account', 'public-repository', 'public-issue', 'public-repository']);
  }
  assert.equal(calls.length, 8);
  assert.deepEqual(await fs.readFile(configPath), authored);
  assert.ok(!blockedAttempt, 'Outside-fixture provider or network traffic was rejected');
  mark('exactInstalledRemoteBrowserGithubPreview', { source: manifest.source, version: manifest.version,
    configuredRemoteWssOverLoopback: true, verifiedPackageFiles: Object.keys(packageFiles).length,
    brokerWaited, brokerConnected, officialCatalogOffline,
    transportRequests: calls.length, actualExternalNetwork: false, tokenInRpcOutput: false, ...proof });
} catch (error) {
  if (gatewayDrained && !running()) await Promise.race([gatewayDrained, delay(650)]);
  const gatewayExit = !gateway ? 'not-started' : gateway.signalCode ? 'signaled'
    : gateway.exitCode === null ? 'running' : gateway.exitCode === 0 ? 'zero' : 'nonzero';
  mark('github preview fixture failed', { stage, blockedAttempt,
    gatewayRefused: typeof error?.gatewayCode === 'string', assertion: error?.name === 'AssertionError',
    spawnStatus, gatewayExit, brokerWaited, brokerConnected, officialCatalogOffline, startupTags: [...startupTags].sort(),
    networkDenials: [...networkDenials].sort(), deniedTcp, readinessAttempts, lastReadiness });
  process.exitCode = 1;
} finally {
  const cleanup = await Promise.allSettled([admin?.stop(), browserFence?.close()]);
  if (cleanup.some(result => result.status === 'rejected')) process.exitCode = 1;
  if (running()) {
    const exited = new Promise(resolve => gateway.once('exit', resolve));
    gateway.kill('SIGTERM');
    await Promise.race([exited, delay(5_000)]);
  }
  if (running()) {
    gateway.kill('SIGKILL');
    process.exitCode = 1;
  }
}
