import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const [release, root, phase] = process.argv.slice(2);
assert.equal(process.argv.length, 5);
assert.ok(phase === 'warn' || phase === 'enforce');
assert.equal(process.platform, 'win32');
assert.match(path.basename(root), /^cc-l42-archive-pressure-[\w-]+$/u);
assert.equal(process.cwd(), root);
assert.equal(await fs.realpath(root), root);
assert.equal(await fs.realpath(process.execPath), path.join(release, 'node', 'node.exe'));
assert.equal(process.env.USERPROFILE, path.join(root, 'home'));
assert.equal(process.env.HOME, process.env.USERPROFILE);
const state = path.join(root, 'state');
const configPath = path.join(state, 'openclaw.json');
const databasePath = path.join(state, 'agents', 'main', 'agent', 'openclaw-agent.sqlite');
assert.equal(process.env.OPENCLAW_STATE_DIR, state);
assert.equal(process.env.OPENCLAW_CONFIG_PATH, configPath);
assert.equal(await fs.realpath(configPath), configPath);
assert.equal(await fs.realpath(databasePath), databasePath);
assert.equal((await fs.lstat(databasePath)).nlink, 1);
assert.equal(process.env.OPENCLAW_SKIP_DISCOVERY, '1');
assert.equal(process.env.OPENCLAW_SKIP_CHANNELS, '1');
assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert.equal(process.env.RUNNER_OS, 'Windows');

const dist = path.join(release, 'node_modules', 'openclaw', 'dist');
const entries = {
  agent: ['openclaw-agent-db-mkZg1VlN.mjs', 'f5bc938b086540b63d3f01f3cc18cdbd4ef055897369a321f0c23fb58d88d8b8'],
  entry: ['session-accessor.sqlite-entry-BMgnZ1RO.mjs', '014de148a96f606cd52ade08b71c316d05bb81afc1b5a46001b38e93ec5f4fa2'],
  maintenance: ['store-maintenance-CjCn1CG5.mjs', 'ff76ab58e3da81e9f5e7cd8bb8fe10488ae038cb656bd482c6c29d505c9d3789'],
  snapshot: ['plugin-sdk/runtime-config-snapshot.js', '606cb8a3385bb8563627a7243eb63befc1b2ae6ff2352cc6516fff8b26cd6a4f'],
  snapshotOwner: ['runtime-snapshot-Bg5K4JNu.mjs', 'b85b9a0ed62bb3083a08292a378532d1431c540d500662a085e7c9c487c07a53'],
  eviction: ['session-history-eviction-D3LxMp0m.mjs', 'c7f0a00b57ea1d44a3f62e7d66191d8c69d8deb46bdd9a5fb73fd5772bb05f6a'],
};
const urls = new Map();
for (const [id, [name, hash]] of Object.entries(entries)) {
  const file = path.join(dist, name);
  const stat = await fs.lstat(file);
  assert.equal(await fs.realpath(file), file);
  assert.ok(stat.isFile() && !stat.isSymbolicLink());
  assert.equal(createHash('sha256').update(await fs.readFile(file)).digest('hex'), hash);
  urls.set(id, pathToFileURL(file).href);
}
const { closeOpenClawAgentDatabaseByPathAsync } = await import(urls.get('agent'));
const { t: applySessionEntryOperation } = await import(urls.get('entry'));
const { c: resolveMaintenanceConfigFromInput } = await import(urls.get('maintenance'));
const { setRuntimeConfigSnapshot, clearRuntimeConfigSnapshot } = await import(urls.get('snapshot'));

