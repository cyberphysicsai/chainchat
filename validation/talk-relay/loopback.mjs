import assert from "node:assert/strict";
import dgram from "node:dgram";
import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { isMainThread } from "node:worker_threads";

const raw = process.env.CC_TALK_FIXTURE_PORTS;
assert.match(raw ?? "", /^\d{1,5},\d{1,5}$/u);
const ports = raw.split(",").map(Number);
assert.ok(ports.every((port) => port >= 1024 && port <= 65535) && ports[0] !== ports[1]);

const boundaryPrefix = "CC_TALK_STARTUP_BOUNDARY ";
const gatewayMain = isMainThread && /(?:^|[\\/])openclaw\.mjs$/iu.test(process.argv[1] ?? "") &&
  process.argv[2] === "gateway" && process.argv[3] === "run";
const role = gatewayMain ? "gateway-main" : isMainThread ? "node-main" : "node-worker";
const seenCategories = new Set();
const stockPipe = /^\\\\\.\\pipe\\oc-br-[0-9a-f]{64}$/u;

function callerKinds() {
  const kinds = new Set();
  for (const rawFrame of (new Error().stack ?? "").split("\n").slice(1, 11)) {
    const frame = rawFrame.replaceAll("\\", "/");
    if (frame.includes("/dist/resource-client-DY7p-12y.mjs:")) kinds.add("stock-resource-client");
    else if (frame.includes("/dist/worker-native-lifecycle-BGULPPz3.mjs:")) kinds.add("stock-worker-lifecycle");
    else if (frame.includes("/dist/process/spawn-broker/worker.js:")) kinds.add("stock-broker-worker");
    else if (frame.includes("node:internal/deps/undici/") || frame.includes("/node_modules/undici/lib/")) kinds.add("undici");
    else if (frame.includes("node:net:")) kinds.add("node-net");
    else if (frame.includes("node:dns:") || frame.includes("node:internal/dns/")) kinds.add("node-dns");
    else if (frame.includes("/node_modules/openclaw/dist/")) kinds.add("openclaw");
  }
  return [...kinds];
}

function reportBoundary(category, { shape = "none", host, port, dnsApi } = {}) {
  if (seenCategories.has(category) || seenCategories.size >= 9) return;
  seenCategories.add(category);
  const hostClass = host === "127.0.0.1" ? "fixture-ipv4"
    : host === "::1" || host === "localhost" ? "other-loopback"
    : typeof host === "string" ? "other" : "none";
  const number = typeof port === "number" || typeof port === "string" ? Number(port) : undefined;
  const portClass = ports.includes(number) ? "fixture-port" : Number.isInteger(number) ? "other-port" : "none";
  process.stderr.write(boundaryPrefix + JSON.stringify({
    category, role, shape, hostClass, portClass, dnsApi, kinds: callerKinds(),
  }) + "\n");
}

if (gatewayMain) reportBoundary("preload-ready");

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function restrictedConnect(...incoming) {
  const args = Array.isArray(incoming[0]) ? incoming[0] : incoming;
  const [first, second] = args;
  const options = typeof first === "number" ? { port: first, host: second } : first;
  if (
    !options || typeof options !== "object" || options.path ||
    options.host !== "127.0.0.1" || !ports.includes(Number(options.port))
  ) {
    const endpoint = typeof first === "string" ? first : options?.path;
    const pipe = typeof endpoint === "string" && /^\\\\\.\\pipe\\/u.test(endpoint);
    const category = pipe ? stockPipe.test(endpoint) ? "denied-stock-pipe-shape" : "denied-other-pipe"
      : typeof options?.host === "string" ? "denied-tcp" : "denied-unknown-socket";
    reportBoundary(category, {
      shape: Array.isArray(incoming[0]) ? "normalized"
        : options !== null && typeof options === "object" ? "options" : "positional",
      host: options?.host,
      port: options?.port,
    });
    throw new Error("Fixture rejected an unexpected outbound Node socket");
  }
  return Reflect.apply(connect, this, incoming);
};

for (const owner of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
  for (const name of [
    "lookup", "lookupService", "resolve", "resolve4", "resolve6", "resolveAny", "resolveCaa",
    "resolveCname", "resolveMx", "resolveNaptr", "resolveNs", "resolvePtr", "resolveSoa", "resolveSrv",
    "resolveTlsa", "resolveTxt", "reverse",
  ]) {
    const original = owner[name];
    if (typeof original === "function") {
      owner[name] = function denyResolution(host, ...args) {
        // Node's exact IPv4 literal lookup returns the address without using the DNS resolver.
        if (name === "lookup" && host === "127.0.0.1") {
          reportBoundary("literal-loopback-lookup", { host, dnsApi: "lookup" });
          return Reflect.apply(original, this, [host, ...args]);
        }
        reportBoundary("denied-dns", { host, dnsApi: name === "lookup" ? "lookup" : "resolver" });
        throw new Error("Fixture rejected an unexpected Node DNS operation");
      };
    }
  }
}
dgram.createSocket = function restrictDatagrams() {
  reportBoundary("denied-datagram");
  throw new Error("Fixture rejected an unexpected Node datagram socket");
};
syncBuiltinESMExports();
