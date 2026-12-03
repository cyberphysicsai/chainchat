import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual, promisify } from 'node:util';
import { entries, fallback, jobs, legacyBytes, paths, syntheticToken } from './seed.mjs';

const source = '2673e05884b414e26b7fa37e7466c235c3e90192';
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
assert.equal(manifest.source, source);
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

const workRoot = await fs.mkdtemp(path.join(runnerTemp, 'cc-doctor-cron-hosted-'));
const profile = path.join(workRoot, 'home');
const temp = path.join(workRoot, 'tmp');
const workspace = path.join(workRoot, 'workspace');
const owned = paths(workRoot);
await Promise.all([profile, temp, owned.state, workspace].map(directory => fs.mkdir(directory)));
const systemRoot = await fs.realpath(process.env.SystemRoot);
const system32 = path.join(systemRoot, 'System32');
const stopTree = path.join(system32, 'taskkill.exe');
await plain(stopTree, false);
const env = {
  SystemRoot: systemRoot, WINDIR: systemRoot, COMSPEC: path.join(system32, 'cmd.exe'),
  PATH: [path.dirname(node), system32, systemRoot].join(path.delimiter),
  HOME: profile, USERPROFILE: profile, APPDATA: profile, LOCALAPPDATA: profile,
  TEMP: temp, TMP: temp, TMPDIR: temp,
  OPENCLAW_HOME: workRoot, OPENCLAW_STATE_DIR: owned.state, OPENCLAW_CONFIG_PATH: owned.config,
  OPENCLAW_NO_RESPAWN: '1', OPENCLAW_NO_AUTO_UPDATE: '1', OPENCLAW_UPDATE_CHECK: '0',
  OPENCLAW_SKIP_CRON: '1', OPENCLAW_SKIP_CHANNELS: '1', OPENCLAW_SKIP_DISCOVERY: '1',
  OPENCLAW_SERVICE_REPAIR_POLICY: 'external', OPENCLAW_SUPERVISOR_MODE: 'external',
  NODE_DISABLE_COMPILE_CACHE: '1', CI: '1', NO_COLOR: '1',
};
const report = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields }));
const stockDoctor = ['doctor', '--fix', '--non-interactive', '--no-workspace-suggestions'];
let stage = 'prepare scoped synthetic-only profile';
let safeToRemove = true;
let verified = false;
let cleanupComplete = false;
let finalFacts;

