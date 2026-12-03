import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const acceptedSources = new Set(['61e1e2f259fd7c00ff0bb1c0f7040308303f6b52', '2673e05884b414e26b7fa37e7466c235c3e90192']);
const version = '2.0.3';
const runtime = '2026.11.13';
const expectedNodeSha256 = 'f5109dc868ec38703ad8f305e0aceece717cb60d4889873f434017af4e96cccb';
assert.equal(process.platform, 'win32', 'This check needs Windows.');
assert.equal(process.arch, 'x64', 'This check needs the Windows x64 release.');
assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Run inside GitHub Actions.');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted', 'Use an ephemeral GitHub-hosted runner.');
assert.equal(process.env.RUNNER_OS, 'Windows');
assert.match(process.env.GITHUB_RUN_ID ?? '', /^\d+$/u);
assert.equal(process.argv.length, 3, 'Provide the release from the canonical fresh installer test.');

function within(root, target) {
  const relative = path.relative(root, target);
  return relative !== '' && !path.isAbsolute(relative) && relative !== '..' &&
    !relative.startsWith('..' + path.sep);
}
async function plain(target, directory, singleLink = false) {
  const record = await fs.lstat(target);
  assert.equal(await fs.realpath(target), target, 'A fixture path was redirected.');
  assert.ok(!record.isSymbolicLink() && (directory ? record.isDirectory() : record.isFile()) &&
    (!singleLink || record.nlink === 1), 'Unexpected fixture filesystem entry.');
}
const json = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const sha256 = data => createHash('sha256').update(data).digest('hex');
const runnerTemp = await fs.realpath(process.env.RUNNER_TEMP);
const release = await fs.realpath(process.argv[2]);
const nativeRoot = path.dirname(path.dirname(release));
const installationStage = path.dirname(nativeRoot);
assert.ok(within(runnerTemp, installationStage), 'Installer was outside the hosted runner temporary tree.');
assert.match(path.basename(installationStage), /^cc-(?:combined-browser-install|install|doctor-install)-[\w-]+$/u);
assert.equal(release, path.join(nativeRoot, 'releases', version));
assert.equal(path.basename(nativeRoot), 'native');
for (const directory of [runnerTemp, installationStage, nativeRoot, path.dirname(release), release]) {
  await plain(directory, true);
}
assert.equal((await fs.readFile(path.join(nativeRoot, 'current'), 'ascii')).trim(), version);
const manifestFile = path.join(release, 'release-manifest.json');
await plain(manifestFile, false);
const beforeManifest = await fs.readFile(manifestFile);
const manifest = JSON.parse(beforeManifest);
assert.equal(manifest.version, version);
const source = manifest.source;
assert.ok(acceptedSources.has(source));
assert.equal(manifest.openclaw, runtime);
assert.equal(manifest.canonicalSkillTree, 'b74f5d5318e96e0b31efc678ef14753a0787d71b');
assert.equal(manifest.forkRuntime.source, source);
assert.equal(manifest.forkRuntime.resolved, 'file:openclaw-fork.tgz');
const forkArchive = path.join(release, 'openclaw-fork.tgz');
await plain(forkArchive, false);
const integrity = createHash('sha512');
for await (const data of createReadStream(forkArchive)) integrity.update(data);
assert.equal('sha512-' + integrity.digest('base64'), manifest.forkRuntime.integrity);
const node = path.join(release, 'node/node.exe');
assert.equal(await fs.realpath(process.execPath), node);
assert.equal(sha256(await fs.readFile(node)), expectedNodeSha256);
const packageRoot = path.join(release, 'node_modules/openclaw');
const cli = path.join(packageRoot, 'openclaw.mjs');
for (const member of ['openclaw.mjs', 'dist/build-info.json', 'dist/postinstall-inventory.json',
  'openclaw-install-owner.json']) {
  const file = path.join(packageRoot, member);
  await plain(file, false);
  const expected = manifest.forkRuntime.files[member];
  assert.match(expected, /^[a-f0-9]{64}$/u);
  assert.equal(sha256(await fs.readFile(file)), expected);
}
const build = await json(path.join(packageRoot, 'dist/build-info.json'));
assert.equal(build.commit, source);
assert.equal(build.version, runtime);

