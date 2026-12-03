import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import dns from 'node:dns/promises';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { Server, Socket } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread } from 'node:worker_threads';

// Use the same registered-pipe ownership check as the installed credential fixture,
// tightening its TCP allowance to this fixture's single literal Gateway endpoint.
const scratch = realpathSync(process.env.CHAINCHAT_FIXTURE_SCRATCH);
assert.match(path.basename(scratch), /^cc-github-preview-rpc-[0-9a-f]{32}$/u);
const brokerEntry = realpathSync(process.env.CHAINCHAT_FIXTURE_BROKER_ENTRY);
const packageRoot = path.resolve(brokerEntry, '..', '..', '..', '..');
const foreground = path.join(packageRoot, 'openclaw.mjs').toLowerCase();
const program = process.argv[1] ? path.resolve(process.argv[1]).toLowerCase() : '';
const isGateway = program === foreground && process.argv[2] === 'gateway' && process.argv[3] === 'run';
const nonce = process.env.CHAINCHAT_FIXTURE_BROKER_NONCE;
assert.match(nonce, /^[0-9a-f]{32}$/u);
assert.equal(brokerEntry, path.join(packageRoot, 'dist', 'process', 'spawn-broker', 'worker.js'));
const sha = value => createHash('sha256').update(value).digest('hex');
const clientName = 'resource-client-DY7p-12y.mjs';
const lifecycleName = 'worker-native-lifecycle-BGULPPz3.mjs';
const catalog = 'official-external-plugin-catalog-hosted-Htcb6Cxb.mjs';
const fetchGuard = 'fetch-guard-B_7-F5Lc.mjs';
const ssrf = 'ssrf-BzkUH7oD.mjs';
for (const [file, digest] of [
  [brokerEntry, '03105e4edb9a32530ee8b044ef0a50a6291cab6a337b8e88a61affbcbf9c6a5c'],
  [path.join(packageRoot, 'dist', clientName), '9a9924f09ad430bb4b4941959982682e4b070eeae74aacd08222cdf2db4c7c36'],
  [path.join(packageRoot, 'dist', lifecycleName), 'a474aab7e0e120a41ee3ce650fcf19960437ef4520e39d7d3fbc583f0a11c03b'],
  [path.join(packageRoot, 'dist', catalog), 'f913a08ff2a19db398bfc682fd9321c24f4ba0961f703b9b141920fd6c86cbc7'],
  [path.join(packageRoot, 'dist', fetchGuard), 'b905b290e513cfe84e7a7baefb4dd4bcf47c8105a030dbafa913e6ac920345a6'],
  [path.join(packageRoot, 'dist', ssrf), 'a73e4048c58852ff52eb79d327a125d410e3551c20fe66e6e5c4f52ab410a2dd'],
]) {
  assert.equal(realpathSync(file), file);
  assert.equal(sha(readFileSync(file)), digest);
}
const expectedPort = Number(process.env.CHAINCHAT_FIXTURE_GATEWAY_PORT);
assert.ok(Number.isSafeInteger(expectedPort) && expectedPort >= 1024 && expectedPort <= 65535);
const brokerPipe = /^\\\\\.\\pipe\\oc-br-[0-9a-f]{64}$/u;
const endpointOf = input => typeof input === 'object' ? input?.path : input;
const ownerFile = digest => path.join(scratch, `wss-broker-${digest}.owner`);
let pendingEndpoint;
let connectionReported = false;
let tcpDenialReported = false;

function deny(kind) {
  process.stderr.write('CHAINCHAT_FIXTURE_NETWORK_BLOCKED ' + kind + '\n');
  throw new Error('The fixture permits only its own loopback endpoint and registered broker pipes');
}

function reportDeniedTcp(input, host, port) {
  if (tcpDenialReported) return;
  tcpDenialReported = true;
  const address = typeof host === 'string' ? host.toLowerCase() : '';
  const target = ['127.0.0.1', '::1', 'localhost'].includes(address) ? 'loopback'
    : address === 'clawhub.ai' ? 'official-catalog'
    : address === 'api.github.com' ? 'github-api'
    : address.endsWith('.test') ? 'fixture-dns-name'
    : address ? 'other' : 'missing';
  const frames = [];
  let undici = false;
  for (const line of (new Error().stack ?? '').split('\n')) {
    if (line.includes('node:internal/deps/undici/') || /[\\/]node_modules[\\/]undici[\\/]/u.test(line)) undici = true;
    const frame = /(file:\/\/\/[^()\r\n]+):(\d{1,7}):(\d{1,7})\)?$/u.exec(line);
    if (!frame || frames.length >= 3) continue;
    let file;
    try { file = fileURLToPath(frame[1]); } catch { continue; }
    const relative = path.relative(packageRoot, file);
    const name = path.basename(file);
    if (!relative.startsWith('dist' + path.sep) || !/^[a-z0-9_.-]{1,96}\.(?:mjs|js)$/iu.test(name)) continue;
    frames.push({ name, line: Number(frame[2]), column: Number(frame[3]) });
  }
  const fields = ['host', 'hostname', 'servername', 'port', 'path', 'lookup']
    .filter(field => input && typeof input === 'object' && Object.hasOwn(input, field));
  process.stderr.write('CHAINCHAT_WSS_TCP_DENIAL ' + JSON.stringify({ target,
    port: Number(port) === expectedPort ? 'fixture' : Number(port) === 443 ? 'https' : Number(port) === 80 ? 'http' : 'other',
    undici, fields, frames }) + '\n');
}