async function runStock(args, expected) {
  const child = spawn(node, ['--no-warnings', cli, ...args], {
    cwd: workRoot, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  safeToRemove = !child.pid;
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', data => { output = (output + data).slice(-64_000); });
  }
  const close = once(child, 'close');
  let timer;
  try {
    const exit = await Promise.race([close, new Promise(resolve => { timer = setTimeout(resolve, 120_000); })]);
    if (!exit) {
      assert.ok(Number.isSafeInteger(child.pid) && child.pid > 0);
      // Stop only this fixture command and its descendants on the ephemeral runner.
      await promisify(execFile)(stopTree, ['/PID', String(child.pid), '/T', '/F'], {
        env, cwd: workRoot, windowsHide: true, timeout: 15_000, maxBuffer: 64_000,
      });
      let stopDeadline;
      try {
        const stopped = await Promise.race([close, new Promise(resolve => {
          stopDeadline = setTimeout(resolve, 10_000);
        })]);
        assert.ok(stopped, 'The timed-out fixture command did not release its process handle.');
      } finally {
        clearTimeout(stopDeadline);
      }
      safeToRemove = true;
      throw new Error('The stock CLI exceeded its fixture deadline.');
    }
    safeToRemove = true;
    const [exitCode, signal] = exit;
    const summary = {
      stage, exitCode, signal, setupCompleted: /"starterFiles"\s*:\s*"skipped"/u.test(output),
      doctorCompleted: output.includes('Doctor complete.'),
      unableToComplete: output.includes('Doctor could not complete'),
      scopeRefused: /state.*(?:owner|lease|custody).*(?:could not|refused|failed)/iu.test(output),
      configRejected: /invalid config|configuration is invalid/iu.test(output),
      noMigrationArchive: /could not archive|failed (?:to )?(?:writing|importing).*cron/iu.test(output),
    };
    report('stock-cli-exit', summary);
    assert.equal(exitCode, 0);
    assert.equal(signal, null);
    assert.equal(summary[expected], true, 'The stock CLI did not report the expected completion.');
    assert.equal(summary.unableToComplete, false);
    assert.equal(summary.noMigrationArchive, false);
  } finally {
    clearTimeout(timer);
  }
}
async function exists(filename) {
  try { await fs.lstat(filename); return true; } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}
async function withReadOnly(file, inspect) {
  await plain(path.dirname(file), true);
  await plain(file, false, true);
  const connection = new DatabaseSync(file, { readOnly: true });
  try { return inspect(connection); } finally { connection.close(); }
}
const stockRows = () => withReadOnly(owned.database, db => {
  const rows = db.prepare('SELECT store_key, job_id, enabled, job_json, state_json FROM cron_jobs ORDER BY job_id').all();
  const bound = db.prepare("SELECT value_json FROM config_machine_state WHERE state_key = 'cron.defaultStoreKey'").get();
  assert.ok(bound, 'The stock setup did not create the default Cron store binding.');
  assert.equal(JSON.parse(bound.value_json), owned.store);
  assert.equal(db.prepare("SELECT count(*) AS count FROM task_runs WHERE runtime = 'cron'").get().count, 0);
  assert.ok(rows.every(row => row.store_key === owned.store), 'Unexpected Cron partition.');
  return rows;
});
function expectedMigratedSchedule(authored) {
  // Doctor anchors legacy every schedules without an explicit anchor to their creation time.
  return { ...authored.schedule, anchorMs: authored.createdAtMs };
}

function reportPausedRowChecks(rows, setup) {
  const original = setup[0];
  const persisted = rows.find(row => row.job_id === original.job_id);
  const originalJob = JSON.parse(original.job_json);
  const persistedJob = persisted ? JSON.parse(persisted.job_json) : null;
  const changedDefinitionKeys = new Set([
    ...Object.keys(originalJob), ...Object.keys(persistedJob ?? {}),
  ].filter(key => !isDeepStrictEqual(originalJob[key], persistedJob?.[key])));
  report('first-doctor-stock-row-checks', {
    present: Boolean(persisted), enabledUnchanged: persisted?.enabled === original.enabled,
    storeUnchanged: persisted?.store_key === original.store_key,
    definitionBytesEqual: persisted?.job_json === original.job_json,
    definitionEqual: isDeepStrictEqual(persistedJob, originalJob),
    stateBytesEqual: persisted?.state_json === original.state_json,
    stateEqual: Boolean(persisted) && isDeepStrictEqual(
      JSON.parse(persisted.state_json ?? 'null'), JSON.parse(original.state_json ?? 'null'),
    ),
    changedDefinitionFieldCount: changedDefinitionKeys.size,
    ownerChanged: changedDefinitionKeys.has('owner'),
    agentIdChanged: changedDefinitionKeys.has('agentId'),
    deleteAfterRunChanged: changedDefinitionKeys.has('deleteAfterRun'),
    deliveryChanged: changedDefinitionKeys.has('delivery'),
    payloadChanged: changedDefinitionKeys.has('payload'),
    scheduleChanged: changedDefinitionKeys.has('schedule'),
  });
  const cases = ['primary-fallback', 'completion-fallback', 'explicit-primary', 'explicit-completion'];
  for (const [index, [id, , delivery]] of entries.entries()) {
    const row = rows.find(candidate => candidate.job_id === id);
    const authored = jobs[index];
    const job = row ? JSON.parse(row.job_json) : null;
    const state = row?.state_json ? JSON.parse(row.state_json) : {};
    report('first-doctor-paused-row-checks', {
      case: cases[index], present: Boolean(row), columnDisabled: row?.enabled === 0,
      jobDisabled: job?.enabled === false, notifyRemoved: Boolean(job) && !Object.hasOwn(job, 'notify'),
      deliveryExact: isDeepStrictEqual(job?.delivery, delivery),
      deliveryModeMatches: job?.delivery?.mode === delivery.mode,
      primaryTargetMatches: job?.delivery?.to === delivery.to,
      completionMatches: isDeepStrictEqual(job?.delivery?.completionDestination, delivery.completionDestination),
      nameMatches: job?.name === authored.name,
      scheduleMatches: isDeepStrictEqual(job?.schedule, expectedMigratedSchedule(authored)),
      scheduleAnchorMatches: job?.schedule?.anchorMs === authored.createdAtMs,
      payloadMatches: isDeepStrictEqual(job?.payload, authored.payload),
      noRunState: Boolean(row) && state.lastRunAtMs == null && state.runningAtMs == null,
    });
  }
}

function verifyPausedRows(rows, setup) {
  const setupIds = new Set(setup.map(row => row.job_id));
  const before = rows.filter(row => setupIds.has(row.job_id));
  assert.deepEqual(before, setup, 'Doctor changed the stock setup job.');
  const migrated = rows.filter(row => !setupIds.has(row.job_id));
  assert.equal(migrated.length, 4);
  const expected = new Map(entries.map(([id, , delivery]) => [id, delivery]));
  for (const row of migrated) {
    const authored = jobs.find(job => job.id === row.job_id);
    assert.ok(authored && expected.has(row.job_id));
    assert.equal(row.enabled, 0);
    const job = JSON.parse(row.job_json);
    const state = row.state_json ? JSON.parse(row.state_json) : {};
    assert.equal(job.enabled, false);
    assert.equal(Object.hasOwn(job, 'notify'), false);
    assert.deepEqual(job.delivery, expected.get(row.job_id));
    assert.equal(job.name, authored.name);
    assert.deepEqual(job.schedule, expectedMigratedSchedule(authored));
    assert.deepEqual(job.payload, authored.payload);
    assert.ok(state.lastRunAtMs == null && state.runningAtMs == null);
    expected.delete(row.job_id);
  }
  assert.equal(expected.size, 0);
}

try {
  const listener = createServer();
  await once(listener.listen(0, '127.0.0.1'), 'listening');
  const port = listener.address().port;
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  const base = {
    gateway: { mode: 'local', bind: 'loopback', port, auth: { mode: 'token', token: randomUUID() },
      controlUi: { enabled: false } },
    agents: { defaults: { workspace, skipBootstrap: true } },
    logging: { level: 'info', file: path.join(workRoot, 'openclaw.log') },
    browser: { enabled: false },
    plugins: { enabled: false },
    discovery: { mdns: { mode: 'off' } },
    telemetry: { enabled: false },
    update: { checkOnStart: false, auto: { enabled: false } },
    models: { mode: 'replace', catalogRefresh: { enabled: false } },
    cron: { enabled: false, webhookToken: syntheticToken },
  };
  await fs.writeFile(owned.config, JSON.stringify(base) + '\n', { flag: 'wx' });

  stage = 'real baseline setup and fresh runtime pin';
  await runStock(['setup', '--baseline', '--skip-bootstrap', '--workspace', workspace, '--json'], 'setupCompleted');
  const pins = await withReadOnly(path.join(owned.state, 'control/services.sqlite'), db =>
    db.prepare('SELECT source_state, phase FROM daemon_runtime_pin_migration').all());
  assert.equal(pins.length, 1);
  assert.equal(pins[0].phase, 'complete');
  assert.equal(pins[0].source_state, owned.database);
  const setupRows = await stockRows();
  assert.equal(setupRows.length, 1);
  assert.equal(JSON.parse(setupRows[0].job_json).name, 'Proactive check (main)');
  assert.ok(!jobs.some(job => job.id === setupRows[0].job_id));
  report('stock-baseline-pins-and-existing-scheduler-row-verified', { stockSetupRows: setupRows.length });

  stage = 'seed exactly four paused legacy jobs and the retired config key';
  const authored = await json(owned.config);
  assert.equal(authored.cron.enabled, false);
  assert.equal(Object.hasOwn(authored.cron, 'webhook'), false);
  assert.equal(Object.hasOwn(authored.cron, 'store'), false);
  assert.equal(await exists(owned.store), false);
  assert.equal(await exists(owned.archive), false);
  authored.cron.webhook = fallback;
  await fs.writeFile(owned.config, JSON.stringify(authored) + '\n');
  await fs.mkdir(owned.cron, { recursive: true });
  await fs.writeFile(owned.store, legacyBytes, { flag: 'wx' });

  stage = 'stock Doctor commits legacy configuration and Cron state migration';
  await runStock(stockDoctor, 'doctorCompleted');
  stage = 'read back migrated configuration and archive';
  const firstConfig = await fs.readFile(owned.config);
  const migrated = JSON.parse(firstConfig);
  const archived = await exists(owned.archive);
  const checks = {
    legacyConfigKeyRemoved: Boolean(migrated.cron && !Object.hasOwn(migrated.cron, 'webhook')),
    remainingCronSettingsPreserved: isDeepStrictEqual(migrated.cron, { enabled: false, webhookToken: syntheticToken }),
    workspacePreserved: migrated.agents?.defaults?.workspace === workspace,
    bootstrapSkipped: migrated.agents?.defaults?.skipBootstrap === true,
    loopbackGatewayPreserved: migrated.gateway?.mode === 'local' && migrated.gateway?.bind === 'loopback' && migrated.gateway?.port === port,
    browserRemainedDisabled: migrated.browser?.enabled === false,
    pluginsRemainedDisabled: migrated.plugins?.enabled === false,
    legacyJobFileRetired: !(await exists(owned.store)),
    legacyArchivePresent: archived,
  };
  report('first-doctor-config-and-file-checks', checks);
  assert.ok(Object.values(checks).every(Boolean));
  await plain(owned.archive, false, true);
  const firstArchive = await fs.readFile(owned.archive);
  assert.ok(firstArchive.equals(Buffer.from(legacyBytes)));

  stage = 'read back migrated SQLite job rows';
  const firstRows = await stockRows();
  report('first-doctor-row-counts', { expectedSetupJobs: setupRows.length, readBackJobs: firstRows.length,
    originalSetupJobPresent: firstRows.some(row => row.job_id === setupRows[0].job_id),
    allLegacyJobsPresent: jobs.every(job => firstRows.some(row => row.job_id === job.id)) });
  reportPausedRowChecks(firstRows, setupRows);
  verifyPausedRows(firstRows, setupRows);
  report('first-doctor-durable-readback', { pausedMigrated: 4, stockSetupRows: 1, cronRuns: 0,
    legacyConfigKeyRemoved: true, archiveByteExact: true });

  stage = 'repeat stock Doctor and verify unchanged durable data';
  await runStock(stockDoctor, 'doctorCompleted');
  assert.ok((await fs.readFile(owned.config)).equals(firstConfig));
  assert.ok((await fs.readFile(owned.archive)).equals(firstArchive));
  assert.equal(await exists(owned.store), false);
  assert.deepEqual(await stockRows(), firstRows);
  assert.ok((await fs.readFile(manifestFile)).equals(beforeManifest));
  assert.equal(sha256(await fs.readFile(cli)), manifest.forkRuntime.files['openclaw.mjs']);
  finalFacts = { exactHostedWindowsInstallerDoctorCron: true, source, version, openclaw: runtime,
    installedManifestSha256: sha256(beforeManifest), archiveSha256: sha256(firstArchive),
    runtimePinInitializedThroughStockSetup: true, fullDoctorRuns: 2, pausedMigratedJobs: 4, cronRuns: 0,
    preservedStockSetupJobs: 1, legacyConfigKeyRemoved: true, retiredJobFileArchivedByteExact: true,
    primaryAndCompletionDeliveriesVerified: true, explicitDestinationsPreserved: true,
    neighboringConfigPreserved: true, repeatConfigArchiveAndRowsIdentical: true, externalServiceSupervisor: true };
  verified = true;
} catch (error) {
  report('hosted-doctor-cron-stopped', { stage, kind: error?.code === 'ERR_ASSERTION' ? 'assertion' : 'fixture-error' });
  process.exitCode = 1;
} finally {
  if (safeToRemove) {
    async function checkTree(directory) {
      await plain(directory, true);
      for (const child of await fs.readdir(directory, { withFileTypes: true })) {
        const filename = path.join(directory, child.name);
        assert.ok(!child.isSymbolicLink(), 'Refusing redirected scratch cleanup.');
        if (child.isDirectory()) await checkTree(filename);
        else await plain(filename, false);
      }
    }
    assert.equal(path.dirname(workRoot), runnerTemp);
    assert.match(path.basename(workRoot), /^cc-doctor-cron-hosted-[\w-]+$/u);
    await checkTree(workRoot);
    await fs.rm(workRoot, { recursive: true });
    cleanupComplete = !(await exists(workRoot));
  }
  report('hosted-doctor-cron-cleanup', { onlyOwnedScratch: safeToRemove, scratchRemoved: cleanupComplete });
}
if (verified && cleanupComplete) report('hosted-windows-doctor-cron-verified', { ...finalFacts, scratchRemoved: true });
