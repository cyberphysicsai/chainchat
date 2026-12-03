import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { embeddedBuildInfo } from './candidate-fixture.mjs';

const fixture = path.dirname(fileURLToPath(import.meta.url));
const pin = JSON.parse(await fs.readFile(path.join(fixture, 'source-scope.json')));
const [sourceArg, commit, evidenceArg, browserCacheArg] = process.argv.slice(2);
assert.equal(process.argv.length, 6, 'Use: node qualify.mjs <fresh fork checkout> <candidate commit> <new evidence directory> <browser cache>');
assert.match(commit, /^[a-f0-9]{40}$/u);
assert.equal(commit, pin.candidateCommit, 'The checkout must include the exact audited renderer delta');
assert.equal(process.versions.node, '24.22.3');
const source = await fs.realpath(sourceArg);
const evidence = path.resolve(evidenceArg);
const browserCache = await fs.realpath(browserCacheArg);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const git = (...args) => execFileSync('git', ['--no-optional-locks', '-C', source, ...args]);
const gitText = (...args) => git(...args).toString('utf8').trim();

function verifySource() {
  assert.equal(gitText('rev-parse', 'HEAD'), commit);
  assert.equal(gitText('rev-parse', 'HEAD^{tree}'), pin.candidateTree);
  assert.equal(gitText('rev-parse', 'HEAD^'), pin.baseCommit);
  assert.equal(gitText('rev-parse', `${pin.baseCommit}^{tree}`), pin.baseTree);
  assert.equal(gitText('rev-parse', 'HEAD:pnpm-lock.yaml'), pin.lockBlob);
  assert.equal(sha(git('show', 'HEAD:pnpm-lock.yaml')), pin.lockSha256);
  assert.equal(gitText('rev-parse', 'HEAD:extensions/chainchat/skill/proof-of-interaction'), pin.skillTree);
  assert.equal(gitText('status', '--porcelain', '--untracked-files=all'), '');
  const changes = git('diff', '--name-only', '--no-renames', '-z', pin.baseCommit, commit)
    .toString('utf8').split('\0').filter(Boolean);
  assert.deepEqual(changes, Object.keys(pin.files));
  for (const [name, facts] of Object.entries(pin.files)) {
    assert.equal(gitText('rev-parse', `HEAD:${name}`), facts.blob, name);
    assert.equal(sha(git('show', `HEAD:${name}`)), facts.sha256, name);
  }
  return gitText('rev-parse', 'HEAD^{tree}');
}

async function hashUi(ui, dir = ui, files = {}) {
  for (const entry of (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const filename = path.join(dir, entry.name);
    assert.equal(await fs.realpath(filename), filename);
    if (entry.isDirectory()) {
      await hashUi(ui, filename, files);
    } else {
      assert.ok(entry.isFile());
      const name = path.relative(ui, filename).split(path.sep).join('/');
      assert.match(name, /^[a-zA-Z0-9._/-]+$/u);
      files['control-ui/' + name] = sha(await fs.readFile(filename));
    }
  }
  return files;
}

function runNode(args, cwd, env, timeout) {
  const result = spawnSync(process.execPath, args, { cwd, env, windowsHide: true, stdio: 'inherit', timeout });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  return result.status;
}

const delta = await fs.readFile(path.join(fixture, 'renderer.patch'));
assert.equal(sha(delta), pin.deltaSha256);
const tree = verifySource();
const timestamp = new Date(gitText('show', '-s', '--format=%cI', commit)).toISOString();
assert.equal(timestamp, pin.candidateBuildTimestamp);
const ui = path.join(source, 'dist', 'control-ui');
await assert.rejects(fs.lstat(ui), { code: 'ENOENT' });
await fs.mkdir(evidence);
assert.equal(await fs.realpath(evidence), evidence);
const home = await fs.mkdtemp(path.join(evidence, 'cc-renderer-home-'));
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  /^(?:PATH|Path|SYSTEMROOT|SystemRoot|WINDIR|SystemDrive|COMSPEC|ComSpec|PATHEXT|RUNNER_TRACKING_ID)$/u.test(name)));
Object.assign(env, {
  HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home, TMPDIR: home,
  PLAYWRIGHT_BROWSERS_PATH: browserCache, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
  CI: '1', NODE_ENV: 'production', NODE_DISABLE_COMPILE_CACHE: '1',
  OPENCLAW_CONTROL_UI_RELEASE_BUILD: '1', OPENCLAW_BUILD_CACHE: '0',
  OPENCLAW_BUILD_TIMESTAMP: timestamp, GIT_COMMIT: commit,
});
try {
  assert.equal(runNode([path.join(source, 'scripts', 'ui.js'), 'build'], source, env, 900_000), 0);
  assert.equal(verifySource(), tree);
  const files = await hashUi(ui);
  assert.ok(files['control-ui/index.html']);
  const build = embeddedBuildInfo(await fs.readFile(path.join(ui, 'index.html'), 'utf8'));
  assert.equal(build.commit, commit);
  assert.equal(build.version, '2026.11.13');
  assert.equal(build.builtAt, env.OPENCLAW_BUILD_TIMESTAMP);
  assert.equal(build.release, true);
  const manifest = { source: commit, tree, lockSha256: pin.lockSha256, deltaSha256: pin.deltaSha256,
    buildId: build.buildId, nodeVersion: process.versions.node, files };
  const manifestFile = path.join(evidence, 'ui-manifest.json');
  const manifestBytes = Buffer.from(JSON.stringify(manifest) + '\n');
  await fs.writeFile(manifestFile, manifestBytes, { flag: 'wx' });
  const manifestSha256 = sha(manifestBytes);
  console.log(JSON.stringify({ canonicalControlUi: true, source: commit, tree, manifestSha256,
    assets: Object.keys(files).length, buildId: build.buildId }));

  const results = {};
  for (const scenario of ['markdown', 'reconnect', 'sidebar', 'tool-activity']) {
    const scratch = path.join(home, 'cc-ui-' + randomUUID());
    await fs.mkdir(scratch);
    const isolated = { ...env };
    for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR']) {
      isolated[key] = scratch;
    }
    results[scenario] = runNode([path.join(fixture, `${scenario}.mjs`), source, manifestFile, manifestSha256],
      scratch, isolated, 90_000);
  }
  assert.equal(verifySource(), tree);
  assert.equal(sha(await fs.readFile(manifestFile)), manifestSha256);
  assert.deepEqual(await hashUi(ui), files);
  console.log(JSON.stringify({ candidateBrowserFixtures: results, source: commit, manifestSha256 }));
  assert.deepEqual(results, { markdown: 0, reconnect: 0, sidebar: 0, 'tool-activity': 0 });
} finally {
  assert.equal(path.dirname(await fs.realpath(home)), evidence);
  assert.match(path.basename(home), /^cc-renderer-home-[a-zA-Z0-9]+$/u);
  await fs.rm(home, { recursive: true, force: true });
}
