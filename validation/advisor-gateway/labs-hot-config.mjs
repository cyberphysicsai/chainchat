import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const projectHash = /^hmac-sha256:v1:[A-Za-z0-9_-]{43}$/u;
const expectedPaths = [
  'cloudWorkers.desktop', 'desktop.host.enabled', 'tools.codeMode.enabled',
  'tools.toolSearch.enabled', 'tools.toolSearch.mode',
];
const currentMigrations = {
  modelPolicyAllowlist: true,
  utilityModelSeparation: true,
  skillWorkshopPlugin: true,
  skillLibraryToolSplit: true,
};
const disabled = {
  tools: { codeMode: { enabled: false }, toolSearch: { enabled: false, mode: 'directory' } },
  desktop: { host: { enabled: false } },
  cloudWorkers: { desktop: false },
};
const enabled = {
  tools: { codeMode: { enabled: 'auto' }, toolSearch: { enabled: true, mode: 'tools' } },
  desktop: { host: { enabled: true } },
  cloudWorkers: { desktop: true },
};

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const labsValues = (config = {}) => ({
  tools: { codeMode: { enabled: config.tools?.codeMode?.enabled },
    toolSearch: { enabled: config.tools?.toolSearch?.enabled, mode: config.tools?.toolSearch?.mode } },
  desktop: { host: { enabled: config.desktop?.host?.enabled } },
  cloudWorkers: { desktop: config.cloudWorkers?.desktop },
});

export function createLabsSeed(base, version) {
  // The separate fixture must start with no configured Cloud Worker profiles or desktop service.
  assert.equal(base.desktop, undefined);
  assert.equal(base.cloudWorkers, undefined);
  assert.equal(base.meta?.migrations, undefined);
  assert.match(version, /^2026\.11\.13$/u);
  return {
    ...base,
    gateway: { ...base.gateway, reload: { mode: 'hybrid' } },
    tools: { ...base.tools, ...disabled.tools },
    desktop: { host: { enabled: false, managed: false } },
    cloudWorkers: { desktop: false },
    // This fresh fixture already uses native provider, skill and tool policy.
    // The exact writer otherwise stamps these unrelated migrations on its first patch.
    meta: { ...base.meta, lastTouchedVersion: version, migrations: { ...currentMigrations } },
  };
}

export function createLabsChangeObserver() {
  const accepted = [];
  return {
    onEvent(event) {
      if (event.event !== 'config.changed') return;
      assert.ok(accepted.length < 24, 'Too many config.changed events');
      const { path: changedPath, hash } = event.payload ?? {};
      if (typeof changedPath === 'string' && projectHash.test(hash ?? '')) accepted.push({ changedPath, hash });
    },
    offset() { return accepted.length; },
    sawAfter(offset, configPath, hash) {
      return accepted.slice(offset).some((row) => row.changedPath === configPath && row.hash === hash);
    },
  };
}

function withoutFixtureFields(config) {
  const remaining = structuredClone(config);
  delete remaining.tools.codeMode.enabled;
  delete remaining.tools.toolSearch.enabled;
  delete remaining.tools.toolSearch.mode;
  delete remaining.desktop.host.enabled;
  delete remaining.cloudWorkers.desktop;
  if (remaining.meta) {
    delete remaining.meta.lastTouchedVersion;
    if (!Object.keys(remaining.meta).length) delete remaining.meta;
  }
  return remaining;
}

function classifyFailure(error) {
  if (error?.code === 'ERR_ASSERTION') return 'assertion';
  const message = typeof error?.message === 'string' ? error.message : '';
  if (message.startsWith('Timed out waiting for ')) return 'fixture-timeout';
  if (message.includes('config changed since last load')) return 'stale-base-hash';
  if (message.includes('persisted but was not applied')) return 'persisted-unapplied';
  if (message.includes('persisted and was accepted for restart')) return 'restart-pending';
  if (message.includes('saved but deferred')) return 'deferred';
  if (message.includes('recovery restart is required')) return 'recovery-restart';
  return ['INVALID_REQUEST', 'UNAVAILABLE', 'FORBIDDEN', 'NOT_FOUND'].includes(error?.code)
    ? error.code : 'runtime';
}

