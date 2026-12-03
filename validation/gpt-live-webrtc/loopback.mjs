import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { lstatSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dgram from "node:dgram";
import dns from "node:dns";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import net from "node:net";
import tls from "node:tls";
import { isMainThread, MessagePort, workerData } from "node:worker_threads";

const raw = process.env.CC_TALK_FIXTURE_PORTS;
assert.match(raw ?? "", /^\d{1,5},\d{1,5}$/u);
const ports = raw.split(",").map(Number);
assert.ok(ports.every((port) => port >= 1024 && port <= 65535) && ports[0] !== ports[1]);

const boundaryPrefix = "CC_TALK_STARTUP_BOUNDARY ";
const scratch = realpathSync(process.env.CC_TALK_FIXTURE_SCRATCH);
assert.match(path.basename(scratch), /^cc-talk-delegation-[0-9a-f]{32}$/u);
const broker = realpathSync(process.env.CC_TALK_FIXTURE_BROKER_ENTRY);
const runtime = path.resolve(broker, "..", "..", "..", "..");
assert.equal(broker, path.join(runtime, "dist", "process", "spawn-broker", "worker.js"));
const nonce = process.env.CC_TALK_FIXTURE_BROKER_NONCE;
assert.match(nonce, /^[0-9a-f]{32}$/u);
const entry = process.argv[1] ? path.resolve(process.argv[1]).toLowerCase() : "";
const isGateway = entry === path.join(runtime, "openclaw.mjs").toLowerCase() &&
  process.argv[2] === "gateway" && process.argv[3] === "run";
const isBroker = entry === broker.toLowerCase();
const gatewayMain = isMainThread && isGateway;
const ownedLivePort = Number(process.env.CC_TALK_WEBRTC_TLS_PORT);
assert.ok(Number.isInteger(ownedLivePort) && ownedLivePort >= 1024 && ownedLivePort <= 65535 &&
  !ports.includes(ownedLivePort));
const liveAuthority = "api.openai.com";
let dialingOwnedLiveProvider = false;
const clientName = "resource-client-DY7p-12y.mjs";
const lifecycleName = "worker-native-lifecycle-BGULPPz3.mjs";
const carrier = path.join(runtime, "dist", "infra", "worker-native-lifecycle.worker.js");
const gatewayBrokerOwner = "CC_TALK_FIXTURE_VERIFIED_GATEWAY_BROKER";
if (gatewayMain) delete process.env[gatewayBrokerOwner];
const digest = (value) => createHash("sha256").update(value).digest("hex");
for (const [file, expected] of [
  [broker, "03105e4edb9a32530ee8b044ef0a50a6291cab6a337b8e88a61affbcbf9c6a5c"],
  [path.join(runtime, "dist", clientName), "9a9924f09ad430bb4b4941959982682e4b070eeae74aacd08222cdf2db4c7c36"],
  [path.join(runtime, "dist", lifecycleName), "a474aab7e0e120a41ee3ce650fcf19960437ef4520e39d7d3fbc583f0a11c03b"],
  [carrier, "bfa91c4bf158de5265cc21b3c19f1aab2fd1701de3453f30b3d41a7d0c3b0f3e"],
]) {
  assert.equal(realpathSync(file), file);
  assert.equal(digest(readFileSync(file)), expected, "Stock broker member changed");
}
const role = gatewayMain ? "gateway-main" : isMainThread ? "node-main" : "node-worker";
const seenCategories = new Set();
const stockPipe = /^\\\\\.\\pipe\\oc-br-[0-9a-f]{64}$/u;
const watchedRuntimeModules = new Map([
  ["attempt-CHIWiz0B.mjs", "embedded-attempt"],
  ["chainchat-desktop-policy-CCp7bK4v.mjs", "desktop-policy"],
  ["builtin-openclaw-B8cONehH.mjs", "builtin-harness"],
  ["builtin-openclaw-D3a2llGz.mjs", "builtin-harness"],
  ["embedded-agent-ByWL5Fro.mjs", "embedded-agent"],
  ["embedded-agent-hRHkuIDZ.mjs", "embedded-agent"],
  ["selection-Cc-bmD21.mjs", "harness-selection"],
  ["selection-Cf5OW3kV.mjs", "harness-selection"],
]);
const loadedRuntimeModules = new Set();
if (gatewayMain) registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!url.startsWith("file:")) return result;
    const file = fileURLToPath(url);
    if (path.relative(path.join(runtime, "dist"), path.dirname(file)) !== "") return result;
    const owner = watchedRuntimeModules.get(path.basename(file));
    if (owner && !loadedRuntimeModules.has(owner)) {
      loadedRuntimeModules.add(owner);
      process.stderr.write("CC_TALK_POI_MODULE " + owner + "\n");
    }
    return result;
  },
});