function runtimeFrames(limit) {
  const frames = [];
  for (const line of (new Error().stack ?? '').split('\n')) {
    const frame = /(file:\/\/\/[^()\r\n]+):(\d{1,7}):(\d{1,7})\)?$/u.exec(line);
    if (!frame) continue;
    let file;
    try { file = fileURLToPath(frame[1]); } catch { continue; }
    if (!file.startsWith(path.join(packageRoot, 'dist') + path.sep)) continue;
    frames.push([file, Number(frame[2]), Number(frame[3])]);
    if (frames.length === limit) break;
  }
  return frames;
}

function canWaitForOwnedBroker(digest) {
  if (!isGateway) return false;
  const frames = runtimeFrames(3);
  const matches = (index, name, line, column) => frames[index]?.[0] === path.join(packageRoot, 'dist', name) &&
    frames[index][1] === line && frames[index][2] === column;
  if (!matches(0, clientName, 5, 1472)) return false;
  if (pendingEndpoint !== undefined) return pendingEndpoint === digest;
  if (!matches(1, clientName, 5, 2250) || !matches(2, lifecycleName, 11, 5539)) return false;
  pendingEndpoint = digest;
  process.stderr.write('CHAINCHAT_WSS_BROKER_WAIT\n');
  return true;
}

if (isGateway && isMainThread) {
  const lookup = dns.lookup;
  let catalogReported = false;
  dns.lookup = async function (hostname, options) {
    if (hostname === '127.0.0.1') return lookup.call(this, hostname, options);
    const frames = runtimeFrames(10);
    const dist = path.join(packageRoot, 'dist');
    const resolveIndex = frames.findIndex(([file, line]) => file === path.join(dist, ssrf) && line === 5);
    const guardIndex = frames.findIndex(([file]) => file === path.join(dist, fetchGuard));
    const catalogIndex = frames.findIndex(([file, line, column]) =>
      file === path.join(dist, catalog) && line === 3 && column >= 8056 && column <= 8094);
    if (hostname !== 'clawhub.ai' || !options || typeof options !== 'object' ||
        Object.keys(options).length !== 1 || options.all !== true ||
        resolveIndex < 0 || guardIndex <= resolveIndex || catalogIndex <= guardIndex) {
      return deny('unexpected-dns-lookup');
    }
    if (!catalogReported) process.stderr.write('CHAINCHAT_WSS_CATALOG_OFFLINE\n');
    catalogReported = true;
    // This optional stock catalog behaves as offline. There is no DNS or outbound connection.
    throw Object.assign(new Error('No outside catalog in the WSS fixture'), { code: 'ENOTFOUND' });
  };
}

function publishOwner(file, record) {
  const directory = file + '.publish';
  mkdirSync(directory, { mode: 0o700 });
  assert.equal(realpathSync(directory), directory);
  const staged = path.join(directory, 'owner');
  try {
    let present = true;
    try { lstatSync(file); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      present = false;
    }
    assert.equal(present, false);
    writeFileSync(staged, record, { flag: 'wx', mode: 0o600 });
    renameSync(staged, file);
  } finally {
    try { unlinkSync(staged); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    rmdirSync(directory);
  }
}

const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  const input = args[0];
  const endpoint = endpointOf(input);
  if (typeof endpoint === 'string' && brokerPipe.test(endpoint)) {
    if (program !== brokerEntry.toLowerCase()) {
      return deny('unexpected-pipe-server');
    }
    const digest = sha(endpoint);
    const file = ownerFile(digest);
    const record = JSON.stringify({ nonce, digest, pid: process.pid });
    this.prependOnceListener('listening', () => {
      publishOwner(file, record);
      this.once('close', () => {
        try {
          if (readFileSync(file, 'utf8') === record) unlinkSync(file);
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      });
    });
  } else {
    const port = typeof input === 'object' ? input?.port : input;
    const host = typeof input === 'object' ? input?.host : args[1];
    if (Number(port) !== expectedPort || !['127.0.0.1', '::1'].includes(host)) return deny('unexpected-listener');
  }
  return listen.apply(this, args);
};

const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const normalized = Array.isArray(args[0]);
  const input = normalized ? args[0][0] : args[0];
  const endpoint = endpointOf(input);
  if (typeof endpoint === 'string' && brokerPipe.test(endpoint)) {
    if (!isGateway) return deny('unexpected-pipe-client');
    const digest = sha(endpoint);
    const file = ownerFile(digest);
    let record;
    try {
      const stat = lstatSync(file);
      if (stat.isFile() && stat.nlink === 1 && stat.size >= 1 && stat.size <= 256 && realpathSync(file) === file) {
        record = JSON.parse(readFileSync(file, 'utf8'));
      }
    } catch (error) {
      if (error.code !== 'ENOENT') return deny('invalid-broker-registration');
      if (!canWaitForOwnedBroker(digest)) return deny('unregistered-pipe');
      // The stock startup retry closes asynchronously on ENOENT. Do not open the unregistered endpoint.
      process.nextTick(() => this.destroy(Object.assign(new Error('Owned broker is still starting'), { code: 'ENOENT' })));
      return this;
    }
    if (record?.nonce !== nonce || record.digest !== digest || !Number.isSafeInteger(record.pid) || record.pid <= 0) {
      return deny('invalid-broker-registration');
    }
    if (pendingEndpoint !== undefined && pendingEndpoint !== digest) return deny('different-broker-endpoint');
    this.once('connect', () => {
      if (!connectionReported) process.stderr.write('CHAINCHAT_WSS_BROKER_CONNECTED\n');
      connectionReported = true;
    });
    return connect.apply(this, args);
  }
  const port = typeof input === 'object' ? input?.port : input;
  const host = typeof input === 'object' ? input?.host : (normalized ? args[0][1] : args[1]);
  if (Number(port) !== expectedPort || host !== '127.0.0.1') {
    reportDeniedTcp(input, host, port);
    return deny('unexpected-tcp-connection');
  }
  return connect.apply(this, args);
};
