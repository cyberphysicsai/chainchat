import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import dns from 'node:dns/promises';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { isIP, Server, Socket } from 'node:net';
import { isMainThread } from 'node:worker_threads';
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
const peerPort = Number(process.env.CHAINCHAT_FIXTURE_THREADS_PEER_PORT);
assert.ok(Number.isSafeInteger(peerPort) && peerPort >= 1024 && peerPort <= 65535 && peerPort !== expectedPort);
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
const isGatewayRun = isGatewayCli && process.argv.length === 4 && process.argv[2] === 'gateway' && process.argv[3] === 'run';
const catalogFeedHost = 'clawhub.ai';
const catalogFeed = 'official-external-plugin-catalog-hosted-Htcb6Cxb.mjs';
const guardedFetch = 'fetch-guard-B_7-F5Lc.mjs';
const ssrf = 'ssrf-BzkUH7oD.mjs';
let pendingEndpointHash;
let connectReported = false;

function runtimeFrames(limit = 3, extended = false) {
  const found = [];
  let stack;
  const stackLimit = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit');
  if (extended && stackLimit?.writable && Number.isInteger(stackLimit.value) && stackLimit.value < 32) {
    try {
      Error.stackTraceLimit = 32;
      stack = new Error().stack;
    } finally {
      Error.stackTraceLimit = stackLimit.value;
    }
  } else {
    stack = new Error().stack;
  }
  for (const frame of (stack ?? '').split('\n')) {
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
    if ([clientName, lifecycleName, catalogFeed, guardedFetch, ssrf].includes(name) &&
        relative !== path.join('dist', name)) continue;
    found.push({ name, line: Number(entry[2]), column: Number(entry[3]) });
    if (found.length === limit) break;
  }
  return found;
}


const knownServices = new Map([
  ['api.github.com', 'github-api'],
  ['github.com', 'github'],
  ['registry.npmjs.org', 'npm-registry'],
  [catalogFeedHost, 'clawhub-official-catalog'],
  ['catalog.openclaw.ai', 'openclaw-catalog'],
  ['telemetry.openclaw.ai', 'openclaw-telemetry'],
]);

function classifyAddress(host) {
  if (typeof host !== 'string') return 'missing';
  if (host === '127.0.0.1' || host === '::1' || host === 'localhost') return 'explicit-loopback';
  if (host === '0.0.0.0' || host === '::') return 'bind-wildcard';
  if (/^127\./u.test(host) && isIP(host) === 4) return 'other-loopback-notation';
  if (/^::ffff:127\./iu.test(host) && isIP(host) === 6) return 'other-loopback-notation';
  if (isIP(host)) return 'other-ip-literal';
  if (host.length > 253) return 'unclassified';
  return knownServices.get(host.toLowerCase()) ?? 'unclassified';
}

function classifyStackFamilies() {
  const families = new Set();
  for (const raw of (new Error().stack ?? '').split('\n').slice(1, 13)) {
    const frame = raw.replaceAll('\\', '/').toLowerCase();
    if (frame.includes('node:internal/deps/undici/')) families.add('node-undici');
    else if (frame.includes('/node_modules/undici/lib/')) families.add('package-undici');
    else if (frame.includes('/node_modules/ws/lib/')) families.add('package-ws');
    else if (frame.includes('node:internal/tls/') || frame.includes('node:_tls_wrap:')) families.add('node-tls');
    else if (frame.includes('node:net:')) families.add('node-net');
    else if (frame.includes('/node_modules/openclaw/')) families.add('package-openclaw');
    else if (frame.includes('/node_modules/')) families.add('other-dependency');
    else if (frame.includes('node:internal/')) families.add('node-internal');
  }
  return [...families];
}

function classifyDenialInput(input, host, port, normalized) {
  const options = input !== null && typeof input === 'object' ? input : undefined;
  const fields = [
    'host', 'hostname', 'port', 'path', 'socketPath', 'localAddress', 'lookup',
    'servername', 'family', 'autoSelectFamily', 'ALPNProtocols',
  ].filter((key) => options && Object.hasOwn(options, key));
  const program = isBroker ? 'spawn-broker'
    : isGatewayCli && process.argv[2] === 'gateway' && process.argv[3] === 'run' ? 'gateway-run'
    : isGatewayCli && process.argv[2] === 'dashboard' && process.argv[3] === '--json' ? 'dashboard-json'
    : 'other';
  const number = typeof port === 'number' || typeof port === 'string' ? Number(port) : undefined;
  return {
    program, mainThread: isMainThread, normalized,
    targetClass: classifyAddress(host),
    servicePort: number === 443 ? 'https-default' : number === 80 ? 'http-default' : 'other',
    fields, stackFamilies: classifyStackFamilies(),
  };
}