// This subscriber reads the already-admitted runtime's scoped registry. It neither loads
// a plugin nor wraps inference, and sees only this fixture's exact completion route.
const poiHookNames = ["before_prompt_build", "before_agent_run", "agent_end"];
function describePoiRegistry(registry) {
  if (!registry) return { status: "absent", prompt: false, gate: false, end: false };
  const record = registry.plugins?.find((item) => item.id === "chainchat");
  const owns = (hookName) => registry.typedHooks?.some((hook) =>
    hook.pluginId === "chainchat" && hook.hookName === hookName) === true;
  const status = !record ? "no-chainchat" : ["loaded", "error", "disabled"].includes(record.status)
    ? record.status : "other";
  return { status, prompt: owns(poiHookNames[0]), gate: owns(poiHookNames[1]), end: owns(poiHookNames[2]) };
}

let poiDispatches = 0;
if (!isBroker) channel("undici:request:create").subscribe(({ request }) => {
  if (poiDispatches >= 4 || request?.method !== "POST" || request.path !== "/v1/chat/completions" ||
      request.origin !== "http://127.0.0.1:" + ports[0]) return;
  poiDispatches++;
  try {
    const hooks = globalThis[Symbol.for("openclaw.plugins.hook-runner-global-state")];
    const frame = globalThis[Symbol.for("openclaw.pluginInstanceInvocation")]?.getFrame();
    const root = globalThis[Symbol.for("openclaw.pluginRegistryState")]?.activeRegistry;
    const requestRegistry = (() => {
      try { return frame?.gatewayScope?.pluginRegistry; } catch { return undefined; }
    })();
    const reports = {
      processRoot: describePoiRegistry(root), initialized: describePoiRegistry(hooks?.registry),
      request: describePoiRegistry(requestRegistry), generation: describePoiRegistry(frame?.generationRegistry),
    };
    const effective = poiHookNames.map((name) => hooks?.hookRunner?.hasHooks(name) === true);
    const expectedPlugin = path.resolve(runtime, "..", "..", "chainchat");
    const actualPlugin = process.env.CHAINCHAT_PLUGIN_DIR;
    const desktopEnv = {
      releasePresent: process.env.CHAINCHAT_RELEASE === "2.0.3",
      canonicalRoot: Boolean(actualPlugin && path.isAbsolute(actualPlugin) && path.relative(expectedPlugin, actualPlugin) === ""),
    };
    const stack = (new Error().stack ?? "").replaceAll("\\", "/");
    const callers = [
      "attempt-CHIWiz0B", "runtime-plugins-CRlL_bNm", "runtime-plugins-bughfPe7",
      "prepared-model-runtime.facts-CBWUiDY_", "prepared-model-runtime.facts-LhVL3lY0", "agent-session-loop",
      "agent-harness", "openai-completions", "undici",
    ].filter((kind) => stack.includes(kind));
    process.stderr.write("CC_TALK_POI_REGISTRY " + JSON.stringify({ role, reports, effective, desktopEnv, callers }) + "\n");
  } catch {
    // Diagnostic inspection must not change how the packaged runtime serves the model call.
    process.stderr.write("CC_TALK_POI_REGISTRY_UNAVAILABLE\n");
  }
});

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

