import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

assert.equal(process.versions.node, '24.22.3');
assert.equal(process.platform, 'linux');
assert.equal(process.argv.length, 6);
assert.equal(process.env.CHAINCHAT_OWNED_XVFB, '1');
const fixture = path.dirname(fileURLToPath(import.meta.url));
const [source, manifestFile, browserCache] = await Promise.all(process.argv.slice(2, 5).map(name => fs.realpath(name)));
const expectedManifestSha256 = process.argv[5];
const commit = 'c8fb7d547db1af6a2669e4ff816e52f1915c64d6';
const tree = '288a28ae4aac5d093adfe2c16b6ad4350f6774e2';
const verify = () => {
  const answer = JSON.parse(execFileSync('python', ['-B', path.join(fixture, 'source.py'), '--verify', source],
    { encoding: 'utf8', timeout: 20_000 }));
  assert.equal(answer.source, commit);
  assert.equal(answer.tree, tree);
};
const manifestHash = async () => createHash('sha256').update(await fs.readFile(manifestFile)).digest('hex');
assert.match(expectedManifestSha256, /^[a-f0-9]{64}$/u);
assert.equal(await manifestHash(), expectedManifestSha256);
verify();
// Chromium appends its ProcessSingleton directory and Unix socket to TMPDIR.
const scratchParent = await fs.realpath('/tmp');
const scratch = path.join(scratchParent, 'cc-ui-' + randomUUID());
assert.ok(Buffer.byteLength(path.join(scratch, 'org.chromium.Chromium.XXXXXX', 'SingletonSocket')) < 108);
await fs.mkdir(scratch, { mode: 0o700 });
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  /^(?:PATH|DISPLAY|XAUTHORITY|CHAINCHAT_OWNED_XVFB|CHAINCHAT_XVFB_ROOT|CHAINCHAT_STATUS_CAPTURE)$/u.test(name)));
for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR']) env[name] = scratch;
Object.assign(env, { NODE_ENV: 'production', NODE_DISABLE_COMPILE_CACHE: '1', PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
  PLAYWRIGHT_BROWSERS_PATH: browserCache, GIT_COMMIT: commit, CI: '1' });
try {
  const result = spawnSync(process.execPath,
    [path.join(fixture, 'preview-native-status.mjs'), source, manifestFile, expectedManifestSha256],
    { cwd: scratch, env, stdio: 'inherit', timeout: 105_000 });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0);
  assert.equal(await manifestHash(), expectedManifestSha256);
  verify();
} finally {
  assert.equal(await fs.realpath(scratch), scratch);
  assert.equal(path.dirname(scratch), scratchParent);
  assert.match(path.basename(scratch), /^cc-ui-[a-f0-9-]{36}$/u);
  await fs.rm(scratch, { recursive: true, force: true });
}
