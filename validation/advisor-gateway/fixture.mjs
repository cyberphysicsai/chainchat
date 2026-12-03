import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createAdvisorPeer } from './provider.mjs';
import { checkAdvisor } from './scenario.mjs';

const version = '2.0.3';
const source = '16ad011211f3f058afc3ee740d2606f60cebf378';
const openclaw = '2026.11.13';
const [releaseArg, pinsArg] = process.argv.slice(2);
assert.equal(process.argv.length, 4);
assert.equal(process.platform, 'win32');
const [release, pinsFile, scratch] = await Promise.all([releaseArg, pinsArg, process.cwd()].map((item) => fs.realpath(item)));
assert.match(path.basename(scratch), /^cc-advisor-gateway-[0-9a-f]{32}$/u);
for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR']) {
  assert.equal(process.env[key], scratch, 'Only the owned disposable profile may be visible');
}
assert.deepEqual(await fs.readdir(scratch), []);
assert.equal(await fs.realpath(process.execPath), path.join(release, 'node', 'node.exe'));
const runtime = path.join(release, 'node_modules', 'openclaw');
const cli = path.join(runtime, 'openclaw.mjs');
const sdk = path.join(runtime, 'dist', 'plugin-sdk', 'gateway-runtime.js');
const broker = path.join(runtime, 'dist', 'process', 'spawn-broker', 'worker.js');
const manifestFile = path.join(release, 'release-manifest.json');
const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));
const pins = await readJson(pinsFile);
assert.equal(pinsFile, path.join(path.dirname(path.dirname(path.dirname(release))), 'packaged-runtime-pins.json'));
assert.equal(pins.source, source);
assert.equal(pins.tree, 'db7da1c3dd5b07479b31a34e7659d5d73b9dc13f');
assert.equal(pins.openclaw, openclaw);
assert.equal(pins.buildRun, 47156472256);
assert.equal(pins.buildHead, 'b08b1f093417b6c818c66f5d62fa1d410201d589');
assert.ok(Number.isSafeInteger(pins.artifactId) && pins.artifactId > 0);
for (const hash of [pins.installerSha256, pins.artifactZipSha256, pins.payloadSha256, pins.manifestSha256]) {
  assert.match(hash, /^[a-f0-9]{64}$/u);
}

async function check(file, hash) {
  assert.equal(await fs.realpath(file), file, 'A pinned package member was redirected');
  assert.match(hash ?? '', /^[a-f0-9]{64}$/u);
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  assert.ok(digest.digest('hex') === hash, 'A pinned package member changed');
}
await check(manifestFile, pins.releaseManifestSha256);
const manifest = await readJson(manifestFile);
const build = await readJson(path.join(runtime, 'dist', 'build-info.json'));
assert.equal(manifest.source, source);
assert.equal(manifest.version, version);
assert.equal(manifest.openclaw, openclaw);
assert.equal(manifest.forkRuntime.source, source);
assert.equal(build.commit, source);
assert.equal(build.version, openclaw);
await check(path.join(release, 'openclaw-fork.tgz'), pins.desktopForkSha256);
for (const member of [
  'openclaw.mjs', 'dist/build-info.json', 'dist/plugin-sdk/gateway-runtime.js',
  'dist/extensions/advisor/index.js', 'dist/extensions/advisor/openclaw.plugin.json',
  'dist/process/spawn-broker/worker.js', 'dist/resource-client-DY7p-12y.mjs',
  'dist/worker-native-lifecycle-BGULPPz3.mjs',
]) {
  await check(path.join(runtime, member), pins.members['package/' + member]);
}
const declaration = await readJson(path.join(runtime, 'dist', 'extensions', 'advisor', 'openclaw.plugin.json'));
assert.equal(declaration.id, 'advisor');
assert.equal(declaration.enabledByDefault, false);