const catalogPins = new Map([
  ["ssrf-BzkUH7oD.mjs", "a73e4048c58852ff52eb79d327a125d410e3551c20fe66e6e5c4f52ab410a2dd"],
  ["fetch-guard-B_7-F5Lc.mjs", "b905b290e513cfe84e7a7baefb4dd4bcf47c8105a030dbafa913e6ac920345a6"],
  ["official-external-plugin-catalog-hosted-Htcb6Cxb.mjs", "f913a08ff2a19db398bfc682fd9321c24f4ba0961f703b9b141920fd6c86cbc7"],
]);

function describeDeniedDns(host, options, ownsPromisesLookup) {
  const hostFamily = host === "clawhub.ai" ? "official-catalog"
    : host === liveAuthority ? "openai-provider" : host === "api.x.ai" ? "xai-provider" : "other";
  const all = options && typeof options === "object" && !Array.isArray(options) &&
    Object.keys(options).length === 1 && Object.getOwnPropertyDescriptor(options, "all")?.value === true;
  const lookupKind = ownsPromisesLookup ? all ? "promises-all" : "promises-other" : "other";
  let attestedCatalogChain = false;
  if (gatewayMain && hostFamily === "official-catalog" && lookupKind === "promises-all") {
    // Classification only. Even the known optional catalog lookup remains denied.
    const limit = Error.stackTraceLimit;
    try {
      Error.stackTraceLimit = 32;
      const stack = (new Error().stack ?? "").replaceAll("\\", "/");
      const [ssrf, fetchGuard, catalog] = [...catalogPins.keys()];
      const pos = (file) => stack.indexOf("/node_modules/openclaw/dist/" + file + ":");
      attestedCatalogChain = pos(ssrf) >= 0 && pos(ssrf) < pos(fetchGuard) && pos(fetchGuard) < pos(catalog) &&
        [...catalogPins].every(([file, expected]) => {
          const target = path.join(runtime, "dist", file);
          return realpathSync(target) === target && digest(readFileSync(target)) === expected;
        });
    } catch {
      attestedCatalogChain = false;
    } finally {
      Error.stackTraceLimit = limit;
    }
  }
  return { hostFamily, lookupKind, attestedCatalogChain };
}

function reportBoundary(category, { shape = "none", host, port, dnsApi, workerProof, dnsProof } = {}) {
  if (seenCategories.has(category) || seenCategories.size >= 14) return;
  seenCategories.add(category);
  const hostClass = host === "127.0.0.1" ? "fixture-ipv4"
    : host === "::1" || host === "localhost" ? "other-loopback"
    : typeof host === "string" ? "other" : "none";
  const number = typeof port === "number" || typeof port === "string" ? Number(port) : undefined;
  const portClass = ports.includes(number) ? "fixture-port" : Number.isInteger(number) ? "other-port" : "none";
  process.stderr.write(boundaryPrefix + JSON.stringify({
    category, role, shape, hostClass, portClass, dnsApi, kinds: callerKinds(), workerProof, dnsProof,
  }) + "\n");
}

if (gatewayMain) reportBoundary("preload-ready");

const ownerFile = (hash) => path.join(scratch, "talk-broker-" + hash + ".owner");
let startingEndpoint;
let connected = false;

function brokerFrames() {
  const frames = [];
  for (const line of (new Error().stack ?? "").split("\n")) {
    const match = /(file:\/\/\/[^()\r\n]+):(\d{1,7}):(\d{1,7})\)?$/u.exec(line);
    if (!match) continue;
    let file;
    try { file = fileURLToPath(match[1]); } catch { continue; }
    if (file.startsWith(path.join(runtime, "dist") + path.sep)) {
      frames.push([file, Number(match[2]), Number(match[3])]);
      if (frames.length === 3) break;
    }
  }
  return frames;
}

