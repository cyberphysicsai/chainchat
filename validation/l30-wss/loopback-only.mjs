import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { Server, Socket } from 'node:net';
import path from 'node:path';

// Use the same registered-pipe ownership check as the installed credential fixture,
// tightening its TCP allowance to this fixture's single literal Gateway endpoint.
const scratch = realpathSync(process.env.CHAINCHAT_FIXTURE_SCRATCH);
assert.match(path.basename(scratch), /^cc-github-preview-rpc-[0-9a-f]{32}$/u);
const brokerEntry = path.resolve(process.env.CHAINCHAT_FIXTURE_BROKER_ENTRY);
const expectedPort = Number(process.env.CHAINCHAT_FIXTURE_GATEWAY_PORT);
assert.ok(Number.isSafeInteger(expectedPort) && expectedPort >= 1024 && expectedPort <= 65535);
const registrations = path.join(scratch, 'fixture-broker-pipes.txt');
const brokerPipe = /^\\\\\.\\pipe\\oc-br-[0-9a-f]{64}$/u;
const endpointOf = input => typeof input === 'object' ? input?.path : input;

function deny(kind) {
  process.stderr.write('CHAINCHAT_FIXTURE_NETWORK_BLOCKED ' + kind + '\n');
  throw new Error('The fixture permits only its own loopback endpoint and registered broker pipes');
}

const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  const input = args[0];
  const endpoint = endpointOf(input);
  if (typeof endpoint === 'string' && brokerPipe.test(endpoint)) {
    if (!process.argv[1] || path.resolve(process.argv[1]).toLowerCase() !== brokerEntry.toLowerCase()) {
      return deny('unexpected-pipe-server');
    }
    appendFileSync(registrations, endpoint + '\n', 'utf8');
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
    try {
      if (readFileSync(registrations, 'utf8').split(/\r?\n/u).includes(endpoint)) {
        return connect.apply(this, args);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return deny('unregistered-pipe');
  }
  const port = typeof input === 'object' ? input?.port : input;
  const host = typeof input === 'object' ? input?.host : (normalized ? args[0][1] : args[1]);
  if (Number(port) !== expectedPort || host !== '127.0.0.1') return deny('unexpected-tcp-connection');
  return connect.apply(this, args);
};