const gatewayKey = randomUUID();
const apiKey = randomUUID();
const agentId = 'advisor-fixture';
const providerId = 'advisor-loopback';
const selectedModel = 'advisor-selected';
const defaultModel = 'advisor-fallback-canary';
const modelRef = (id) => providerId + '/' + id;
const workspace = path.join(scratch, 'workspace');
const state = path.join(scratch, 'state');
const configPath = path.join(state, 'openclaw.json');
const events = [];
const milestones = new Set();
const diagnostics = new Set();
const refusals = new Set();
let gateway, client, peer, stockBroker = false, brokerWait = false, gatewayFault = false;
let stage = 'initialize';

function mark(value) {
  stage = value;
  console.log(JSON.stringify({ advisorGatewayStage: value }));
}
function logLine(line) {
  if (line.length > 2048) return;
  if (line === 'ADVISOR_OWNED_BROKER_CONNECTED') stockBroker = true;
  if (line === 'ADVISOR_OWNED_BROKER_WAIT') brokerWait = true;
  const blocked = /^ADVISOR_FIXTURE_REFUSAL (unowned-broker-listener|unowned-tcp-listener|unowned-broker-client|invalid-broker-registration|unregistered-broker|unowned-tcp-destination|unowned-dns-destination|unowned-datagram)$/u.exec(line);
  if (blocked) refusals.add(blocked[1]);
  const key = 'agent:' + agentId + ':advisor-gateway-';
  const clean = line.replace(/\x1B\[[0-9;]*m/gu, '');
  for (const [kind, prefix] of [
    ['steered', 'advisor: steered active run for session '],
    ['queued', 'advisor: queued next-turn correction for session '],
  ]) {
    for (const name of ['active', 'late']) {
      if (clean.endsWith(prefix + key + name)) milestones.add(kind + ':' + key + name);
    }
  }
  for (const [kind, expression] of [
    ['configuration', /invalid config|configuration is invalid|unknown configuration/iu],
    ['broker-lifecycle', /spawn broker readiness deadline exceeded|native resource attachment/iu],
    ['plugin-load', /failed to load plugin|plugin file .*could not be loaded/iu],
    ['advisor-fork', /advisor: (?:review failed|review skipped|review returned no decision)/iu],
    ['advisor-delivery', /advisor: (?:correction not delivered|next-turn correction not delivered)/iu],
    ['memory', /heap out of memory|allocation failed/iu],
    ['bind', /EADDRINUSE|listen EACCES|failed to bind/iu],
  ]) if (expression.test(clean)) diagnostics.add(kind);
}
function monitorStream(stream) {
  stream.setEncoding('utf8');
  let pending = '';
  stream.on('data', (chunk) => {
    const lines = (pending + chunk).split(/\r?\n/u);
    pending = lines.pop().slice(-2048);
    for (const line of lines) logLine(line);
  });
  stream.on('end', () => logLine(pending));
}
async function waitFor(predicate, label, timeout = 45_000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    assert.ok(refusals.size === 0 && !gatewayFault && (!gateway || gateway.exitCode === null),
      'Owned Gateway became unavailable');
    const value = await predicate();
    if (value) return value;
    await delay(95);
  }
  throw new Error('Timed out waiting for ' + label);
}
function device() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    deviceId: createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)).digest('hex'),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