function isFrame(frame, file, line, column) {
  return frame?.[0] === file && frame[1] === line && frame[2] === column;
}

function stockCarrierProof() {
  const [start, attach, owner] = brokerFrames();
  const client = path.join(runtime, "dist", clientName);
  return {
    exactCarrier: !isMainThread && entry === carrier.toLowerCase(),
    exactCarrierData: !isMainThread && workerData !== null && typeof workerData === "object" &&
      Object.keys(workerData).length === 1 && Object.hasOwn(workerData, "port") && workerData.port instanceof MessagePort,
    exactResourceStart: isFrame(start, client, 5, 1472),
    exactResourceAttach: isFrame(attach, client, 5, 2250),
    exactCarrierAttach: isFrame(owner, carrier, 3, 3033),
  };
}

function brokerOwnerValue(hash, brokerPid) {
  return JSON.stringify({ nonce, process: process.pid, hash, broker: brokerPid });
}

function isStockStartupRetry(hash) {
  const [start, attach, owner] = brokerFrames();
  const client = path.join(runtime, "dist", clientName);
  if (!gatewayMain || !isFrame(start, client, 5, 1472)) return false;
  if (startingEndpoint !== undefined) return hash === startingEndpoint;
  if (!isFrame(attach, client, 5, 2250) || !isFrame(owner, path.join(runtime, "dist", lifecycleName), 11, 5539)) return false;
  startingEndpoint = hash;
  reportBoundary("owned-broker-wait");
  return true;
}

function refuse(category, details) {
  reportBoundary(category, details);
  throw new Error("The Talk fixture rejected an unowned boundary operation");
}

