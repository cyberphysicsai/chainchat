import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const missing = async (path) => assert.rejects(fs.lstat(path), { code: 'ENOENT' });
const privateDevices = ['/dev/null', '/dev/zero', '/dev/random', '/dev/urandom'];
const maskedProc = [
  '/proc/kcore', '/proc/keys', '/proc/timer_list', '/proc/sysrq-trigger',
  '/proc/kallsyms', '/proc/iomem', '/proc/ioports',
];

function mountRecord(line) {
  const parts = line.split(' ');
  const separator = parts.indexOf('-');
  assert.ok(separator >= 6);
  return {
    point: parts[4],
    options: new Set(parts[5].split(',')),
    type: parts[separator + 1],
  };
}

export function verifiedMounts(raw, root) {
  const readOnly = ['/', '/proc', '/proc/sys', root + '/install/releases/2.0.3', root + '/probe'];
  const onlyWr = root + '/state';
  const mounts = raw.trimEnd().split('\n').map(mountRecord);
  const used = new Set();
  for (const { point, options, type } of mounts) {
    assert.ok(!used.has(point));
    used.add(point);
    if (point === onlyWr) {
      for (const flag of ['rw', 'nosuid', 'nodev', 'noexec']) assert.ok(options.has(flag));
    } else if (readOnly.includes(point) || maskedProc.includes(point)) {
      assert.ok(options.has('ro') && options.has('nosuid') && options.has('nodev'));
      if (point.startsWith('/proc')) assert.ok(options.has('noexec'));
    } else {
      // Device endpoints are explicit private pseudo-device binds, with no
      // host /dev or other platform mounts visible through the chroot.
      assert.ok(privateDevices.includes(point) && options.has('ro') && options.has('nosuid') && options.has('noexec'));
    }
    if (point === '/proc') assert.equal(type, 'proc');
  }
  for (const point of [...readOnly, ...privateDevices, ...maskedProc, onlyWr]) assert.ok(used.has(point));
  return mounts.length;
}

