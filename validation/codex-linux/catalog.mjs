import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SOURCE = '823e60fcb418a5edbb139d0f3b54ae087a865ac4';
const readJSON = async (filename) => JSON.parse(await fs.readFile(filename, 'utf8'));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const emit = (payload) => process.stdout.write(JSON.stringify(payload) + '\n');
const canonicalEnv = (env) => Object.fromEntries(
  Object.entries(env),
);
async function hashFile(filename) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}
const samePath = async (actual, expected) => {
  assert.equal(await fs.realpath(actual), expected);
};

async function capabilities(pid) {
  const status = await fs.readFile(`/proc/${pid}/status`, 'utf8');
  for (const key of ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb']) assert.match(status, new RegExp(`^${key}:\\s+0+$`, 'm'));
  assert.match(status, /^NoNewPrivs:\s+1$/m);
  const uidMatch = status.match(/^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/m);
  assert.ok(uidMatch?.slice(1).every((value) => Number(value) === process.getuid()));
}

function observeParentPermissionDenials(root, getStage) {
  const channels = ['fs', 'child', 'worker', 'net', 'inspector', 'wasi', 'addon', 'ffi', 'openssl-store'];
  const scopes = new Set(['FileSystem', 'FileSystemRead', 'FileSystemWrite', 'ChildProcess', 'WorkerThreads',
    'Net', 'Inspector', 'WASI', 'Addon', 'FFI', 'OpenSSLStore']);
  const counters = new Map();
  let dropped = 0;
  const receivers = channels.map((kind) => {
    const observer = channel(`node:permission-model:${kind}`);
    const capture = (event) => {
      if (event?.drop === true) return;
      const scope = scopes.has(event?.permission) ? event.permission : 'other';
      const location = typeof event?.resource === 'string' ? event.resource : '';
      const resource = location === '/etc/machine-id' ? 'machine-id' : location === '/etc/passwd' ? 'passwd' :
        location === '/etc/codex/requirements.toml' ? 'codex-requirements' :
        location === '/etc/codex/managed_config.toml' ? 'codex-legacy-managed' :
        location === '/etc/shells' ? 'shells' : location === '/etc/group' ? 'group' :
        location === '/etc/os-release' ? 'os-release' : location.startsWith(`${root}/state/`) ? 'fixture-state' :
        location.startsWith(`${root}/probe/`) ? 'fixture-probe' : location.startsWith(`${root}/install/`) ? 'installed-runtime' :
        location.startsWith('/proc/') ? 'private-proc' : location.startsWith('/tmp/') ? 'private-tmp' :
        location.startsWith('/run/') ? 'private-runtime' : location.startsWith('/dev/') ? 'private-device' :
        location.startsWith('/sys/') ? 'system-kernel' : location.startsWith('/etc/') ? 'system-config' :
        location.startsWith('/usr/') ? 'system-usr' : location ? 'other' : 'none';
      let caller = 'other';
      if (kind === 'fs') {
        const frames = new Error().stack ?? '';
        if (/probeMachineIdentity|current-machine-identity/u.test(frames)) caller = 'machine-identity-probe';
        else if (/readCodexRequirementsToml/u.test(frames)) caller = 'codex-policy';
        else if (/getHostAccountName|host-account-name/u.test(frames)) caller = 'host-account-probe';
        else if (/preparePrivateStoreFileSync|createPrivateStoreDirectorySync|private-store-file/u.test(frames)) caller = 'private-state-file';
        else if (/openClawStateWorker|sqlite-worker-broker|openclaw-state-db|sqlite-database-admission/u.test(frames)) caller = 'state-open';
      }
      const key = `${getStage()}/${kind}/${scope}/${resource}/${caller}`;
      if (counters.size === 16 && !counters.has(key)) {
        dropped = Math.min(dropped + 1, 256);
      } else {
        counters.set(key, Math.min((counters.get(key) ?? 0) + 1, 256));
      }
    };
    observer.subscribe(capture);
    return { observer, capture };
  });
  return () => {
    for (const { observer, capture } of receivers) observer.unsubscribe(capture);
    return { classifiedDenials: Object.fromEntries(counters), dropped };
  };
}

function failureFacts(error) {
  const codes = new Set(['ERR_ACCESS_DENIED', 'ERR_MODULE_NOT_FOUND', 'ERR_WORKER_INIT_FAILED', 'ERR_WORKER_PATH',
    'ERR_SQLITE_ERROR', 'EACCES', 'EPERM', 'ENOENT', 'EAFNOSUPPORT', 'ECONNREFUSED', 'ENETUNREACH',
    'PLUGIN_STATE_SQLITE_UNAVAILABLE', 'PLUGIN_STATE_OPEN_FAILED', 'PLUGIN_STATE_WRITE_FAILED',
    'PLUGIN_STATE_READ_FAILED', 'PLUGIN_STATE_CORRUPT', 'PLUGIN_STATE_LIMIT_EXCEEDED', 'PLUGIN_STATE_INVALID_INPUT']);
  const names = new Set(['Error', 'TypeError', 'ReferenceError', 'AssertionError', 'ProcessInspectionError', 'PluginStateStoreError']);
  const permissions = new Set(['Net', 'FileSystemRead', 'FileSystemWrite', 'WorkerThreads', 'ChildProcess',
    'Addon', 'WASI', 'FFI', 'Inspector', 'OpenSSLStore']);
  const result = [];
  for (let current = error; current && result.length < 3; current = current.cause) {
    const message = typeof current.message === 'string' ? current.message : '';
    const resource = typeof current.resource === 'string' ? current.resource : '';
    const resourceScope = /\/oc-br-[0-9a-f]{32}\/resource\.sock$/u.test(resource) ? 'native-resource-socket' :
      resource.startsWith('/proc/') ? 'private-proc' :
      resource.startsWith('/opt/') ? 'fixture-opt' : resource.startsWith('/usr/') ? 'system-usr' :
      resource.startsWith('/dev/') ? 'private-device' : resource.startsWith('/tmp/') ? 'private-temp' : 'unclassified';
    const kind = /Cannot inspect Codex processes/u.test(message) ? 'process-inspection' :
      /Cannot register the Codex child/u.test(message) ? 'process-registration' : /sqlite|state store/iu.test(message) ? 'state-store' :
      /worker|broker/iu.test(message) ? 'worker' : /permission|access denied/iu.test(message) ? 'permission' : 'unclassified';
    const stack = typeof current.stack === 'string' ? current.stack : '';
    result.push({ name: names.has(current.name) ? current.name : 'other',
      code: codes.has(current.code) ? current.code : null,
      permission: permissions.has(current.permission) ? current.permission : null,
      operation: ['load-sqlite', 'open', 'ensure-schema', 'register', 'entries', 'delete', 'probe'].includes(current.operation)
        ? current.operation : null,
      nativeBrokerFrame: /(?:resource-(?:server|client|socket)|spawn-broker|PipeWrap|createBrokerResourceSocket)/u.test(stack),
      requestsNodeNetFlag: message.includes('--allow-net'),
      inspection: ['deadline', 'permission', 'unavailable'].includes(current.reason) ? current.reason : null,
      kind, resourceScope });
  }
  return result;
}

let client;
let hooks;
let parentPermissionBoundary;
let stopParentPermissionObserver;
let stage = 'package-and-environment';
let pass = false;
try {
  assert.equal(process.env.NODE_DEBUG_NATIVE, 'PERMISSION_MODEL');
  delete process.env.NODE_DEBUG_NATIVE;
  const scratch = await fs.realpath(process.argv[3]);
  assert.equal(process.platform, 'linux');
  assert.equal(process.arch, 'x64');
  assert.ok(process.getuid() >= 1000);
  assert.match(scratch, /^\/opt\/cc-l43-codex\.[A-Za-z0-9]{8}$/u);
  const release = await fs.realpath(process.argv[2]);
  assert.equal(release, path.join(scratch, 'install', 'releases', '2.0.3'));
  assert.equal(await fs.realpath(process.execPath), path.join(release, 'node', 'bin', 'node'));
  assert.equal(process.versions.node, '26.13.1');
  const { nodeEnv, nativeEnv, expected, preview, releaseManifestSha256, codexSha256, hostNamespaces } =
    await readJSON(path.join(scratch, 'probe', 'plan.json'));
  const probe = path.join(scratch, 'probe');
  const [plugin, modules] = [path.join(probe, 'node_modules', '@openclaw', 'codex'), path.join(release, 'node_modules')];
  const binary = path.join(probe, 'codex');
  const workspace = path.join(scratch, 'state', 'workspace');
  assert.equal(await hashFile(binary), codexSha256);
  assert.equal(process.cwd(), workspace);
  assert.deepEqual(canonicalEnv(process.env), canonicalEnv(nodeEnv));
  assert.equal(os.homedir(), nativeEnv.HOME);
  const actualNamespaces = {};
  for (const names of ['net', 'mnt', 'pid']) {
    actualNamespaces[names] = await fs.readlink(`/proc/self/ns/${names}`);
    assert.notEqual(actualNamespaces[names], hostNamespaces[names]);
  }
  await capabilities('self');
  assert.equal(process.permission.has('net'), true); // Required for the private native-resource Unix broker.
  for (const scope of ['addon', 'ffi']) assert.equal(process.permission.has(scope), false);
  assert.equal(process.permission.has('fs.write', release), false);
  assert.equal(process.permission.has('fs.read', path.dirname(scratch)), false);
  assert.equal(process.permission.has('child'), true);
  assert.equal(process.permission.has('worker'), true);

  const manifestBytes = await fs.readFile(path.join(release, 'release-manifest.json'));
  assert.equal(sha(manifestBytes), releaseManifestSha256);
  const manifest = JSON.parse(manifestBytes);
  const build = await readJSON(path.join(modules, 'openclaw', 'dist', 'build-info.json'));
  const official = await readJSON(path.join(plugin, 'package.json'));
  assert.equal(manifest.source, SOURCE);
  assert.equal(manifest.version, '2.0.3');
  assert.equal(build.commit, SOURCE);
  assert.equal(build.version, '2026.11.13');
  assert.equal(build.version, manifest.openclaw);
  assert.equal(official.name, '@openclaw/codex');
  assert.equal(official.version, manifest.openclaw);
  const admitted = ['semver', 'typebox', 'zod', 'ws', '@openclaw/fs-safe'];
  for (const dependency of admitted) {
    assert.equal((await readJSON(path.join(modules, dependency, 'package.json'))).version,
      official.dependencies[dependency]);
  }
  assert.equal((await readJSON(path.join(probe, 'node_modules', 'smol-toml', 'package.json'))).version,
    official.dependencies['smol-toml']);

  const pin = await readJSON(path.join(probe, 'plugin-files.json'));
  for (const [member, digest] of Object.entries(pin.sha256Members)) {
    const filename = path.join(plugin, member.slice('package/'.length));
    assert.equal(await fs.realpath(filename), filename);
    assert.equal(sha(await fs.readFile(filename)), digest);
  }
  const pluginURL = pathToFileURL(plugin + path.sep).href;
  const installedResolver = pathToFileURL(path.join(release, 'resolve-owned-sdk.mjs')).href;
  stage = 'stock-loader-registration';
  stopParentPermissionObserver = observeParentPermissionDenials(scratch, () => stage);
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(pluginURL) && (specifier.startsWith('openclaw/plugin-sdk/') ||
          admitted.some((name) => specifier === name || specifier.startsWith(name + '/')))) {
        return nextResolve(specifier, { ...context, parentURL: installedResolver });
      }
      return nextResolve(specifier, context);
    },
  });
  const load = (file) => import(pathToFileURL(path.join(plugin, 'dist', '.setup', file)).href);

  stage = 'stock-supervision-options-import';
  const { r: supervisionOptions } = await load('config-runtime-DUl8J_Uu.mjs');
  stage = 'stock-spawn-invocation-import';
  const { n: spawnEnvironment, r: spawnInvocation } = await load('transport-stdio-DlhKnopi.mjs');
  stage = 'stock-client-import';
  const { t: CodexAppServerClient } = await load('client-C6N-Mpma.mjs');
  stage = 'stock-catalog-projection-import';
  const { projectCodexCatalogPage } = await load('session-catalog-projection-Cq-i2x0u.mjs');
  stage = 'stock-configured-launch';
  const argv = ['app-server', '--listen', 'stdio://'];
  const clearEnv = Object.keys(nodeEnv).filter((name) => !(name in nativeEnv));
  const { start } = supervisionOptions({
    env: nativeEnv,
    agentDir: nativeEnv.OPENCLAW_HOME,
    pluginConfig: { appServer: { transport: 'stdio', command: binary, args: argv, clearEnv } },
  });
  assert.equal(start.transport, 'stdio');
  assert.equal(start.commandSource, 'config');
  assert.equal(start.command, binary);
  assert.deepEqual(start.args, argv);
  assert.equal(start.url, undefined);
  assert.equal(start.authToken, undefined);
  assert.deepEqual(start.headers, {});
  const options = { ...start, env: nativeEnv, clearEnv, cwd: workspace };
  const effective = spawnEnvironment(options);
  assert.deepEqual(canonicalEnv(effective), canonicalEnv(nativeEnv));
  const invocation = spawnInvocation(options, effective);
  assert.equal(invocation.resolution, 'direct');
  assert.equal(invocation.command, binary);
  assert.deepEqual(invocation.argv, argv);
  assert.ok(!invocation.shell);

  stage = 'stock-native-start';
  client = await CodexAppServerClient.start(options);
  parentPermissionBoundary = stopParentPermissionObserver();
  stopParentPermissionObserver = undefined;
  stage = 'verify-native-membership';
  const nativePid = client.getTransportPid();
  assert.ok(Number.isSafeInteger(nativePid) && nativePid > 0 && nativePid !== process.pid);
  await samePath(`/proc/${nativePid}/exe`, binary);
  const parent = (await fs.readFile(`/proc/${nativePid}/status`, 'utf8')).match(/^PPid:\s+(\d+)$/m);
  assert.equal(Number(parent?.[1]), process.pid);
  for (const name of Object.keys(actualNamespaces)) {
    assert.equal(await fs.readlink(`/proc/${nativePid}/ns/${name}`), actualNamespaces[name]);
  }
  await capabilities(nativePid);

  stage = 'stock-initialize';
  await client.initialize();
  const identity = client.getRuntimeIdentity();
  assert.equal(identity?.serverVersion, '0.172.0');
  const identityHomeReported = typeof identity.codexHome === 'string';
  if (identityHomeReported) await samePath(identity.codexHome, nativeEnv.CODEX_HOME);

  const request = { archived: false, limit: 1, modelProviders: ['openai'], sourceKinds: ['cli'],
    sortKey: 'created_at', sortDirection: 'desc', useStateDbOnly: false };
  const catalog = { catalogPreview: true, catalogRows: 1, timeoutMs: 10000 };
  stage = 'first-native-page';
  const first = await client.request('thread/list', request, catalog);
  const firstProjected = await projectCodexCatalogPage(first);
  assert.ok(typeof firstProjected.nextCursor === 'string' &&
    firstProjected.nextCursor.length > 0 && firstProjected.nextCursor.length <= 2048);
  stage = 'second-native-page';
  const second = await client.request('thread/list', { ...request, cursor: firstProjected.nextCursor }, catalog);
  const secondProjected = await projectCodexCatalogPage(second);
  assert.equal(secondProjected.nextCursor, undefined);
  stage = 'stock-preview-and-projection';
  assert.equal(expected.length, 2);
  for (const [i, [page, projection]] of [[first, firstProjected], [second, secondProjected]].entries()) {
    const owned = expected[i];
    assert.equal(page.data.length, 1);
    assert.equal(page.data[0].id, owned.id);
    assert.equal(page.data[0].source, 'cli');
    assert.equal(page.data[0].preview, preview);
    await samePath(page.data[0].path, owned.path);
    assert.equal(projection.rows.length, 1);
    assert.equal(projection.rows[0].preview, preview);
    assert.equal(projection.rows[0].page.sessions.length, 1);
    assert.equal(projection.rows[0].page.sessions[0].threadId, owned.id);
  }
  stage = 'stock-graceful-close';
  assert.deepEqual(await client.closeAndWait({ forceKillDelayMs: 17000, exitTimeoutMs: 20000 }),
    { exited: true, cleanup: 'closed' });
  await assert.rejects(fs.stat(`/proc/${nativePid}`), { code: 'ENOENT' });
  client = undefined;
  emit({ type: 'catalog-complete', pages: 2, version: '0.172.0', identityHomeReported,
    promptInput: false, stockGracefulClose: true, nativeNamespaceIdentityVerified: true, parentPermissionBoundary });
  pass = true;
} catch (error) {
  if (stopParentPermissionObserver) parentPermissionBoundary = stopParentPermissionObserver();
  emit({ type: 'failed', stage, assertion: error?.name === 'AssertionError', diagnostics: failureFacts(error),
    parentPermissionBoundary });
  process.exitCode = 1;
} finally {
  try { await client?.closeAndWait({ forceKillDelayMs: 4000, exitTimeoutMs: 6000 }); }
  catch { process.exitCode = 1; }
  hooks?.deregister();
}
assert.equal(pass, !process.exitCode);