try {
  await Promise.all([workspace, state].map((folder) => fs.mkdir(folder, { mode: 0o700 })));
  const noteSet = { alpha: 'obsidian-amber-a17', beta: 'saffron-harbor-b28', gamma: 'lilac-peridot-c39' };
  const notes = Object.fromEntries(Object.entries(noteSet).map(([name, value]) => [
    name, { file: path.join(workspace, name + '.txt'), value },
  ]));
  for (const { file, value } of Object.values(notes)) await fs.writeFile(file, value + '\n', { flag: 'wx' });
  peer = createAdvisorPeer({ selectedModel, defaultModel, key: apiKey, gatewayKey, notes });
  const textPeer = await peer.start();
  const claim = createServer().listen(0, '127.0.0.1');
  await once(claim, 'listening');
  const port = claim.address().port;
  await new Promise((resolve, reject) => claim.close((error) => error ? reject(error) : resolve()));
  const origin = 'http://127.0.0.1:' + port;
  const endpoint = 'ws://127.0.0.1:' + port;
  const config = {
    gateway: { mode: 'local', bind: 'loopback', port, auth: { mode: 'token', token: gatewayKey },
      controlUi: { enabled: false }, nodes: { pairing: { autoApproveLocal: true, sshVerify: false } } },
    logging: { consoleLevel: 'info', level: 'silent' },
    update: { checkOnStart: false, auto: { enabled: false } }, telemetry: { enabled: false },
    discovery: { mdns: { mode: 'off' } }, browser: { enabled: false }, cron: { enabled: false },
    agents: { ownership: 'explicit',
      defaults: { skipBootstrap: true, utilityModel: '', systemAgent: { agentId },
        model: { primary: modelRef(defaultModel), fallbacks: [] } },
      entries: { [agentId]: { workspace } } },
    plugins: { allow: ['advisor', 'openai'], slots: { memory: 'none' }, entries: {
      advisor: { enabled: true, hooks: { allowConversationAccess: true, allowPromptModification: true },
        config: { everyToolCalls: 2, everyMinutes: 0, reviewInstructions: 'Return a short harmless fixture reminder.' } },
      openai: { enabled: true },
    } },
    tools: { profile: 'minimal', alsoAllow: ['read'],
      deny: ['exec', 'process', 'write', 'edit', 'apply_patch', 'browser'],
      exec: { security: 'deny', ask: 'always' }, fs: { workspaceOnly: true }, codeMode: false, toolSearch: false },
    skills: { load: { watch: false } },
    models: { mode: 'replace', catalogRefresh: { enabled: false }, providers: {
      [providerId]: { api: 'openai-completions', baseUrl: textPeer.baseUrl, apiKey,
        request: { allowPrivateNetwork: true },
        models: [defaultModel, selectedModel].map((id) => ({
          id, name: id, input: ['text'], contextWindow: 65_536, maxTokens: 1024,
        })) },
    } },
  };
  await fs.writeFile(configPath, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
  const scoped = {
    OPENCLAW_HOME: scratch, OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: configPath,
    OPENCLAW_NO_RESPAWN: '1', OPENCLAW_NO_AUTO_UPDATE: '1', OPENCLAW_SKIP_CHANNELS: '1',
    OPENCLAW_SKIP_CRON: '1', OPENCLAW_SKIP_DISCOVERY: '1', OPENCLAW_SKIP_CANVAS_HOST: '1',
    OPENCLAW_SERVICE_REPAIR_POLICY: 'external', OPENCLAW_SUPERVISOR_MODE: 'external',
    CHAINCHAT_FIXTURE_SCRATCH: scratch, CHAINCHAT_FIXTURE_BROKER_ENTRY: broker,
    CHAINCHAT_FIXTURE_BROKER_NONCE: randomUUID().replaceAll('-', ''), CHAINCHAT_FIXTURE_PINS: pinsFile,
    CHAINCHAT_FIXTURE_GATEWAY_PORT: String(port), CHAINCHAT_FIXTURE_ADVISOR_PEER_PORT: String(textPeer.port),
  };
  Object.assign(process.env, scoped);
  const guard = new URL('./loopback.mjs', import.meta.url).href;
  await import(guard);
  mark('stock-gateway-startup');
  const allowedEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:SystemRoot|SystemDrive|WINDIR|COMSPEC|PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|NO_COLOR|CI|NODE_DISABLE_COMPILE_CACHE)$/iu.test(key)));
  gateway = spawn(process.execPath, [cli, 'gateway', 'run'], {
    cwd: scratch,
    env: { ...allowedEnv, ...scoped, NODE_OPTIONS: '--max-old-space-size=800 --import=' + guard },
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  gateway.on('error', () => { gatewayFault = true; });
  for (const stream of [gateway.stdout, gateway.stderr]) monitorStream(stream);
  await waitFor(() => fetch(origin + '/readyz', { redirect: 'error', signal: AbortSignal.timeout(600) })
    .then((reply) => reply.ok, () => false), 'stock Gateway readiness', 120_000);

  mark('stock-gateway-authentication');
  const { GatewayClient } = await import(pathToFileURL(sdk).href);
  let ready;
  client = new GatewayClient({
    url: endpoint, deviceAuthScope: endpoint, token: gatewayKey, role: 'operator',
    clientName: 'cli', mode: 'backend', sharedStateMode: 'read-only',
    scopes: ['operator.read', 'operator.write', 'operator.admin', 'operator.pairing'], deviceIdentity: device(),
    onHelloOk: (value) => { ready = value; },
    onConnectError: () => { gatewayFault = true; },
    onEvent: (event) => {
      if (event.event !== 'chat') return;
      if (events.length >= 750) {
        diagnostics.add('event-cap');
        gatewayFault = true;
        return;
      }
      events.push(event);
    },
  });
  client.start();
  await waitFor(() => ready?.auth?.scopes?.includes('operator.admin'), 'owned operator');
  const rpc = (method, params) => client.request(method, params, { timeoutMs: 30_000 });
  const proof = await checkAdvisor({
    rpc, peer, agentId, selectedRef: modelRef(selectedModel), mark,
    waitEvent: (condition) => waitFor(() => events.find(condition), 'correlated terminal chat event'),
    waitAdvisor: (condition, key) => waitFor(() => milestones.has(condition + ':' + key), 'native Advisor ' + condition),
  });
  assert.deepEqual((await fs.readdir(workspace)).sort(), ['alpha.txt', 'beta.txt', 'gamma.txt']);
  for (const { file, value } of Object.values(notes)) {
    assert.equal(await fs.realpath(file), file);
    assert.equal(await fs.readFile(file, 'utf8'), value + '\n');
  }
  assert.equal(refusals.size, 0);
  console.log(JSON.stringify({ packagedAdvisorGatewayPass: true, source, openclaw,
    managedSkillEnforcement: false, nativeCompatibilityMode: true, stockBrokerConnected: stockBroker, brokerWait,
    sourceWorkspacePreserved: true, ...proof }));
} catch (failure) {
  console.error(JSON.stringify({ advisorGatewayStopped: true, stage, gatewayFault, stockBroker, brokerWait,
    wireBoundary: [
      'provider-route', 'provider-auth', 'provider-credential-isolation', 'session-selected-model',
      'provider-transcript-shape', 'unclassified-provider-work', 'unsupported-provider-tool-schema',
      'unexpected-action-schema', 'unexpected-provider-call-count', 'unexpected-review-owner',
      'fork-provider-tools-not-disabled', 'fork-replayed-different-tool-schemas',
      'workspace-read-not-exposed', 'review-read-result-missing', 'parent-read-result-missing',
    ].find((value) => value === failure?.advisorBoundary),
    readWireShape: failure?.advisorReadShape,
    reason: failure?.code === 'ERR_ASSERTION' ? 'assertion'
      : typeof failure?.message === 'string' && failure.message.startsWith('Timed out waiting for ') ? 'timeout'
      : 'runtime',
    diagnostics: [...diagnostics], refusedBoundaries: [...refusals] }));
  process.exitCode = 1;
} finally {
  if (client) await client.stopAndWait({ timeoutMs: 1500 }).catch(() => {});
  if (peer) await peer.close();
  if (gateway && gateway.exitCode === null && gateway.signalCode === null) {
    const ended = once(gateway, 'exit');
    gateway.kill();
    await Promise.race([ended, delay(4500, undefined, { ref: false })]).catch(() => {});
    if (gateway.exitCode === null && gateway.signalCode === null) process.exitCode = 1;
  }
}