export async function verifyLabsHotConfig({
  rpc, waitFor, observer, scratch, configPath, authoredSha256, continuity, assertNoModelWork, mark,
}) {
  let phase = 'labs-initial-baseline';
  const checkpoint = (name) => {
    phase = name;
    mark(name);
  };
  let readFacts, writeFacts, fieldFacts;
  const reportFailure = (scope, error) => console.error(JSON.stringify({ labsHotConfigFailure: scope,
    phase, reason: classifyFailure(error), readFacts, writeFacts, fieldFacts }));
  const root = await fs.realpath(scratch);
  assert.match(path.basename(root), /^cc-advisor-gateway-[0-9a-f]{32}$/u);
  assert.equal(configPath, path.join(root, 'state', 'openclaw.json'));
  assert.equal(await fs.realpath(path.dirname(configPath)), path.dirname(configPath));
  const readDisk = async () => {
    assert.equal(await fs.realpath(configPath), configPath);
    const stat = await fs.lstat(configPath);
    assert.ok(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size < 128 * 1024);
    return fs.readFile(configPath);
  };
  const readConfig = async () => {
    const result = await rpc('config.get', {});
    readFacts = { pathMatches: result.path === configPath, valid: result.valid === true,
      rawHashPresent: projectHash.test(result.hash ?? ''), hasSourceConfig: Boolean(result.sourceConfig),
      configRevisionPresent: projectHash.test(result.configRevisionHash ?? ''),
      appliedRevisionPresent: projectHash.test(result.appliedConfigHash ?? ''),
      revisionsMatch: result.configRevisionHash === result.appliedConfigHash };
    assert.equal(result.path, configPath);
    assert.equal(result.valid, true);
    assert.match(result.hash, projectHash);
    return result;
  };
  const applied = async (hash) => waitFor(async () => {
    const result = await readConfig();
    return result.hash === hash && projectHash.test(result.configRevisionHash ?? '') &&
      result.configRevisionHash === result.appliedConfigHash ? result : null;
  }, 'Labs persisted revision is the active Gateway revision', 20_000);

  const authored = await readDisk();
  assert.equal(sha(authored), authoredSha256);
  const original = JSON.parse(authored);
  assert.deepEqual(labsValues(original), disabled);
  assert.equal(original.gateway.reload.mode, 'hybrid');
  assert.equal(original.desktop.host.managed, false);
  assert.deepEqual(original.meta.migrations, currentMigrations);
  assert.deepEqual(Object.keys(original.cloudWorkers), ['desktop']);
  const protectedSettings = withoutFixtureFields(original);
  const initial = await applied((await readConfig()).hash);
  const initialConnection = continuity();
  assert.ok(Number.isSafeInteger(initialConnection.pid) && initialConnection.pid > 0);
  assert.equal(initialConnection.hellos, 1);
  assertNoModelWork();
  const assertSteady = () => {
    assert.deepEqual(continuity(), initialConnection);
    assertNoModelWork();
  };
  const protectedDiff = (contents) => {
    const watchedRoots = ['agents', 'gateway', 'models', 'plugins', 'tools', 'desktop', 'cloudWorkers', 'meta'];
    return { protectedRootsChanged: watchedRoots.filter((key) => !isDeepStrictEqual(contents[key], protectedSettings[key])),
      otherProtectedChanges: Object.keys({ ...contents, ...protectedSettings }).some((key) =>
        !watchedRoots.includes(key) && !isDeepStrictEqual(contents[key], protectedSettings[key])) };
  };
  const verifyFields = async (snapshot, expected) => {
    const source = labsValues(snapshot.sourceConfig);
    const contents = JSON.parse(await readDisk());
    const disk = labsValues(contents);
    const protectedContents = withoutFixtureFields(contents);
    fieldFacts = { sourceMatches: isDeepStrictEqual(source, expected), diskMatches: isDeepStrictEqual(disk, expected),
      ...protectedDiff(protectedContents) };
    assert.deepEqual(source, expected);
    assert.deepEqual(disk, expected);
    assert.deepEqual(protectedContents, protectedSettings);
  };

  async function commit(base, patch, prefix) {
    checkpoint(`${prefix}-dispatch-config-patch`);
    writeFacts = undefined;
    fieldFacts = undefined;
    const offset = observer.offset();
    const ack = await rpc('config.patch', { baseHash: base, raw: JSON.stringify(patch), response: 'summary' });
    checkpoint(`${prefix}-verify-summary-ack`);
    const changedPaths = Array.isArray(ack.changedPaths) ? ack.changedPaths : [];
    const extraMetadata = ['meta.lastTouchedVersion', 'meta.migrations'];
    writeFacts = { ok: ack.ok === true, pathMatches: ack.path === configPath,
      projectedHashPresent: projectHash.test(ack.hash ?? ''), hashChanged: ack.hash !== base,
      summary: !Object.hasOwn(ack, 'config'), noop: ack.noop === true, restart: Boolean(ack.restart),
      restartPending: ack.restartPending === true,
      sentinelRequiresRestart: ack.sentinel?.payload?.stats?.requiresRestart === true,
      expectedChangedPaths: expectedPaths.filter((key) => changedPaths.includes(key)),
      extraMetadataPaths: extraMetadata.filter((key) => changedPaths.includes(key)),
      otherChangedPathCount: changedPaths.filter((key) => !expectedPaths.includes(key) && !extraMetadata.includes(key)).length };
    assert.equal(ack.ok, true);
    assert.equal(ack.path, configPath);
    assert.match(ack.hash, projectHash);
    assert.notEqual(ack.hash, base);
    assert.equal(Object.hasOwn(ack, 'config'), false);
    assert.equal(ack.noop, undefined);
    assert.equal(ack.restart, undefined);
    assert.notEqual(ack.restartPending, true);
    if (ack.sentinel) assert.equal(ack.sentinel.payload?.stats?.requiresRestart, false);
    const paths = ack.changedPaths.filter((item) => item !== 'meta.lastTouchedVersion');
    assert.deepEqual([...paths].sort(), expectedPaths);
    checkpoint(`${prefix}-await-matching-config-event`);
    await waitFor(() => observer.sawAfter(offset, configPath, ack.hash), 'owned Labs config.changed receipt', 20_000);
    checkpoint(`${prefix}-await-applied-revision`);
    const snapshot = await applied(ack.hash);
    checkpoint(`${prefix}-verify-source-disk-and-continuity`);
    await verifyFields(snapshot, patch);
    assertSteady();
    return snapshot;
  }

  let restoredByOriginalBytes = false;
  let primaryFailure;
  try {
    const next = await commit(initial.hash, enabled, 'activate-labs');
    checkpoint('activate-labs-verify-revision-changed');
    assert.notEqual(next.configRevisionHash, initial.configRevisionHash);
    const enabledBytes = await readDisk();

    checkpoint('stale-labs-cas-is-refused');
    await assert.rejects(
      rpc('config.patch', { baseHash: initial.hash, raw: JSON.stringify(disabled), response: 'summary' }),
      /config changed since last load/u,
    );
    assert.equal((await readConfig()).hash, next.hash);
    assert.equal((await readDisk()).equals(enabledBytes), true);
    assertSteady();
  } catch (error) {
    primaryFailure = error;
    reportFailure('activation', error);
  }

  try {
    checkpoint('restore-labs-check-owned-baseline');
    let current = await readConfig();
    const observedBytes = await readDisk();
    const observed = JSON.parse(observedBytes);
    const restoredProtectedFields = withoutFixtureFields(observed);
    fieldFacts = protectedDiff(restoredProtectedFields);
    assert.deepEqual(restoredProtectedFields, protectedSettings);
    if (observed.tools.codeMode.enabled === 'auto') current = await commit(current.hash, disabled, 'restore-labs');
    checkpoint('restore-labs-verify-disabled-config');
    await verifyFields(current, disabled);

    const canonical = await readDisk();
    if (!canonical.equals(authored)) {
      checkpoint('restore-labs-restore-original-authored-bytes');
      // The stock writer may canonicalize equivalent bytes during the round trip.
      // Restore only this independently verified fixture file, with the watcher alive.
      const staged = path.join(path.dirname(configPath), `.labs-restore-${randomUUID()}.tmp`);
      const offset = observer.offset();
      let owned = false;
      try {
        const writer = await fs.open(staged, 'wx', 0o600);
        owned = true;
        try {
          await writer.writeFile(authored);
          await writer.sync();
        } finally {
          await writer.close();
        }
        assert.equal(await fs.realpath(staged), staged);
        assert.equal((await readConfig()).hash, current.hash);
        assert.equal((await readDisk()).equals(canonical), true);
        await fs.rename(staged, configPath);
        restoredByOriginalBytes = true;
      } finally {
        if (owned) {
          await fs.unlink(staged).catch((error) => { if (error.code !== 'ENOENT') throw error; });
        }
      }
      await waitFor(() => observer.sawAfter(offset, configPath, initial.hash), 'original raw config receipt', 20_000);
    }
    checkpoint('restore-labs-confirm-original-runtime-revision');
    const restored = await applied(initial.hash);
    assert.equal(restored.configRevisionHash, initial.configRevisionHash);
    assert.equal((await readDisk()).equals(authored), true);
    assert.equal(sha(await readDisk()), authoredSha256);
    await verifyFields(restored, disabled);
    assertSteady();
  } catch (error) {
    reportFailure('restore', error);
    if (!primaryFailure) throw error;
  }
  if (primaryFailure) throw primaryFailure;

  return {
    exactInstalledLabsHotConfig: true, summaryCas: true, staleCasRejected: true,
    toolSearchToolsModeApplied: true, codeModeAutoApplied: true, hostDesktopConfigApplied: true,
    cloudWorkerDesktopConfigApplied: true, matchedConfigChanged: true, runtimeRevisionConfirmed: true,
    sameGatewayAndConnection: true, originalOpaqueAndFileHashesRestored: true,
    restoredByOriginalBytes, modelCalls: 0, desktopSessions: 0, cloudWorkersCreated: 0, toolCalls: 0,
  };
}
