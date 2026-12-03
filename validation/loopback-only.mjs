import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { Server, Socket } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scratch = realpathSync(process.env.CHAINCHAT_FIXTURE_SCRATCH);
assert.match(path.basename(scratch), /^cc-threads-fork-[0-9a-f]{32}$/u);
const brokerEntry = realpathSync(process.env.CHAINCHAT_FIXTURE_BROKER_ENTRY);
const packageRoot = path.resolve(brokerEntry, '..', '..', '..', '..');
const cli = path.join(packageRoot, 'openclaw.mjs');
const brokerRun = process.env.CHAINCHAT_FIXTURE_BROKER_NONCE;
assert.match(brokerRun, /^[0-9a-f]{32}$/u);
const expectedPort = Number(process.env.CHAINCHAT_FIXTURE_GATEWAY_PORT);
assert.ok(Number.isSafeInteger(expectedPort) && expectedPort >= 1024 && expectedPort <= 65535);
const brokerSha = '03105e4edb9a32530ee8b044ef0a50a6291cab6a337b8e88a61affbcbf9c6a5c';
const clientName = 'resource-client-DY7p-12y.mjs';
const lifecycleName = 'worker-native-lifecycle-BGULPPz3.mjs';
const sha = value => createHash('sha256').update(value).digest('hex');
for (const [name, digest] of [
  [clientName, '9a9924f09ad430bb4b4941959982682e4b070eeae74aacd08222cdf2db4c7c36'],
  [lifecycleName, 'a474aab7e0e120a41ee3ce650fcf19960437ef4520e39d7d3fbc583f0a11c03b'],
]) {
  const file = path.join(packageRoot, 'dist', name);
  assert.equal(realpathSync(file), file);
  assert.equal(sha(readFileSync(file)), digest);
}
const brokerPipe = /^\\\\\.\\pipe\\oc-br-[0-9a-f]{64}$/u;
const endpointOf = input => typeof input === 'object' ? input?.path : input;
const registrationFor = endpointHash => path.join(scratch, `broker-pipe-${endpointHash}.owner`);
const processEntry = process.argv[1] ? path.resolve(process.argv[1]).toLowerCase() : '';
const isGatewayCli = processEntry === cli.toLowerCase();
const isBroker = processEntry === brokerEntry.toLowerCase();
let pendingEndpointHash;
let connectReported = false;

function runtimeFrames() {
  const found = [];
  for (const frame of (new Error().stack ?? '').split('\n')) {
    const entry = /(file:\/\/\/[^()\r\n]+):(\d{1,7}):(\d{1,7})\)?$/u.exec(frame);
    if (!entry) continue;
    let relative;
    try {
      relative = path.relative(packageRoot, fileURLToPath(entry[1]));
    } catch {
      continue;
    }
    if (relative !== 'openclaw.mjs' && !relative.startsWith('dist' + path.sep)) continue;
    const name = path.basename(relative);
    if (!/^[a-zA-Z0-9_.-]{1,96}\.(?:mjs|js)$/u.test(name)) continue;
    if ([clientName, lifecycleName].includes(name) && relative !== path.join('dist', name)) continue;
    found.push({ name, line: Number(entry[2]), column: Number(entry[3]) });
    if (found.length === 3) break;
  }
  return found;
}

function deny(reason, operation, input, host, port) {
  const endpoint = endpointOf(input);
  const kind = typeof endpoint === 'string' && brokerPipe.test(endpoint) ? 'broker-pipe'
    : typeof endpoint === 'string' && endpoint.startsWith('\\\\.\\pipe\\') ? 'other-pipe'
    : host === '127.0.0.1' ? 'ipv4-loopback'
    : host === '::1' ? 'ipv6-loopback'
    : host === 'localhost' ? 'localhost'
    : typeof host === 'string' ? 'other-address' : 'unspecified';
  const requestedPort = Number(port);
  const portClass = port == null || !Number.isInteger(requestedPort) ? 'unspecified'
    : requestedPort === expectedPort ? 'fixture-port'
    : requestedPort === 0 ? 'ephemeral' : 'other-port';
  const actor = isGatewayCli ? 'gateway-cli' : isBroker ? 'spawn-broker' : 'other';
  const shape = input != null && typeof input === 'object' ? 'options'
    : typeof input === 'string' || typeof input === 'number' ? 'positional' : 'other';
  const receipt = { reason, operation, kind, portClass, actor, shape, frames: runtimeFrames() };
  process.stderr.write('CHAINCHAT_FIXTURE_NETWORK_BLOCKED ' + JSON.stringify(receipt) + '\n');
  throw new Error('The fixture permits only its own loopback endpoint and registered broker pipes');
}

