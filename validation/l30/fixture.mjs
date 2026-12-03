import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { fixtureIdentities, issueNumber, privateIssueNumber, privateRepository, repository } from './github-fixture-data.mjs';

assert.equal(process.argv.length, 4);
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
const mode = process.argv[3];
assert.ok(['managed', 'service'].includes(mode));
const scratch = await fs.realpath(process.cwd());
assert.match(path.basename(scratch), /^cc-github-preview-rpc-[0-9a-f]{32}$/u);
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
let blockedAttempt = false;
let childError = false;
let spawnStatus = 'not-started';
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
const traces = async () => {
  const serialized = await fs.readFile(path.join(scratch, 'github-fixture-transport.jsonl'), 'utf8')
    .catch(error => error?.code === 'ENOENT' ? '' : Promise.reject(error));
  return serialized.trim().split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line));
};

try {
  const host = '127.0.0.1';
  const reservation = createServer().listen(0, host);
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  Object.assign(process.env, {
    CHAINCHAT_FIXTURE_SCRATCH: scratch,
    CHAINCHAT_FIXTURE_BROKER_ENTRY: path.join(packageRoot, 'dist/process/spawn-broker/worker.js'),
    CHAINCHAT_FIXTURE_GATEWAY_PORT: String(port),
  });
  await import('./loopback-only.mjs');

  const workspace = path.join(scratch, 'workspace');
  await fs.mkdir(workspace);
  const hostedProfile = await fromPackage('dist/github-tool-identity-BeZPny0-.mjs');
  const { h: resolveManagedGitHubProfileDir, _: writeManagedGitHubProfileFiles } = hostedProfile;
  const fakeProfiles = mode === 'managed'
    ? [['research', 'agent'], ['system', 'system'], ['denied', 'agent'], ['personal', 'personal']]
    : [['personal', 'personal']];
  for (const [role, scope] of fakeProfiles) {
    const { profileId, token } = fixtureIdentities[role];
    const identityDir = resolveManagedGitHubProfileDir({ profileId, agentId: role, scope });
    const relative = path.relative(scratch, identityDir).split(path.sep);
    assert.deepEqual(relative.slice(0, 2), ['credentials', 'github']);
    assert.equal(relative.at(-1), profileId);
    await writeManagedGitHubProfileFiles(identityDir, { login: `fixture-${role}`, token });
    assert.equal(await fs.realpath(identityDir), identityDir);
    assert.equal(await fs.realpath(path.join(identityDir, 'hosts.yml')), path.join(identityDir, 'hosts.yml'));
  }

  const endpoint = `ws://${host}:${port}`;
  const token = randomBytes(32).toString('hex');
  const agentOverride = role => ({ tools: { github: { profileId: fixtureIdentities[role].profileId } } });
  const config = {
    gateway: { mode: 'local', bind: 'loopback', port, auth: { mode: 'token', token },
      controlUi: { enabled: false, github: { token: fixtureIdentities.service.token } },
      reload: { mode: 'off' }, nodes: { pairing: { autoApproveLocal: true, sshVerify: false } } },
    agents: { defaults: { workspace, skipBootstrap: true, utilityModel: '' },
      ...(mode === 'managed' ? { ownership: 'explicit' } : {}),
      entries: mode === 'managed'
        ? { main: {}, research: agentOverride('research'), denied: agentOverride('denied') }
        : { main: {} } },
    plugins: { enabled: false }, browser: { enabled: false }, cron: { enabled: false },
    discovery: { mdns: { mode: 'off' } }, models: { catalogRefresh: { enabled: false } },
    skills: { load: { watch: false } }, telemetry: { enabled: false },
    update: { checkOnStart: false, auto: { enabled: false } },
    tools: { profile: 'minimal', deny: ['*'],
      ...(mode === 'managed' ? { github: { profileId: fixtureIdentities.system.profileId } } : {}) },
    logging: { level: 'warn', consoleLevel: 'warn', file: path.join(scratch, 'gateway.log') },
  };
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
      receiptTail = (receiptTail + bytes.toString('utf8')).slice(-3000);
      blockedAttempt ||= receiptTail.includes('CHAINCHAT_FIXTURE_NETWORK_BLOCKED');
      if (stage !== 'start owned packaged Gateway') return;
      for (const [label, pattern] of startupPatterns) {
        if (pattern.test(receiptTail)) startupTags.add(label);
      }
    });
  }
  const deadline = Date.now() + 95_000;
  let ready = false;
  while (!ready && Date.now() < deadline) {
    assert.ok(running() && !blockedAttempt, 'The owned Gateway stopped or hit its isolation boundary');
    ready = await fetch(`http://${host}:${port}/readyz`, { redirect: 'error', signal: AbortSignal.timeout(600) })
      .then(response => response.ok).catch(() => false);
    if (!ready) await delay(100);
  }
  assert.ok(ready, 'The owned Gateway did not become ready');
  mark('packaged Gateway ready');

  stage = 'authenticate configured remote client over owned loopback';
  const { callGatewayFromCli } = await fromPackage('dist/plugin-sdk/gateway-runtime.js');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const deviceIdentity = {
    deviceId: sha(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
  const remoteConfig = { gateway: { mode: 'remote', remote: { url: endpoint, token, transport: 'direct' } } };
  const rpc = (method, params = {}) => callGatewayFromCli(method,
    { config: remoteConfig, expectUrl: endpoint, json: true, timeout: '12000' }, params,
    { deviceIdentity, clientName: 'cli', mode: 'backend', scopes: ['operator.read'],
      sharedStateMode: 'read-only', useStoredDeviceAuth: false, progress: false });
  assert.equal((await rpc('system.info')).pid, gateway.pid,
    'The configured remote route did not reach its owned Gateway');
  const [owner, repo] = repository.split('/');
  const preview = (agentId, overrides = {}) => rpc('controlUi.githubPreview', {
    agentId, owner, repo, number: issueNumber, kind: 'issue', ...overrides,
  });
  function assertPreview(payload, role) {
    assert.equal(payload.title, `Synthetic ${role} issue preview`);
    const serialized = JSON.stringify(payload);
    for (const identity of Object.values(fixtureIdentities)) {
      assert.ok(!serialized.includes(identity.token), 'A synthetic token crossed the read RPC');
    }
  }

  if (mode === 'managed') {
    stage = 'compare credential-backed configured agent and system metadata';
    const offset = (await traces()).length;
    assertPreview(await preview('research'), 'research');
    assertPreview(await preview('main'), 'system');
    const fetches = (await traces()).slice(offset);
    for (const role of ['research', 'system']) {
      for (const operation of ['account', 'public-repository', 'public-issue']) {
        assert.ok(fetches.some(entry => entry.role === role && entry.operation === operation), `${role} ${operation}`);
      }
    }
    assert.ok(fetches.every(entry => ['research', 'system'].includes(entry.role)));
    const beforeCache = await traces();
    assertPreview(await preview('research'), 'research');
    assert.deepEqual(await traces(), beforeCache);

    stage = 'refuse a rejected managed credential instead of switching account';
    const beforeDenied = (await traces()).length;
    await assert.rejects(preview('denied'), error => error?.gatewayCode === 'UNAVAILABLE');
    assert.deepEqual((await traces()).slice(beforeDenied), [{ role: 'denied', operation: 'account' }]);

    stage = 'refuse authenticated private repository before reading its issue';
    const beforePrivate = (await traces()).length;
    await assert.rejects(preview('research', { repo: privateRepository.split('/')[1], number: privateIssueNumber }),
      error => error?.gatewayCode === 'UNAVAILABLE');
    assert.deepEqual((await traces()).slice(beforePrivate), [{ role: 'research', operation: 'private-repository' }]);
  } else {
    stage = 'use explicit preview-service fallback with no managed selection';
    const offset = (await traces()).length;
    assertPreview(await preview('main'), 'service');
    const fetches = (await traces()).slice(offset);
    // A credentialed preview verifies both the requested repository and the returned issue's repository.
    assert.deepEqual(fetches.map(entry => entry.operation), ['public-repository', 'public-issue', 'public-repository']);
    assert.ok(fetches.every(entry => entry.role === 'service'));
  }

  assert.deepEqual(await fs.readFile(configPath), authored);
  assert.ok(!blockedAttempt, 'Outside-fixture provider or network traffic was rejected');
  mark('exactInstalledGithubPreviewRpc', { source: manifest.source, version: manifest.version, mode,
    configuredRemoteOverLoopback: true, verifiedPackageFiles: Object.keys(packageFiles).length,
    transportRequests: (await traces()).length, actualExternalNetwork: false, tokenInRpcOutput: false });
} catch (error) {
  if (gatewayDrained && !running()) await Promise.race([gatewayDrained, delay(650)]);
  const gatewayExit = !gateway ? 'not-started' : gateway.signalCode ? 'signaled'
    : gateway.exitCode === null ? 'running' : gateway.exitCode === 0 ? 'zero' : 'nonzero';
  mark('github preview fixture failed', { stage, blockedAttempt,
    gatewayRefused: typeof error?.gatewayCode === 'string', assertion: error?.name === 'AssertionError',
    spawnStatus, gatewayExit, startupTags: [...startupTags].sort() });
  process.exitCode = 1;
} finally {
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
