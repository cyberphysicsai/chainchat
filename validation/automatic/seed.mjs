import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const [release, root] = process.argv.slice(2);
assert.equal(process.platform, 'win32');
assert.equal(process.cwd(), root);
assert.equal(await fs.realpath(root), root);
assert.match(path.basename(root), /^cc-l42-archive-pressure-[\w-]+$/u);
const state = path.join(root, 'state');
assert.equal(process.env.OPENCLAW_STATE_DIR, state);
assert.equal(process.env.USERPROFILE, path.join(root, 'home'));
assert.equal(await fs.realpath(process.execPath), path.join(release, 'node', 'node.exe'));

const modules = {
  agent: ['openclaw-agent-db-mkZg1VlN.mjs', 'f5bc938b086540b63d3f01f3cc18cdbd4ef055897369a321f0c23fb58d88d8b8'],
  scope: ['session-accessor.sqlite-scope-BjwLLmjk.mjs', '7956d9858c3b3a4cbd44d8f7b32bf54ce8670ba0c3f85fecb78f97ef8f07f9f2'],
  row: ['session-accessor.sqlite-entry-store-BaMbh1zI.mjs', '4be4955c5f3e97f5bd294727d6969ad5af516c0b05c6ca5cff380a30182f75c7'],
  append: ['session-accessor.sqlite-transcript-message-append-CyX2baSp.mjs', 'f90913b198c5f5515545de98a5155439792f90e65188677d7452ab5ee0f18123'],
  measure: ['disk-budget-CxgmbnzX.mjs', 'ecef8646178be357d0941f338541d8fbfc1ec1adeffdb776466d2fb373e4c5b7'],
};
const dist = path.join(release, 'node_modules', 'openclaw', 'dist');
async function load([name, hash]) {
  const filename = path.join(dist, name);
  assert.equal(await fs.realpath(filename), filename);
  assert.equal(createHash('sha256').update(await fs.readFile(filename)).digest('hex'), hash);
  return import(pathToFileURL(filename).href);
}
const { resolveOpenClawAgentSqlitePath, runOpenClawAgentWriteTransaction, closeOpenClawAgentDatabaseByPathAsync } = await load(modules.agent);
const { resolveSqliteTranscriptScope, toDatabaseOptions } = await load(modules.scope);
const { s: writeSessionEntry } = await load(modules.row);
const { n: appendTranscriptMessageInTransaction } = await load(modules.append);
const { c: measureSessionPhysicalDiskUsage } = await load(modules.measure);
const agentId = 'main';
const options = { agentId, env: process.env };
const database = resolveOpenClawAgentSqlitePath(options);
assert.equal(database, path.join(state, 'agents', 'main', 'agent', 'openclaw-agent.sqlite'));
const now = Date.now();
const hour = 60 * 60 * 1000;
const old = now - 2 * hour;
const transcript = Buffer.concat(Array.from({ length: 6400 }, (_, index) =>
  createHash('sha256').update('synthetic-archive-' + index).digest())).toString('base64');
const candidates = [
  { id: 'manual', at: old - 20 * 60 * 1000, archiveReason: 'manual', text: 'Manual protected. ' + transcript.slice(0, 9224) },
  { id: 'legacy', at: old - 10 * 60 * 1000, text: 'Legacy protected. ' + transcript.slice(0, 9230) },
  ...Array.from({ length: 70 }, (_, index) => ({ id: 'legacy-page-' + index, at: old - 60_000 + index })),
  { id: 'cap-pinned', at: old + 100, archiveReason: 'active-session-cap', pinned: true, text: 'Pinned protected.' },
  { id: 'cap', at: old + 200, archiveReason: 'active-session-cap', text: transcript },
  { id: 'cap-recent', at: now, archiveReason: 'active-session-cap', text: 'Recent protected.' },
];
const first = resolveSqliteTranscriptScope({ ...options, storePath: database,
  sessionKey: 'agent:main:explicit:l42-cap', sessionId: 'l42-cap' });
const admitted = toDatabaseOptions(first);
assert.equal(admitted.path, database);
try {
  runOpenClawAgentWriteTransaction(owner => {
    assert.equal(owner.path, database);
    assert.equal(owner.db.prepare('SELECT COUNT(*) AS count FROM session_nodes').get().count, 0);
    for (const fixture of candidates) {
      const sessionId = 'l42-' + fixture.id;
      const sessionKey = 'agent:main:explicit:' + sessionId;
      const scope = resolveSqliteTranscriptScope({ ...options, storePath: database, sessionId, sessionKey });
      assert.equal(toDatabaseOptions(scope).path, database);
      writeSessionEntry(owner, sessionKey, { sessionId, updatedAt: fixture.at });
      if (fixture.text) {
        const appended = appendTranscriptMessageInTransaction(owner, scope, {
          message: { role: 'user', content: fixture.text },
        });
        assert.equal(appended?.result.appended, true);
      }
      writeSessionEntry(owner, sessionKey, { sessionId, updatedAt: fixture.at, archivedAt: fixture.at,
        ...(fixture.pinned ? { pinnedAt: fixture.at } : {}),
        ...(fixture.archiveReason ? { archiveReason: fixture.archiveReason } : {}),
      });
    }
  }, admitted);
} finally {
  await closeOpenClawAgentDatabaseByPathAsync(database);
}
const db = new DatabaseSync(database);
try {
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const pages = db.prepare('PRAGMA freelist_count').get().freelist_count;
  assert.ok(Number.isSafeInteger(pages) && pages >= 0);
  if (pages) db.exec('PRAGMA incremental_vacuum(' + pages + ')');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
} finally {
  db.close();
}
assert.equal(await fs.realpath(database), database);
const physical = await measureSessionPhysicalDiskUsage(database);
assert.ok(Number.isSafeInteger(physical.totalBytes) && physical.totalBytes > 128 * 1024);
assert.equal(physical.databaseWalBytes, 0);
console.log(JSON.stringify({ seedPhysicalBytes: physical.totalBytes, seededArchivedRows: candidates.length,
  stockSqliteWrites: true, checkpointedSeed: true }));