function isExpectedStartupRetry(endpointHash) {
  const [start, attach, owner] = runtimeFrames();
  if (!isGatewayCli || start?.name !== clientName || start.line !== 5 || start.column !== 1472) {
    return false;
  }
  if (pendingEndpointHash !== undefined) return pendingEndpointHash === endpointHash;
  if (attach?.name !== clientName || attach.line !== 5 || attach.column !== 2250 ||
      owner?.name !== lifecycleName || owner.line !== 11 || owner.column !== 5539) return false;
  pendingEndpointHash = endpointHash;
  process.stderr.write('CHAINCHAT_FIXTURE_OWNED_PIPE_WAIT\n');
  return true;
}

const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  const input = args[0];
  const endpoint = endpointOf(input);
  if (typeof endpoint === 'string' && brokerPipe.test(endpoint)) {
    if (!isBroker || sha(readFileSync(brokerEntry)) !== brokerSha) {
      return deny('unexpected-pipe-server', 'listen', input);
    }
    const endpointHash = sha(endpoint);
    const registration = registrationFor(endpointHash);
    const owned = JSON.stringify({ run: brokerRun, endpointHash, pid: process.pid });
    this.prependOnceListener('listening', () => {
      writeFileSync(registration, owned, { flag: 'wx', mode: 0o600 });
      this.once('close', () => {
        try {
          if (readFileSync(registration, 'utf8') === owned) unlinkSync(registration);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      });
    });
  } else {
    const port = typeof input === 'object' ? input?.port : input;
    const host = typeof input === 'object' ? input?.host : args[1];
    if (Number(port) !== expectedPort || !['127.0.0.1', '::1'].includes(host)) {
      return deny('unexpected-listener', 'listen', input, host, port);
    }
  }
  return listen.apply(this, args);
};

const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const normalized = Array.isArray(args[0]);
  const input = normalized ? args[0][0] : args[0];
  const endpoint = endpointOf(input);
  if (typeof endpoint === 'string' && brokerPipe.test(endpoint)) {
    const endpointHash = sha(endpoint);
    const registration = registrationFor(endpointHash);
    let record;
    try {
      const stat = lstatSync(registration);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 || realpathSync(registration) !== registration) {
        throw new Error('Invalid owned broker registration');
      }
      record = JSON.parse(readFileSync(registration, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') return deny('invalid-broker-registration', 'connect', input);
      if (!isExpectedStartupRetry(endpointHash)) return deny('unregistered-pipe', 'connect', input);
      // The stock client retries asynchronous close within its existing startup deadline.
      // This branch never opens an unregistered endpoint.
      process.nextTick(() => this.destroy(Object.assign(new Error('Owned broker is still starting'), { code: 'ENOENT' })));
      return this;
    }
    if (record?.run !== brokerRun || record.endpointHash !== endpointHash ||
        !Number.isSafeInteger(record.pid) || record.pid <= 0 ||
        (isGatewayCli && pendingEndpointHash !== undefined && pendingEndpointHash !== endpointHash)) {
      return deny('invalid-broker-registration', 'connect', input);
    }
    if (isGatewayCli && !connectReported) {
      this.once('connect', () => {
        if (connectReported) return;
        connectReported = true;
        process.stderr.write('CHAINCHAT_FIXTURE_OWNED_PIPE_CONNECTED\n');
      });
    }
    return connect.apply(this, args);
  }
  const port = typeof input === 'object' ? input?.port : input;
  const host = typeof input === 'object' ? input?.host : (normalized ? args[0][1] : args[1]);
  if (Number(port) !== expectedPort || host !== '127.0.0.1') {
    return deny('unexpected-tcp-connection', 'connect', input, host, port);
  }
  return connect.apply(this, args);
};
