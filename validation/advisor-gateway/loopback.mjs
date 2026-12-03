import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { lstatSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scratch = realpathSync(process.env.CHAINCHAT_FIXTURE_SCRATCH);
assert.match(path.basename(scratch), /^cc-advisor-gateway-[0-9a-f]{32}$/u);
const broker = realpathSync(process.env.CHAINCHAT_FIXTURE_BROKER_ENTRY);
const runtime = path.resolve(broker, '..', '..', '..', '..');
const cli = path.join(runtime, 'openclaw.mjs');
const source = process.argv[1] ? path.resolve(process.argv[1]).toLowerCase() : '';
const isGateway = source === cli.toLowerCase() && process.argv[2] === 'gateway' && process.argv[3] === 'run';
const isBroker = source === broker.toLowerCase();
const run = process.env.CHAINCHAT_FIXTURE_BROKER_NONCE;
assert.match(run, /^[0-9a-f]{32}$/u);
const ports = [process.env.CHAINCHAT_FIXTURE_GATEWAY_PORT, process.env.CHAINCHAT_FIXTURE_ADVISOR_PEER_PORT].map(Number);
assert.ok(ports.every((item) => Number.isInteger(item) && item >= 1024 && item <= 65535) && ports[0] !== ports[1]);

const sha = (value) => createHash('sha256').update(value).digest('hex');
const client = 'resource-client-DY7p-12y.mjs';
const lifecycle = 'worker-native-lifecycle-BGULPPz3.mjs';
const pins = JSON.parse(readFileSync(realpathSync(process.env.CHAINCHAT_FIXTURE_PINS), 'utf8')).members;
for (const file of [broker, ...[client, lifecycle].map((name) => path.join(runtime, 'dist', name))]) {
  const relative = 'package/' + path.relative(runtime, file).split(path.sep).join('/');
  assert.equal(realpathSync(file), file);
  assert.match(pins[relative] ?? '', /^[a-f0-9]{64}$/u);
  assert.equal(sha(readFileSync(file)), pins[relative], 'Unexpected stock broker member bytes');
}

const brokerPipe = /^\\\\\.\\pipe\\oc-br-[0-9a-f]{64}$/u;
const ownerFile = (hash) => path.join(scratch, 'advisor-broker-' + hash + '.owner');
let pendingEndpointHash;
let witnessedConnect = false;

function brokerFrames() {
  const matched = [];
  for (const line of (new Error().stack ?? '').split('\n')) {
    const entry = /(file:\/\/\/[^()\r\n]+):(\d{1,7}):(\d{1,7})\)?$/u.exec(line);
    if (!entry) continue;
    let file;
    try { file = fileURLToPath(entry[1]); } catch { continue; }
    if (file.startsWith(path.join(runtime, 'dist') + path.sep)) {
      matched.push([file, Number(entry[2]), Number(entry[3])]);
      if (matched.length === 3) break;
    }
  }
  return matched;
}

function allowExpectedStartupRetry(endpointHash) {
  const [connect, attach, owner] = brokerFrames();
  const expected = (frame, name, line, column) =>
    frame?.[0] === path.join(runtime, 'dist', name) && frame[1] === line && frame[2] === column;
  if (!isGateway || !expected(connect, client, 5, 1472)) return false;
  if (pendingEndpointHash !== undefined) return pendingEndpointHash === endpointHash;
  if (!expected(attach, client, 5, 2250) || !expected(owner, lifecycle, 11, 5539)) return false;
  pendingEndpointHash = endpointHash;
  process.stderr.write('ADVISOR_OWNED_BROKER_WAIT\n');
  return true;
}

const reported = new Set();
function refuse(category) {
  if (!reported.has(category)) {
    reported.add(category);
    process.stderr.write('ADVISOR_FIXTURE_REFUSAL ' + category + '\n');
  }
  throw new Error('The Advisor fixture confines network access to its two loopback ports and owned resource pipe');
}

const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  const input = args[0];
  const endpoint = typeof input === 'object' ? input?.path : input;
  if (typeof endpoint === 'string' && brokerPipe.test(endpoint)) {
    if (!isBroker) return refuse('unowned-broker-listener');
    const hash = sha(endpoint);
    const file = ownerFile(hash);
    const data = JSON.stringify({ run, hash, pid: process.pid });
    this.prependOnceListener('listening', () => {
      writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
      this.once('close', () => {
        try {
          if (readFileSync(file, 'utf8') === data) unlinkSync(file);
        } catch (failure) {
          if (failure.code !== 'ENOENT') throw failure;
        }
      });
    });
  } else {
    const port = typeof input === 'object' ? input?.port : input;
    const host = typeof input === 'object' ? input?.host : args[1];
    if (!isGateway || Number(port) !== ports[0] || !['127.0.0.1', '::1'].includes(host)) {
      return refuse('unowned-tcp-listener');
    }
  }
  return Reflect.apply(listen, this, args);
};

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...incoming) {
  const args = Array.isArray(incoming[0]) ? incoming[0] : incoming;
  const input = args[0];
  const endpoint = typeof input === 'object' ? input?.path : input;
  if (typeof endpoint === 'string' && brokerPipe.test(endpoint)) {
    if (!isGateway) return refuse('unowned-broker-client');
    const hash = sha(endpoint);
    const file = ownerFile(hash);
    let owner;
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 || realpathSync(file) !== file) {
        return refuse('invalid-broker-registration');
      }
      owner = JSON.parse(readFileSync(file, 'utf8'));
    } catch (failure) {
      if (failure.code !== 'ENOENT') return refuse('invalid-broker-registration');
      if (!allowExpectedStartupRetry(hash)) return refuse('unregistered-broker');
      // Preserve the stock retry without touching the endpoint before its owner binds.
      process.nextTick(() => this.destroy(Object.assign(new Error('Owned broker has not bound yet'), { code: 'ENOENT' })));
      return this;
    }
    if (owner?.run !== run || owner.hash !== hash || !Number.isInteger(owner.pid) || owner.pid <= 0 ||
        (pendingEndpointHash !== undefined && hash !== pendingEndpointHash)) {
      return refuse('invalid-broker-registration');
    }
    if (!witnessedConnect) this.once('connect', () => {
      if (witnessedConnect) return;
      witnessedConnect = true;
      process.stderr.write('ADVISOR_OWNED_BROKER_CONNECTED\n');
    });
    return Reflect.apply(connect, this, incoming);
  }
  const port = typeof input === 'object' ? input?.port : input;
  const host = typeof input === 'object' ? input?.host : args[1];
  if (host !== '127.0.0.1' || !ports.includes(Number(port)) ||
      (input && typeof input === 'object' && (input.path !== undefined || input.socketPath !== undefined))) {
    return refuse('unowned-tcp-destination');
  }
  return Reflect.apply(connect, this, incoming);
};

for (const api of [dns, dns.promises]) {
  const lookup = api.lookup;
  api.lookup = function (host, ...options) {
    if (host !== '127.0.0.1' && host !== '::1') return refuse('unowned-dns-destination');
    return Reflect.apply(lookup, this, [host, ...options]);
  };
}
for (const api of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
  for (const method of ['lookupService', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa',
    'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv',
    'resolveTlsa', 'resolveTxt', 'reverse']) {
    if (typeof api[method] === 'function') api[method] = () => refuse('unowned-dns-destination');
  }
}
dgram.createSocket = () => refuse('unowned-datagram');
syncBuiltinESMExports();