const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  const input = args[0];
  const endpoint = typeof input === "object" ? input?.path : input;
  if (typeof endpoint === "string" && stockPipe.test(endpoint)) {
    if (!isBroker) return refuse("denied-broker-listener");
    const hash = digest(endpoint);
    const registration = ownerFile(hash);
    const record = JSON.stringify({ nonce, hash, pid: process.pid });
    this.prependOnceListener("listening", () => {
      writeFileSync(registration, record, { flag: "wx", mode: 0o600 });
      this.once("close", () => {
        try {
          if (readFileSync(registration, "utf8") === record) unlinkSync(registration);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      });
    });
  } else {
    const port = typeof input === "object" ? input?.port : input;
    const host = typeof input === "object" ? input?.host : args[1];
    if (!isGateway || Number(port) !== ports[1] || !["127.0.0.1", "::1"].includes(host)) {
      return refuse("denied-unowned-listener");
    }
  }
  return Reflect.apply(listen, this, args);
};

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function restrictedConnect(...incoming) {
  const args = Array.isArray(incoming[0]) ? incoming[0] : incoming;
  const [first, second] = args;
  const options = typeof first === "number" ? { port: first, host: second } : first;
  const endpoint = typeof first === "string" ? first : options?.path;
  if (gatewayMain && dialingOwnedLiveProvider && options?.host === "127.0.0.1" &&
    Number(options.port) === ownedLivePort && options.path === undefined &&
    options.socketPath === undefined) {
    return Reflect.apply(connect, this, incoming);
  }
  if (typeof endpoint === "string" && stockPipe.test(endpoint)) {
    const workerProof = gatewayMain ? undefined : stockCarrierProof();
    if (workerProof && !Object.values(workerProof).every((attested) => attested === true)) {
      return refuse("denied-broker-client", { workerProof });
    }
    const hash = digest(endpoint);
    const registration = ownerFile(hash);
    let record;
    try {
      const stat = lstatSync(registration);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 || realpathSync(registration) !== registration) {
        return refuse("denied-broker-registration");
      }
      record = JSON.parse(readFileSync(registration, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") return refuse("denied-broker-registration");
      if (!isStockStartupRetry(hash)) return refuse("denied-broker-unregistered");
      // Stock startup retries without touching the endpoint until its owner binds.
      process.nextTick(() => this.destroy(Object.assign(new Error("Owned broker is still starting"), { code: "ENOENT" })));
      return this;
    }
    if (record?.nonce !== nonce || record.hash !== hash || !Number.isSafeInteger(record.pid) || record.pid <= 0 ||
        (startingEndpoint !== undefined && startingEndpoint !== hash)) {
      return refuse("denied-broker-registration");
    }
    if (workerProof && process.env[gatewayBrokerOwner] !== brokerOwnerValue(hash, record.pid)) {
      return refuse("denied-broker-worker-association", { workerProof });
    }
    if (!connected) this.once("connect", () => {
      if (connected) return;
      connected = true;
      if (gatewayMain) {
        // Stock Native Worker carrier creation uses SHARE_ENV. Only this
        // successful registered fixture-side connect tags the exact owner.
        process.env[gatewayBrokerOwner] = brokerOwnerValue(hash, record.pid);
        reportBoundary("owned-broker-connected");
      } else {
        reportBoundary("owned-broker-carrier-connected", { workerProof });
      }
    });
    return Reflect.apply(connect, this, incoming);
  }
  if (
    !options || typeof options !== "object" || options.path !== undefined || options.socketPath !== undefined ||
    options.host !== "127.0.0.1" || !ports.includes(Number(options.port))
  ) {
    const pipe = typeof endpoint === "string" && /^\\\\\.\\pipe\\/u.test(endpoint);
    const category = pipe ? "denied-other-pipe"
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

if (gatewayMain) {
  const connectTls = tls.connect;
  tls.connect = function dialFixtureLiveProvider(options, ...rest) {
    if (options?.host !== liveAuthority && options?.hostname !== liveAuthority &&
      options?.servername !== liveAuthority) {
      return Reflect.apply(connectTls, this, [options, ...rest]);
    }
    if (!options || typeof options !== "object" || Array.isArray(options) ||
      (options.host !== undefined && options.host !== liveAuthority) ||
      (options.hostname !== undefined && options.hostname !== liveAuthority) ||
      options.servername !== liveAuthority || Number(options.port) !== 443 ||
      options.path !== undefined || options.socketPath !== undefined || options.socket !== undefined ||
      options.rejectUnauthorized === false || options.ca !== undefined || options.secureContext !== undefined ||
      (options.checkServerIdentity !== undefined && options.checkServerIdentity !== tls.checkServerIdentity) ||
      rest.length > 1 || rest.some((argument) => typeof argument !== "function")) {
      return refuse("denied-live-provider-tls-shape");
    }
    dialingOwnedLiveProvider = true;
    try {
      // Logical TLS identity stays api.openai.com. Only its socket destination is substituted.
      // NODE_EXTRA_CA_CERTS belongs to this process and the regular TLS verifier remains active.
      return Reflect.apply(connectTls, this, [{
        ...options, host: "127.0.0.1", hostname: "127.0.0.1", port: ownedLivePort,
        rejectUnauthorized: true, servername: liveAuthority, checkServerIdentity: tls.checkServerIdentity,
      }, ...rest]);
    } finally {
      dialingOwnedLiveProvider = false;
    }
  };
}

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
        const dnsProof = describeDeniedDns(host, args[0], name === "lookup" && owner === dns.promises);
        if (dnsProof.attestedCatalogChain) {
          reportBoundary("offline-catalog-refused", { host, dnsApi: "lookup", dnsProof });
          // A normal failure shape for exactly the verified optional catalog's lookup.
          // No resolver or socket is called, and other lookups remain fatal to the test.
          throw Object.assign(new Error("Optional catalog unavailable in the isolated fixture"), { code: "ENOTFOUND" });
        }
        reportBoundary("denied-dns", { host, dnsApi: name === "lookup" ? "lookup" : "resolver", dnsProof });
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