function deny(reason, operation, input, host, port, normalized = false, brokerRegistration) {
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
  const receipt = { reason, operation, kind, portClass, actor, shape, frames: runtimeFrames(),
    ...classifyDenialInput(input, host, port, normalized),
    ...(brokerRegistration ? { brokerRegistration } : {}) };
  process.stderr.write('CHAINCHAT_FIXTURE_NETWORK_BLOCKED ' + JSON.stringify(receipt) + '\n');
  throw new Error('The fixture permits only its own loopback endpoint and registered broker pipes');
}

function rejectBrokerRegistration(stage, input, endpointHash, normalized) {
  return deny('invalid-broker-registration', 'connect', input, undefined, undefined, normalized, {
    stage,
    afterOwnedConnect: connectReported,
    pendingEndpoint: pendingEndpointHash === undefined ? 'none' : pendingEndpointHash === endpointHash ? 'same' : 'different',
  });
}

function publishBrokerRegistration(registration, owned) {
  // A per-endpoint lock serializes the pinned fixture writers. The old marker remains
  // authoritative until its exact owner retires it. Never replace a marker.
  const publication = registration + '.publish';
  mkdirSync(publication, { mode: 0o700 });
  const staged = path.join(publication, 'owner');
  assert.equal(realpathSync(publication), publication);
  try {
    let missing = false;
    try {
      lstatSync(registration);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      missing = true;
    }
    assert.ok(missing, 'An owned broker registration already exists');
    writeFileSync(staged, owned, { flag: 'wx', mode: 0o600 });
    // The completed file is on the same volume. Readers see absence or a full record.
    renameSync(staged, registration);
  } finally {
    try {
      unlinkSync(staged);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    rmdirSync(publication);
  }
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

function isPinnedCatalogLookup(hostname, options, frames) {
  if (hostname !== catalogFeedHost || options === null || typeof options !== 'object' ||
      Object.keys(options).length !== 1 || Object.getOwnPropertyDescriptor(options, 'all')?.value !== true) return false;
  // This same pinned ClawHub caller can sit beyond the default V8 stack limit.
  return isCatalogStack(frames) || isCatalogStack(runtimeFrames(32, true));
}

function isCatalogStack(frames) {
  const pinnedLookup = frames.findIndex(frame => frame.name === ssrf && frame.line === 5);
  const dnsOwner = frames.findIndex(frame => frame.name === guardedFetch);
  const hostedCaller = frames.findIndex(frame =>
    frame.name === catalogFeed && frame.line === 3 && frame.column >= 8056 && frame.column <= 8094);
  return pinnedLookup >= 0 && dnsOwner > pinnedLookup && hostedCaller > dnsOwner;
}

const dnsOptionKeys = ['all', 'family', 'hints', 'order', 'verbatim'];
const catalogOwners = new Map([
  [ssrf, 'pinned-lookup'],
  [guardedFetch, 'guarded-fetch'],
  [catalogFeed, 'hosted-catalog'],
]);

function describeCatalogFrames(frames) {
  return frames.filter(frame => catalogOwners.has(frame.name)).slice(0, 8).map(frame => ({
    owner: catalogOwners.get(frame.name), line: frame.line, column: frame.column,
  }));
}

function describeDeniedLookup(hostname, options, frames) {
  const optionsKind = options === null ? 'null'
    : typeof options === 'object' ? Array.isArray(options) ? 'array' : 'object'
      : typeof options === 'number' ? 'numeric' : options === undefined ? 'omitted' : 'other';
  const keys = optionsKind === 'object' ? Object.keys(options) : [];
  const all = optionsKind === 'object' ? Object.getOwnPropertyDescriptor(options, 'all') : undefined;
  const extended = runtimeFrames(32, true);
  return {
    targetClass: classifyAddress(hostname),
    exactCatalogName: hostname === catalogFeedHost,
    optionsKind,
    optionKeys: dnsOptionKeys.filter(key => keys.includes(key)),
    otherKeyCount: Math.min(9, keys.filter(key => !dnsOptionKeys.includes(key)).length),
    ownAll: all === undefined ? 'absent'
      : 'value' in all ? all.value === true ? 'true' : all.value === false ? 'false' : 'other' : 'accessor',
    defaultOrderedCatalog: isCatalogStack(frames),
    extendedOrderedCatalog: isCatalogStack(extended),
    defaultOwners: describeCatalogFrames(frames),
    extendedOwners: describeCatalogFrames(extended),
  };
}

if (isGatewayRun && isMainThread) {
  // From the verified adjacent installer. Admit this offline receipt only if each exact
  // compiled runtime owner also matches in the R4 installer admitted by the Python verifier.
  try {
    for (const [name, digest] of [
      [catalogFeed, 'f913a08ff2a19db398bfc682fd9321c24f4ba0961f703b9b141920fd6c86cbc7'],
      [guardedFetch, 'b905b290e513cfe84e7a7baefb4dd4bcf47c8105a030dbafa913e6ac920345a6'],
      [ssrf, 'a73e4048c58852ff52eb79d327a125d410e3551c20fe66e6e5c4f52ab410a2dd'],
    ]) {
      const filename = path.join(packageRoot, 'dist', name);
      assert.equal(realpathSync(filename), filename);
      assert.equal(sha(readFileSync(filename)), digest);
    }
  } catch {
    process.stderr.write('CHAINCHAT_FIXTURE_OFFLINE_FEED_PIN_MISMATCH\n');
    throw new Error('Installed hosted catalog provenance does not match the offline fixture');
  }
  const originalLookup = dns.lookup;
  let catalogOfflineReported = false;
  let unexpectedLookupReported = false;
  dns.lookup = async function (hostname, options) {
    if (hostname === '127.0.0.1') return originalLookup.call(this, hostname, options);
    const frames = runtimeFrames(10);
    if (isPinnedCatalogLookup(hostname, options, frames)) {
      if (!catalogOfflineReported) {
        catalogOfflineReported = true;
        process.stderr.write('CHAINCHAT_FIXTURE_OFFICIAL_CATALOG_OFFLINE\n');
      }
    } else if (!unexpectedLookupReported) {
      unexpectedLookupReported = true;
      try {
        const receipt = describeDeniedLookup(hostname, options, frames);
        process.stderr.write('CHAINCHAT_FIXTURE_UNEXPECTED_DNS_BLOCKED ' + JSON.stringify(receipt) + '\n');
      } catch {
        process.stderr.write('CHAINCHAT_FIXTURE_UNEXPECTED_DNS_BLOCKED\n');
      }
    }
    // Preserve the ordinary failed-lookup contract without sending a resolver query.
    throw Object.assign(new Error('No external DNS in the installed Fork fixture'), { code: 'ENOTFOUND' });
  };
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
      publishBrokerRegistration(registration, owned);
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
    let fileFailure;
    try {
      const stat = lstatSync(registration);
      if (!stat.isFile() || stat.nlink !== 1) {
        fileFailure = 'not-single-file';
      } else if (stat.size === 0 || stat.size > 256) {
        fileFailure = stat.size === 0 ? 'empty' : 'oversize';
      } else if (realpathSync(registration) !== registration) {
        fileFailure = 'redirected';
      } else {
        record = JSON.parse(readFileSync(registration, 'utf8'));
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        const stage = error instanceof SyntaxError ? 'invalid-json'
          : error.code === 'EBUSY' || error.code === 'EAGAIN' ? 'file-busy'
            : error.code === 'EACCES' || error.code === 'EPERM' ? 'file-access' : 'other-file-error';
        return rejectBrokerRegistration(stage, input, endpointHash, normalized);
      }
      if (!isExpectedStartupRetry(endpointHash)) return deny('unregistered-pipe', 'connect', input);
      // The stock client retries asynchronous close within its existing startup deadline.
      // This branch never opens an unregistered endpoint.
      process.nextTick(() => this.destroy(Object.assign(new Error('Owned broker is still starting'), { code: 'ENOENT' })));
      return this;
    }
    if (fileFailure) {
      return rejectBrokerRegistration(fileFailure, input, endpointHash, normalized);
    }
    if (record?.run !== brokerRun) {
      return rejectBrokerRegistration('run-mismatch', input, endpointHash, normalized);
    }
    if (record.endpointHash !== endpointHash) {
      return rejectBrokerRegistration('endpoint-mismatch', input, endpointHash, normalized);
    }
    if (!Number.isSafeInteger(record.pid) || record.pid <= 0) {
      return rejectBrokerRegistration('invalid-owner-pid', input, endpointHash, normalized);
    }
    if (isGatewayCli && pendingEndpointHash !== undefined && pendingEndpointHash !== endpointHash) {
      return rejectBrokerRegistration('pending-other-endpoint', input, endpointHash, normalized);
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
  // The provider already owns its listener before this guard loads. Only the Gateway
  // main process can dial that exact IPv4 loopback port.
  const ownedProvider = Number(port) === peerPort && isGatewayRun && isMainThread;
  if ((Number(port) !== expectedPort && !ownedProvider) || host !== '127.0.0.1') {
    return deny('unexpected-tcp-connection', 'connect', input, host, port, normalized);
  }
  return connect.apply(this, args);
};