// Run before any stock import. The stage numbers here deliberately say nothing
// about the connect/catalog result. A dedicated native guard must already have
// tested direct socket syscalls and closed all inherited non-stdio descriptors.
export async function verifyConfinement(root, hostNamespaces, outsidePid) {
  assert.match(root, /^\/opt\/cc-l43-codex\.[a-zA-Z0-9]{8}$/u);
  assert.equal(process.platform, 'linux');
  assert.equal(process.pid, 1);
  assert.ok(!process.execArgv.some((argument) => /^--(?:allow-|permission|inspect)/u.test(argument)));
  assert.ok(!('NODE_OPTIONS' in process.env) && !('NODE_DEBUG_NATIVE' in process.env));
  const expected = JSON.parse(await fs.readFile('/fixture/preparation.json', 'utf8'));
  const actualRoot = await fs.stat('/', { bigint: true });
  assert.equal(String(actualRoot.dev), expected.rootDevice);
  assert.equal(String(actualRoot.ino), expected.rootInode);
  assert.equal(os.userInfo().username, 'fixture');
  assert.equal(process.getuid(), expected.uid);
  assert.equal(process.getgid(), expected.gid);
  assert.equal(process.cwd(), root + '/state/workspace');
  assert.equal(os.homedir(), root + '/state/home');
  assert.equal(os.hostname(), 'chainchat-fixture');
  const status = await fs.readFile('/proc/self/status', 'utf8');
  for (const key of ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb']) {
    assert.match(status, new RegExp(`^${key}:\\s+0+$`, 'm'));
  }
  assert.match(status, /^NoNewPrivs:\s+1$/m);
  assert.match(status, /^Seccomp:\s+2$/m);
  assert.match(status, /^Groups:[ \t]*$/m);
  assert.match(status, /^PPid:\s+0$/m);
  assert.equal(await fs.readlink('/proc/self/root'), '/');
  for (const kind of ['net', 'mnt', 'pid', 'ipc', 'uts']) {
    assert.match(hostNamespaces[kind], new RegExp(`^${kind}:\\[\\d+\\]$`, 'u'));
    assert.notEqual(await fs.readlink('/proc/self/ns/' + kind), hostNamespaces[kind]);
  }
  // The host PID used as a negative is supplied by the fixture preparer and
  // always greater than the freshly initialized PID namespace's task count.
  assert.ok(Number.isSafeInteger(outsidePid) && outsidePid > 64);
  const outside = await fs.readdir('/proc', { withFileTypes: true });
  assert.ok(outside.filter((entry) => /^\d+$/u.test(entry.name)).every((entry) => Number(entry.name) <= 64));
  await missing('/proc/' + outsidePid);
  const count = verifiedMounts(await fs.readFile('/proc/self/mountinfo', 'utf8'), root);
  const etcNames = ['group', 'hosts', 'machine-id', 'nsswitch.conf', 'passwd'];
  assert.deepEqual((await fs.readdir('/etc')).sort(), etcNames);
  for (const name of etcNames) {
    assert.equal(sha256(await fs.readFile('/etc/' + name)), expected.syntheticEtcFiles[name]);
  }
  assert.equal(sha256(await fs.readFile('/proc/sys/kernel/random/boot_id')), expected.syntheticBootIdFileSha256);
  const release = root + '/install/releases/2.0.3';
  assert.match(expected.nativeAddonMember, /^[A-Za-z0-9._-]+\.node$/u);
  const admittedExecutables = {
    '/usr/bin/setpriv': expected.setprivSha256,
    '/fixture/normal-probe-guard': expected.guardSha256,
    [release + '/node/bin/node']: expected.installedNodeSha256,
    [release + '/node_modules/@openclaw/fs-safe-linux-x64-gnu/' + expected.nativeAddonMember]: expected.nativeAddonSha256,
  };
  const sonames = Object.keys(expected.readOnlyOsLibraries);
  assert.ok(sonames.length > 0 && sonames.length <= 14 && sonames.includes('ld-linux-x86-64.so.2'));
  const libraryPath = '/usr/lib/x86_64-linux-gnu/';
  assert.deepEqual((await fs.readdir(libraryPath)).sort(), [...sonames].sort());
  for (const [name, digest] of Object.entries(expected.readOnlyOsLibraries)) {
    assert.match(name, /^[a-z0-9+_.-]+$/u);
    admittedExecutables[libraryPath + name] = digest;
  }
  for (const [filename, digest] of Object.entries(admittedExecutables)) {
    assert.match(digest, /^[a-f0-9]{64}$/u);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(filename)) hash.update(chunk);
    assert.equal(hash.digest('hex'), digest);
  }
  for (const dir of ['/home', '/root', '/run', '/tmp', root + '/state/home']) assert.deepEqual(await fs.readdir(dir), []);
  for (const path of ['/run/docker.sock', '/run/dbus/system_bus_socket', '/run/systemd/private',
    '/etc/resolv.conf', '/etc/environment', '/etc/ssh', '/mnt', '/var/run',
    root + '/state/codex-home/auth.json', root + '/state/codex-home/.credentials.json']) await missing(path);
  for (const dir of ['/', '/etc', '/fixture', '/run', release, root + '/probe']) {
    await assert.rejects(async () => {
      const sentinel = dir.replace(/\/$/u, '') + '/.chainchat-write-boundary-probe';
      const handle = await fs.open(sentinel, 'wx', 0o600);
      try { await handle.close(); }
      finally { await fs.unlink(sentinel); }
    }, (error) => ['EROFS', 'EACCES', 'EPERM'].includes(error.code));
  }
  const writable = root + '/state/.chainchat-write-boundary-probe';
  const file = await fs.open(writable, 'wx', 0o600);
  try { await file.writeFile('synthetic write control\n', 'utf8'); }
  finally {
    await file.close();
    await fs.unlink(writable);
  }
  return {
    normalNodeLaunch: true, privatePidAndRoot: true, syntheticIdentity: true,
    emptyHomesAndRuntime: true, mountCount: count, osLibraryCount: sonames.length, onlyFixtureStateWritable: true,
  };
}
