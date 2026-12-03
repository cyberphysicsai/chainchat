import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const SOURCE = '823e60fcb418a5edbb139d0f3b54ae087a865ac4';
const CODEX_SHA = '3f42b12274b353ecb3ec555e6c8d0a43f6c6cb29c3a546179bc12dee4855deb6';
const CODEX_FORWARDER = '@echo off\r\n"%~dp0\\codex.exe" %*\r\n';
const readJSON = async (filename) => JSON.parse(await fs.readFile(filename, 'utf8'));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const emit = (payload) => process.stdout.write(JSON.stringify(payload) + '\n');
const canonicalEnv = (env) => Object.fromEntries(
  Object.entries(env).map(([key, value]) => [key.toUpperCase(), value]),
);
async function hashFile(filename) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}
const samePath = async (actual, expected) => {
  assert.equal((await fs.realpath(actual)).toLowerCase(), expected.toLowerCase());
};

async function waitForHost() {
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  const iterator = reader[Symbol.asyncIterator]();
  let timeout;
  try {
    const authorization = await Promise.race([
      iterator.next(),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('supervisor-timeout')), 55000); }),
    ]);
    assert.deepEqual(authorization, { value: 'catalog-go', done: false });
  } finally {
    clearTimeout(timeout);
    reader.close();
    process.stdin.pause();
  }
}

let client;
let hooks;
let stage = 'package-and-environment';
let pass = false;
try {
  const scratch = await fs.realpath(process.cwd());
  assert.equal(process.platform, 'win32');
  assert.match(path.basename(scratch), /^cc-l43-codex-offline-[a-z0-9_]+$/u);
  const release = await fs.realpath(process.argv[2]);
  assert.equal(release, path.join(scratch, 'native', 'releases', '2.0.3'));
  assert.equal(await fs.realpath(process.execPath), path.join(release, 'node', 'node.exe'));
  assert.equal(process.versions.node, '26.13.1');
  const { nodeEnv, nativeEnv, expected, preview, releaseManifestSha256 } =
    await readJSON(path.join(scratch, 'plan.json'));
  const [plugin, modules] = [path.join(scratch, 'node_modules', '@openclaw', 'codex'), path.join(release, 'node_modules')];
  const binary = path.join(scratch, 'runtime', 'codex.exe');
  const forwarder = path.join(scratch, 'runtime', 'codex.cmd');
  const workspace = path.join(scratch, 'writable', 'workspace');
  assert.equal(await hashFile(binary), CODEX_SHA);
  await samePath(forwarder, forwarder);
  assert.ok((await fs.lstat(forwarder)).isFile());
  assert.equal(await fs.readFile(forwarder, 'utf8'), CODEX_FORWARDER);
  assert.deepEqual(canonicalEnv(process.env), canonicalEnv(nodeEnv));
  assert.equal(os.homedir(), nativeEnv.USERPROFILE);
  for (const [key, value] of Object.entries(nativeEnv)) {
    if (['SystemRoot', 'WINDIR', 'SystemDrive', 'PATH', 'COMSPEC', 'RUST_LOG'].includes(key)) continue;
    assert.ok(value.startsWith(path.join(scratch, 'writable') + path.sep));
  }
  for (const scope of ['net', 'addon', 'ffi']) assert.equal(process.permission.has(scope), false);
  assert.equal(process.permission.has('fs.write', scratch), false);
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
  assert.equal((await readJSON(path.join(scratch, 'node_modules', 'smol-toml', 'package.json'))).version,
    official.dependencies['smol-toml']);

  const pin = await readJSON(path.join(scratch, 'plugin-files.json'));
  for (const [member, digest] of Object.entries(pin.sha256Members)) {
    const filename = path.join(plugin, member.slice('package/'.length));
    assert.equal(await fs.realpath(filename), filename);
    assert.equal(sha(await fs.readFile(filename)), digest);
  }
  const pluginURL = pathToFileURL(plugin + path.sep).href;
  const installedResolver = pathToFileURL(path.join(release, 'resolve-owned-sdk.mjs')).href;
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

  stage = 'stock-configured-launch';
  const { r: supervisionOptions } = await load('config-runtime-DUl8J_Uu.mjs');
  const { n: spawnEnvironment, r: spawnInvocation } = await load('transport-stdio-DlhKnopi.mjs');
  const { t: CodexAppServerClient } = await load('client-C6N-Mpma.mjs');
  const { projectCodexCatalogPage } = await load('session-catalog-projection-Cq-i2x0u.mjs');
  const argv = ['app-server', '--listen', 'stdio://'];
  const clearEnv = Object.keys(nodeEnv).filter((name) => !(name.toUpperCase() in canonicalEnv(nativeEnv)));
  const { start } = supervisionOptions({
    env: nativeEnv,
    agentDir: nativeEnv.OPENCLAW_HOME,
    pluginConfig: { appServer: { transport: 'stdio', command: forwarder, args: argv, clearEnv } },
  });
  assert.equal(start.transport, 'stdio');
  assert.equal(start.commandSource, 'config');
  assert.equal(start.command, forwarder);
  assert.deepEqual(start.args, argv);
  assert.equal(start.url, undefined);
  assert.equal(start.authToken, undefined);
  assert.deepEqual(start.headers, {});
  const options = { ...start, env: nativeEnv, clearEnv, cwd: workspace };
  const effective = spawnEnvironment(options);
  assert.deepEqual(canonicalEnv(effective), canonicalEnv(nativeEnv));
  const invocation = spawnInvocation(options, effective);
  // Stock OpenClaw parses this forwarder and starts the same exe in headless stdio mode.
  assert.equal(invocation.resolution, 'exe-entrypoint');
  assert.equal(invocation.command, binary);
  assert.deepEqual(invocation.argv, argv);
  assert.ok(invocation.shell === undefined || invocation.shell === false);
  assert.equal(invocation.windowsHide, true);

  client = await CodexAppServerClient.start(options);
  stage = 'verify-native-membership';
  const nativePid = client.getTransportPid();
  assert.ok(Number.isSafeInteger(nativePid) && nativePid > 0 && nativePid !== process.pid);
  const permission = waitForHost();
  emit({ type: 'native-started', nativePid });
  await permission;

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
  client = undefined;
  emit({ type: 'catalog-complete', pages: 2, version: '0.172.0', identityHomeReported,
    promptInput: false, stockGracefulClose: true, stockHeadlessForwarder: true });
  pass = true;
} catch (error) {
  emit({ type: 'failed', stage, assertion: error?.name === 'AssertionError' });
  process.exitCode = 1;
} finally {
  try { await client?.closeAndWait({ forceKillDelayMs: 4000, exitTimeoutMs: 6000 }); }
  catch { process.exitCode = 1; }
  hooks?.deregister();
}
assert.equal(pass, !process.exitCode);