const cfg = JSON.parse(await fs.readFile(configPath, 'utf8'));
assert.equal(cfg.session.maintenance.mode, phase);
assert.equal(cfg.agents.defaults.workspace, path.join(root, 'workspace'));
assert.equal(cfg.gateway.bind, 'loopback');
assert.equal(cfg.browser.enabled, false);
assert.equal(cfg.plugins.enabled, false);
assert.equal(cfg.cron.enabled, false);
assert.equal(cfg.models.catalogRefresh.enabled, false);
assert.equal(Object.keys(cfg.models.providers ?? {}).length, 0);
assert.equal(Object.keys(cfg.channels ?? {}).length, 0);
const maintenance = resolveMaintenanceConfigFromInput(cfg.session.maintenance);
assert.equal(maintenance.mode, phase);
assert.equal(maintenance.maxDiskBytes, cfg.session.maintenance.maxDiskBytes);
assert.equal(maintenance.highWaterBytes, cfg.session.maintenance.highWaterBytes);
assert.equal(maintenance.preserveRecentMs, 3_600_000);

const sessionId = 'l42-ordinary-trigger';
const sessionKey = 'agent:main:explicit:' + sessionId;
function readEntries() {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const cap = db.prepare('SELECT count(*) AS count FROM session_nodes WHERE current_session_id = ?');
    const active = db.prepare('SELECT entry_json FROM session_nodes WHERE session_key = ?');
    return { remainingCap: cap.get('l42-cap').count, active: JSON.parse(active.get(sessionKey)?.entry_json ?? 'null') };
  } finally {
    db.close();
  }
}
async function physicalBytes() {
  const main = await fs.stat(databasePath);
  const wal = await fs.stat(databasePath + '-wal').catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  return main.size + (wal?.size ?? 0);
}

setRuntimeConfigSnapshot(cfg, cfg);
let stage = 'verify-writer-preconditions';
let receipt;
let closed = false;
try {
  const started = readEntries();
  assert.equal(started.remainingCap, 1);
  assert.equal(started.active?.label, phase === 'enforce' ? 'Automatic pressure warn' : undefined);
  assert.ok(await physicalBytes() > maintenance.maxDiskBytes);
  stage = 'commit-one-exact-stock-session-entry';
  const label = 'Automatic pressure ' + phase;
  const operation = { sessionId, label, updatedAt: Date.now() };
  const committed = await applySessionEntryOperation(
    { agentId: 'main', env: process.env, storePath: databasePath, sessionKey },
    { kind: 'fields', patch: operation },
    { fallbackEntry: operation, maintenanceConfig: maintenance },
  );
  assert.equal(committed?.sessionId, sessionId);
  assert.equal(committed.label, label);
  console.log(JSON.stringify({ event: 'ordinary-entry-committed', phase }));

  stage = 'observe-stock-detached-maintenance';
  if (phase === 'enforce') {
    const deadline = performance.now() + 60_000;
    // Do not hold a SQLite reader between polls. An open reader can block the
    // exact checkpoint being verified by the stock disk-maintenance owner.
    for (;;) {
      const bytes = await physicalBytes();
      if (bytes <= maintenance.highWaterBytes && readEntries().remainingCap === 0) break;
      assert.ok(performance.now() < deadline, 'The committed write did not finish automatic cap reclamation.');
      await delay(350);
    }
  } else {
    assert.equal(readEntries().remainingCap, 1);
  }
  stage = 'close-the-owned-database-and-reopen-read-only';
  await closeOpenClawAgentDatabaseByPathAsync(databasePath);
  closed = true;
  const after = readEntries();
  assert.equal(after.active.label, label);
  assert.equal(after.remainingCap, phase === 'warn' ? 1 : 0);
  const bytesAfter = await physicalBytes();
  if (phase === 'enforce') assert.ok(bytesAfter <= maintenance.highWaterBytes);
  receipt = { wroteOneSessionEntry: true, phase, capPresent: after.remainingCap === 1, bytesAfter };
} catch (error) {
  console.log(JSON.stringify({ event: 'ordinary-write-stopped', stage,
    kind: error?.code === 'ERR_ASSERTION' ? 'assertion' : 'runtime-error' }));
  process.exitCode = 1;
} finally {
  try {
    if (!closed) await closeOpenClawAgentDatabaseByPathAsync(databasePath);
  } finally {
    clearRuntimeConfigSnapshot();
  }
}
if (receipt) console.log(JSON.stringify(receipt));
