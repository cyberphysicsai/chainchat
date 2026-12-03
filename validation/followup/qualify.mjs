import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { embeddedBuildInfo } from './embedded-build-info.mjs';

const fixture = path.dirname(fileURLToPath(import.meta.url));
const [sourceArg, evidenceArg, browserCacheArg] = process.argv.slice(2);
assert.equal(process.argv.length, 5);
assert.equal(process.versions.node, '24.22.3');
const source = await fs.realpath(sourceArg);
const evidence = path.resolve(evidenceArg);
const browserCache = await fs.realpath(browserCacheArg);
const sha = value => createHash('sha256').update(value).digest('hex');
const verifySource = () => JSON.parse(execFileSync('python', [
  '-B', path.join(fixture, 'source.py'), '--verify', source,
], { encoding: 'utf8' }));
const pin = verifySource();
const timestamp = new Date(execFileSync('git',
  ['-C', source, 'show', '-s', '--format=%cI', pin.source], { encoding: 'utf8' }).trim()).toISOString();
const ui = path.join(source, 'dist', 'control-ui');
await assert.rejects(fs.lstat(ui), { code: 'ENOENT' });

async function hashUi(directory, files) {
  for (const entry of (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name, 'en'))) {
    const filename = path.join(directory, entry.name);
    assert.equal(await fs.realpath(filename), filename);
    if (entry.isDirectory()) {
      await hashUi(filename, files);
    } else {
      assert.ok(entry.isFile());
      const name = path.relative(ui, filename).split(path.sep).join('/');
      assert.match(name, /^[a-zA-Z0-9._/-]+$/u);
      files['control-ui/' + name] = sha(await fs.readFile(filename));
    }
  }
  return files;
}

function run(args, cwd, env, timeout) {
  const result = spawnSync(process.execPath, args, { cwd, env, stdio: 'inherit', windowsHide: true, timeout });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  return result.status;
}

await fs.mkdir(evidence);
assert.equal(await fs.realpath(evidence), evidence);
const home = await fs.mkdtemp(path.join(evidence, 'cc-followup-home-'));
const homeKeys = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR'];
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(?:PATH|Path|SYSTEMROOT|SystemRoot|WINDIR|SystemDrive|COMSPEC|ComSpec|PATHEXT|RUNNER_TRACKING_ID)$/u.test(key)));
for (const key of homeKeys) env[key] = home;
Object.assign(env, {
  PLAYWRIGHT_BROWSERS_PATH: browserCache, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
  CI: '1', NODE_ENV: 'production', NODE_DISABLE_COMPILE_CACHE: '1',
  OPENCLAW_CONTROL_UI_RELEASE_BUILD: '1', OPENCLAW_BUILD_CACHE: '0',
  OPENCLAW_BUILD_TIMESTAMP: timestamp, GIT_COMMIT: pin.source,
  CHAINCHAT_RENDERER_CANDIDATE_TREE: pin.tree,
});

try {
  assert.equal(run([path.join(source, 'scripts', 'ui.js'), 'build'], source, env, 900_000), 0);
  assert.deepEqual(verifySource(), pin);
  const files = await hashUi(ui, {});
  const build = embeddedBuildInfo(await fs.readFile(path.join(ui, 'index.html'), 'utf8'));
  assert.equal(build.commit, pin.source);
  assert.equal(build.version, '2026.11.13');
  assert.equal(build.builtAt, timestamp);
  assert.equal(build.release, true);
  const manifest = { ...pin, buildId: build.buildId, nodeVersion: process.versions.node, files };
  const manifestFile = path.join(evidence, 'ui-manifest.json');
  const manifestBytes = Buffer.from(JSON.stringify(manifest) + '\n');
  await fs.writeFile(manifestFile, manifestBytes, { flag: 'wx' });
  const manifestSha256 = sha(manifestBytes);
  console.log(JSON.stringify({ canonicalFollowupRenderer: true, source: pin.source, tree: pin.tree,
    assets: Object.keys(files).length, manifestSha256, buildId: build.buildId }));

  const results = {};
  const scenarios = ['checkout-links'];
  for (const scenario of scenarios) {
    const scratch = path.join(home, 'cc-ui-' + randomUUID());
    await fs.mkdir(scratch);
    const isolated = { ...env };
    for (const key of homeKeys) isolated[key] = scratch;
    results[scenario] = run([path.join(fixture, scenario + '.mjs'), source, manifestFile, manifestSha256],
      scratch, isolated, 110_000);
  }
  assert.deepEqual(verifySource(), pin);
  assert.equal(sha(await fs.readFile(manifestFile)), manifestSha256);
  assert.deepEqual(await hashUi(ui, {}), files);
  console.log(JSON.stringify({ candidateBrowserFixtures: results, source: pin.source, manifestSha256 }));
  const testHome = path.join(home, 'gateway-' + randomUUID());
  await fs.mkdir(testHome);
  const testEnv = { ...env, NODE_ENV: 'test' };
  for (const key of homeKeys) testEnv[key] = testHome;
  const vitest = path.join(source, 'node_modules/vitest/vitest.mjs');
  const unit = run([
    '--max-old-space-size=2000', vitest, 'run', '--config', 'test/vitest/vitest.ui-isolated.config.ts',
    '--maxWorkers=1', '--no-passWithNoTests', 'ui/src/pages/chat/components/chat-transcript-invalidation.test.ts',
    '-t', 'updates settled GitHub links',
  ], source, testEnv, 160_000);
  console.log(JSON.stringify({ checkoutTranscriptInvalidation: unit, source: pin.source }));
  const gateway = run([
    '--max-old-space-size=2500', vitest, 'run', '--config', 'test/vitest/vitest.gateway-database-workers.config.ts',
    '--maxWorkers=1', '--no-file-parallelism', '--no-passWithNoTests',
    'src/gateway/control-ui-session-prs-branch.test.ts', 'src/gateway/control-ui-session-prs-host.test.ts',
    'src/gateway/control-ui-session-prs-publication.test.ts', 'src/gateway/control-ui-session-prs-retention.test.ts',
    'src/gateway/control-ui-session-prs.test.ts',
  ], source, testEnv, 840_000);
  console.log(JSON.stringify({ canonicalCheckoutGatewayTests: gateway, source: pin.source }));
  assert.deepEqual(results, Object.fromEntries(scenarios.map(scenario => [scenario, 0])));
  assert.equal(unit, 0);
  assert.equal(gateway, 0);
} finally {
  assert.equal(path.dirname(await fs.realpath(home)), evidence);
  assert.match(path.basename(home), /^cc-followup-home-[a-zA-Z0-9]+$/u);
  await fs.rm(home, { recursive: true, force: true });
}