const workRoot = await fs.mkdtemp(path.join(runnerTemp, 'cc-l42-archive-pressure-'));
const profile = path.join(workRoot, 'home');
const temp = path.join(workRoot, 'tmp');
const workspace = path.join(workRoot, 'workspace');
const state = path.join(workRoot, 'state');
const config = path.join(state, 'openclaw.json');
const database = path.join(state, 'agents', 'main', 'agent', 'openclaw-agent.sqlite');
await Promise.all([profile, temp, state, workspace].map(directory => fs.mkdir(directory)));
const systemRoot = await fs.realpath(process.env.SystemRoot);
const system32 = path.join(systemRoot, 'System32');
const stopTree = path.join(system32, 'taskkill.exe');
await plain(stopTree, false);
const env = {
  SystemRoot: systemRoot, WINDIR: systemRoot, COMSPEC: path.join(system32, 'cmd.exe'),
  PATH: [path.dirname(node), system32, systemRoot].join(path.delimiter),
  HOME: profile, USERPROFILE: profile, APPDATA: profile, LOCALAPPDATA: profile,
  TEMP: temp, TMP: temp, TMPDIR: temp,
  OPENCLAW_HOME: workRoot, OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: config,
  OPENCLAW_NO_RESPAWN: '1', OPENCLAW_NO_AUTO_UPDATE: '1', OPENCLAW_UPDATE_CHECK: '0',
  OPENCLAW_SKIP_CRON: '1', OPENCLAW_SKIP_CHANNELS: '1', OPENCLAW_SKIP_DISCOVERY: '1',
  OPENCLAW_SERVICE_REPAIR_POLICY: 'external', OPENCLAW_SUPERVISOR_MODE: 'external',
  NODE_DISABLE_COMPILE_CACHE: '1', CI: '1', NO_COLOR: '1',
};
const report = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields }));
const seed = fileURLToPath(new URL('./seed.mjs', import.meta.url));
let stage = 'prepare owned synthetic profile';
let safeToRemove = true;
let finished = false;
async function run(args) {
  const child = spawn(node, ['--no-warnings', ...args], {
    cwd: workRoot, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  safeToRemove = !child.pid;
  let stdout = '';
  child.stderr.resume();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', data => { stdout = (stdout + data).slice(-128_000); });
  const close = once(child, 'close');
  let timer;
  try {
    const result = await Promise.race([close, new Promise(resolve => { timer = setTimeout(resolve, 120_000); })]);
    if (!result) {
      assert.ok(Number.isSafeInteger(child.pid) && child.pid > 0);
      await promisify(execFile)(stopTree, ['/PID', String(child.pid), '/T', '/F'], {
        env, cwd: workRoot, windowsHide: true, timeout: 15_000, maxBuffer: 64_000,
      });
      let stopDeadline;
      try {
        const stopped = await Promise.race([close, new Promise(resolve => {
          stopDeadline = setTimeout(resolve, 10_000);
        })]);
        assert.ok(stopped, 'Fixture child exit unconfirmed');
      } finally {
        clearTimeout(stopDeadline);
      }
      safeToRemove = true;
      throw new Error('Stock fixture process exceeded its deadline');
    }
    safeToRemove = true;
    report('owned-child-exit', { stage, exitCode: result[0], signal: result[1] });
    assert.deepEqual(result, [0, null]);
    return stdout.trim();
  } finally {
    clearTimeout(timer);
  }
}
function readResult(text, key) {
  // Startup logs may precede the result. Parse only a complete final JSON object.
  const offsets = [...text.matchAll(/^\{/gmu)].map(match => match.index).reverse();
  for (const index of offsets) {
    try {
      const result = JSON.parse(text.slice(index));
      if (result && Object.hasOwn(result, key)) return result;
    } catch {
      // A non-JSON startup line is not a result.
    }
  }
  throw new Error('Expected typed stock command result missing');
}
async function measureFiles() {
  const main = await fs.stat(database);
  const wal = await fs.stat(database + '-wal').catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  return main.size + (wal?.size ?? 0);
}
async function readSnapshot() {
  await plain(database, false, true);
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    return {
      nodes: db.prepare('SELECT session_key, current_session_id, archived_at, entry_json FROM session_nodes ORDER BY session_key').all(),
      windows: db.prepare('SELECT session_id, session_key FROM session_windows ORDER BY session_id').all(),
      events: db.prepare('SELECT * FROM transcript_events ORDER BY session_id, seq').all(),
      archives: db.prepare('SELECT session_id FROM session_transcript_archives ORDER BY session_id').all(),
    };
  } finally {
    db.close();
  }
}
const cap = 'l42-cap';
const retained = values => values.filter(value => (value.session_id ?? value.current_session_id) !== cap);
let facts;
try {
  const base = {
    gateway: { mode: 'local', bind: 'loopback', port: 41373,
      auth: { mode: 'token', token: randomUUID() }, controlUi: { enabled: false } },
    agents: { defaults: { workspace, skipBootstrap: true } },
    browser: { enabled: false }, plugins: { enabled: false }, cron: { enabled: false },
    discovery: { mdns: { mode: 'off' } }, telemetry: { enabled: false },
    update: { checkOnStart: false, auto: { enabled: false } },
    models: { mode: 'replace', catalogRefresh: { enabled: false } },
  };
  await fs.writeFile(config, JSON.stringify(base), { flag: 'wx' });
  stage = 'initialize the private stock runtime pin';
  const setup = await run([cli, 'setup', '--baseline', '--skip-bootstrap', '--workspace', workspace, '--json']);
  assert.match(setup, /"starterFiles"\s*:\s*"skipped"/u);

  stage = 'seed exact SQLite owners and close before measurement';
  const seedResult = readResult(await run([seed, release, workRoot]), 'seedPhysicalBytes');
  assert.deepEqual({ ...seedResult, seedPhysicalBytes: 0 },
    { stockSqliteWrites: true, checkpointedSeed: true, seededArchivedRows: 75, seedPhysicalBytes: 0 });
  const before = await readSnapshot();
  assert.equal(before.nodes.length, 75);
  assert.ok(before.windows.some(row => row.session_id === cap));
  assert.ok(before.events.some(event => event.session_id === cap));
  assert.equal(before.archives.length, 0);
  const beforeFiles = await measureFiles();
  assert.ok(beforeFiles <= seedResult.seedPhysicalBytes);
  const maxDiskBytes = seedResult.seedPhysicalBytes - 1;
  const highWaterBytes = seedResult.seedPhysicalBytes - 32_768;
  assert.ok(highWaterBytes > 0);
  const authored = await json(config);
  authored.session = { ...authored.session, maintenance: {
    mode: 'warn', maxDiskBytes, highWaterBytes, preserveRecent: '1h',
  } };
  await fs.writeFile(config, JSON.stringify(authored));
  const configBytes = await fs.readFile(config);
  const cleanup = [cli, 'sessions', 'cleanup', '--store', database, '--agent', 'main', '--json'];
  const assertScope = result => {
    assert.equal(result.agentId, 'main');
    assert.equal(result.storePath, database);
    assert.equal(result.diskBudget?.maxBytes, maxDiskBytes);
    assert.equal(result.diskBudget?.highWaterBytes, highWaterBytes);
  };

  stage = 'actual offline dry-run predicts disk pressure without deleting';
  const preview = readResult(await run([...cleanup, '--enforce', '--dry-run']), 'diskBudget');
  assertScope(preview);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.wouldMutate, true);
  assert.equal(preview.diskBudget.overBudget, true);
  assert.equal(preview.diskBudget.removedEntries, 0);
  assert.deepEqual(await readSnapshot(), before);
  report('pressure-preview-preserved-rows', { archivedRows: before.nodes.length, capTranscriptPresent: true });

  stage = 'actual offline enforce deletes only the eligible cap archive';
  const applied = readResult(await run([...cleanup, '--enforce']), 'diskBudget');
  assertScope(applied);
  assert.equal(applied.dryRun, false);
  assert.equal(applied.applied, true);
  assert.equal(applied.diskBudget.removedEntries, 1);
  assert.equal(applied.afterCount, before.nodes.length - 1);
  assert.equal(applied.diskBudget.deferredReason, undefined);
  assert.ok(applied.diskBudget.freedBytes > 0);
  assert.ok(applied.diskBudget.totalBytesAfter <= highWaterBytes);
  const after = await readSnapshot();
  assert.deepEqual(after.nodes, retained(before.nodes));
  assert.deepEqual(after.windows, retained(before.windows));
  assert.deepEqual(after.events, retained(before.events));
  assert.deepEqual(after.archives, before.archives);
  assert.ok(await measureFiles() < beforeFiles);
  assert.deepEqual(await fs.readFile(config), configBytes);
  assert.deepEqual(await fs.readFile(manifestFile), beforeManifest);
  report('physical-prune-readback', { removedCapEntries: 1, capTranscriptGone: true,
    protectedArchivesUnchanged: 74, canonicalTranscriptArchivesCreated: 0,
    freedBytes: applied.diskBudget.freedBytes, reachedHighWater: true });

  stage = 'repeat with the same budget and verify durable no-op';
  const repeated = readResult(await run([...cleanup, '--enforce']), 'diskBudget');
  assertScope(repeated);
  assert.equal(repeated.diskBudget.removedEntries, 0);
  assert.equal(repeated.diskBudget.overBudget, false);
  assert.deepEqual(await readSnapshot(), after);
  assert.deepEqual(await fs.readFile(config), configBytes);
  facts = { exactHostedWindowsArchivePressure: true, source, version, runtime, providerCalls: 0,
    offlineStockCli: true, capEntriesDeleted: 1, protectedArchivesRetained: 74,
    checkpointReachedHighWater: true, capTranscriptGone: true, repeatIdempotent: true };
  finished = true;
} catch (error) {
  report('archive-pressure-stopped', { stage, kind: error?.code === 'ERR_ASSERTION' ? 'assertion' : 'fixture-error' });
  process.exitCode = 1;
} finally {
  if (safeToRemove) {
    async function checkTree(directory) {
      await plain(directory, true);
      for (const child of await fs.readdir(directory, { withFileTypes: true })) {
        assert.ok(!child.isSymbolicLink());
        const target = path.join(directory, child.name);
        if (child.isDirectory()) await checkTree(target);
        else await plain(target, false, true);
      }
    }
    assert.equal(path.dirname(workRoot), runnerTemp);
    assert.match(path.basename(workRoot), /^cc-l42-archive-pressure-[\w-]+$/u);
    await checkTree(workRoot);
    await fs.rm(workRoot, { recursive: true });
    await assert.rejects(fs.lstat(workRoot), { code: 'ENOENT' });
    report('archive-pressure-owned-scratch-removed');
  }
}
if (finished && safeToRemove) report('archive-pressure-verified', facts);
