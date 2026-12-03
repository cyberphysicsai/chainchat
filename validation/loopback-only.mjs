import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { Server, Socket } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Use the same registered-pipe ownership check as the installed credential fixture,
// tightening its TCP allowance to this fixture's single literal Gateway endpoint.
const scratch = realpathSync(process.env.CHAINCHAT_FIXTURE_SCRATCH);
assert.match(path.basename(scratch), /^cc-threads-fork-[0-9a-f]{32}$/u);
const brokerEntry = path.resolve(process.env.CHAINCHAT_FIXTURE_BROKER_ENTRY);
const packageRoot = path.resolve(brokerEntry, '..', '..', '..', '..');
const cli = path.join(packageRoot, 'openclaw.mjs');
const expectedPort = Number(process.env.CHAINCHAT_FIXTURE_GATEWAY_PORT);
assert.ok(Number.isSafeInteger(expectedPort) && expectedPort >= 1024 && expectedPort <= 65535);
const registrations = path.join(scratch, 'fixture-broker-pipes.txt');
const brokerPipe = /^\\\\\.\\pipe\\oc-br-[0-9a-f]{64}$/u;
const endpointOf = input => typeof input === 'object' ? input?.path : input;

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
  const entryPath = process.argv[1] ? path.resolve(process.argv[1]).toLowerCase() : '';
  const actor = entryPath === cli.toLowerCase() ? 'gateway-cli'
    : entryPath === brokerEntry.toLowerCase() ? 'spawn-broker' : 'other';
  const shape = input != null && typeof input === 'object' ? 'options'
    : typeof input === 'string' || typeof input === 'number' ? 'positional' : 'other';
  const receipt = { reason, operation, kind, portClass, actor, shape, frames: runtimeFrames() };
  process.stderr.write('CHAINCHAT_FIXTURE_NETWORK_BLOCKED ' + JSON.stringify(receipt) + '\n');
  throw new Error('The fixture permits only its own loopback endpoint and registered broker pipes');
}

const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  const input = args[0];
  const endpoint = endpointOf(input);
  if (typeof endpoint === 'string' && brokerPipe.test(endpoint)) {
    if (!process.argv[1] || path.resolve(process.argv[1]).toLowerCase() !== brokerEntry.toLowerCase()) {
      return deny('unexpected-pipe-server', 'listen', input);
    }
    appendFileSync(registrations, endpoint + '\n', 'utf8');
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
    try {
      if (readFileSync(registrations, 'utf8').split(/\r?\n/u).includes(endpoint)) {
        return connect.apply(this, args);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return deny('unregistered-pipe', 'connect', input);
  }
  const port = typeof input === 'object' ? input?.port : input;
  const host = typeof input === 'object' ? input?.host : (normalized ? args[0][1] : args[1]);
  if (Number(port) !== expectedPort || host !== '127.0.0.1') {
    return deny('unexpected-tcp-connection', 'connect', input, host, port);
  }
  return connect.apply(this, args);
};
