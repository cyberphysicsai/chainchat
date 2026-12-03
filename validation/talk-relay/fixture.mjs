import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { createServer as claimTcpPort } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { startRelayProvider } from "./relay-provider.mjs";

const [releaseArg, scratchArg, mode] = process.argv.slice(2);
assert.ok(releaseArg && scratchArg && process.argv.length === 5);
assert.ok(mode === "active" || mode === "enforcement-unavailable" || mode === "gpt-live-relay");
const enforcementUnavailable = mode === "enforcement-unavailable";
const usesGptLiveRelay = mode === "gpt-live-relay";
const [release, scratch] = await Promise.all([fs.realpath(releaseArg), fs.realpath(scratchArg)]);
assert.equal(process.platform, "win32");
assert.match(path.basename(scratch), /^cc-talk-delegation-[0-9a-f]{32}$/u);
for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR"]) {
  assert.equal(path.resolve(process.env[key]), scratch, "The launcher must isolate all home and temp paths");
}
assert.deepEqual(await fs.readdir(scratch), [], "The fixture only accepts an empty owned root");
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
async function hashFile(file) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest("hex");
}
const source = "d2b560e2b26135dfb32f7e7182d6953b988dd2c4";
const sourceTree = "ebd48f4c77e8d15ce4175c3148f8eaef1366be1c";
const skillTree = "b74f5d5318e96e0b31efc678ef14753a0787d71b";
const skillRevision = "7fb41d7087aacc23e390441458e680d63c27d15a";
const artifact = JSON.parse(await fs.readFile(new URL("./candidate-runtime.json", import.meta.url), "utf8"));
assert.equal(artifact.source, source);
assert.equal(artifact.tree, sourceTree);
assert.equal(artifact.skillTree, skillTree);
assert.equal(artifact.workflowRun, 47189129628);
assert.ok(Number.isSafeInteger(artifact.artifactId) && artifact.artifactId > 0);
const requiredFiles = [
  "release-manifest.json", "openclaw-fork.tgz", "node/node.exe", "python/python.exe",
  "node_modules/openclaw/openclaw.mjs", "node_modules/openclaw/package.json",
  "node_modules/openclaw/dist/build-info.json", "chainchat/index.js",
  "node_modules/openclaw/dist/attempt-CHIWiz0B.mjs",
  "node_modules/openclaw/dist/chainchat-desktop-policy-CCp7bK4v.mjs",
  "node_modules/openclaw/dist/dashboard-session-title-CH1P0kCy.mjs",
  "chainchat/skill/proof-of-interaction/timechain.py",
  ...["file-access-runtime", "gateway-runtime", "plugin-entry", "run-command", "state-paths"]
    .map((name) => "node_modules/openclaw/dist/plugin-sdk/" + name + ".js"),
];
assert.deepEqual(Object.keys(artifact.files).sort(), requiredFiles.sort());
for (const digest of Object.values(artifact.files)) assert.match(digest, /^[a-f0-9]{64}$/u);
const pins = artifact.files;
for (const [name, digest] of Object.entries(pins)) {
  const full = path.join(release, name);
  assert.equal(await fs.realpath(full), full, "Pinned fixture member redirected");
  assert.equal(await hashFile(full), digest, "Pinned fixture member differs: " + name);
}
assert.equal((await fs.realpath(process.execPath)).toLowerCase(), path.join(release, "node", "node.exe").toLowerCase());
const runtime = path.join(release, "node_modules", "openclaw");
const broker = path.join(runtime, "dist", "process", "spawn-broker", "worker.js");
const pluginRoot = path.join(release, "chainchat");
const pythonPath = path.join(release, "python", "python.exe");
const skillName = "proof-of-interaction";
const skillRoot = path.join(pluginRoot, "skill", skillName);
const skillMember = "chainchat/skill/" + skillName + "/SKILL.md";
const skillFile = path.join(release, skillMember);
const manifest = JSON.parse(await fs.readFile(path.join(release, "release-manifest.json"), "utf8"));
const build = JSON.parse(await fs.readFile(path.join(runtime, "dist", "build-info.json"), "utf8"));
assert.equal(manifest.version, artifact.version);
assert.equal(manifest.source, source);
assert.equal(manifest.canonicalSkillTree, skillTree);
assert.equal(build.commit, manifest.source);
assert.equal(build.version, "2026.11.13");
for (const name of ["chainchat/openclaw.plugin.json", "chainchat/package.json", "chainchat/skill/provenance.json", skillMember]) {
  const file = path.join(release, name);
  assert.equal(await fs.realpath(file), file);
  assert.match(manifest.files[name] ?? "", /^[a-f0-9]{64}$/u);
  assert.equal(await hashFile(file), manifest.files[name]);
}
const skillProvenance = JSON.parse(await fs.readFile(path.join(pluginRoot, "skill", "provenance.json"), "utf8"));
const skillInstruction = await fs.lstat(skillFile);
assert.ok(skillInstruction.isFile() && skillInstruction.nlink === 1 && skillInstruction.size > 0 &&
  skillInstruction.size <= 256 * 1024, "The packaged skill instructions must be a bounded, regular file");
assert.equal(skillProvenance.commit, skillRevision);
assert.equal(skillProvenance.tree, skillTree);
assert.equal(skillProvenance.files?.["SKILL.md"], manifest.files[skillMember], "The two pinned manifests must agree");
const declaration = JSON.parse(await fs.readFile(path.join(pluginRoot, "openclaw.plugin.json"), "utf8"));
const extension = JSON.parse(await fs.readFile(path.join(pluginRoot, "package.json"), "utf8"));
assert.equal(declaration.id, "chainchat");
assert.equal(declaration.activation?.onStartup, true);
assert.deepEqual(declaration.activation?.onCapabilities, ["hook"]);
assert.equal(declaration.enabledByDefault, true);
assert.deepEqual(declaration.skills, ["./skill"]);
assert.deepEqual(extension.openclaw?.extensions, ["./index.js"]);
console.log(JSON.stringify({ stockTalkPluginDeclarationVerified: true, stockSkillInstructionBytesVerified: true }));

// Read the exact package-attested SDK bytes from the same installed plugin boundary.
const chainChatSdkMembers = Object.fromEntries(
  ["file-access-runtime", "gateway-runtime", "plugin-entry", "run-command", "state-paths"].map((name) =>
    [name, pins["node_modules/openclaw/dist/plugin-sdk/" + name + ".js"]]),
);
const knownLoadCodes = [
  "ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED",
  "ERR_UNSUPPORTED_ESM_URL_SCHEME", "ERR_UNKNOWN_FILE_EXTENSION", "ERR_INVALID_PACKAGE_CONFIG",
  "ERR_INVALID_MODULE_SPECIFIER", "ERR_INVALID_ARG_TYPE", "ERR_INVALID_URL", "ERR_REQUIRE_ESM",
  "ERR_REQUIRE_ASYNC_MODULE", "ERR_DLOPEN_FAILED", "ERR_IMPORT_ATTRIBUTE_MISSING",
  "ERR_ACCESS_DENIED", "ERR_WORKER_OUT_OF_MEMORY", "ERROR_FILENAME_EXCED_RANGE",
  "ENAMETOOLONG", "EACCES", "EPERM", "ENOENT", "EINVAL", "EEXIST", "ENOTDIR", "EBUSY",
];

async function verifyChainChatSdkResolution() {
  const packageFile = path.join(runtime, "package.json");
  const exactPackage = (await fs.realpath(packageFile)) === packageFile &&
    (await hashFile(packageFile)) === pins["node_modules/openclaw/package.json"];
  if (!exactPackage) return { exactPackage, checks: {} };
  const fromEntry = createRequire(path.join(pluginRoot, "index.js"));
  const checks = {};
  for (const [name, digest] of Object.entries(chainChatSdkMembers)) {
    const expected = path.join(runtime, "dist", "plugin-sdk", name + ".js");
    try {
      const resolved = fromEntry.resolve("openclaw/plugin-sdk/" + name);
      checks[name] = resolved === expected && (await fs.realpath(expected)) === expected
        ? (await hashFile(expected)) === digest ? "exact" : "digest-mismatch"
        : "outside-expected-member";
    } catch (error) {
      checks[name] = knownLoadCodes.includes(error?.code) ? error.code : "other-error";
    }
  }
  return { exactPackage, checks };
}

const sdkResolution = await verifyChainChatSdkResolution().catch((error) => ({
  exactPackage: false,
  code: knownLoadCodes.includes(error?.code) ? error.code : "other-error",
}));
console.log(JSON.stringify({ talkPoiSdkResolution: sdkResolution }));
assert.ok(sdkResolution.exactPackage && Object.values(sdkResolution.checks).every((result) => result === "exact"));
const { WebSocketServer } = createRequire(path.join(runtime, "package.json"))("ws");

const gatewayToken = randomUUID();
const voiceToken = usesGptLiveRelay ? "chainchat-fixture-" + randomUUID().replaceAll("-", "") : randomUUID();
const modelToken = randomUUID();
const agentId = "talk-delegation-fixture";
const controlAgentId = "talk-poi-text-control";
const controlQuestion = "Reply briefly for the isolated Talk PoI text control. Do not use tools.";
const controlReply = "The isolated PoI text control completed.";
const unavailableMessage = "ChainChat could not verify Proof of Interaction for this agent turn. The model request was stopped.";
const poiFacts = { status: false, readiness: false, malformedReadinessDenied: false,
  talkOnlyScopeDenied: false, controlWire: false, ordinaryTextFinal: false };
const textProvider = "talkfixture";
const defaultModel = "text-fixture-default";
const selectedModel = "text-fixture-selected";
const voiceModel = usesGptLiveRelay ? "gpt-live-1" : "gpt-realtime-2.1";
const consult = "openclaw_agent_consult";
const readWord = "voice-readback-coral-citrine";
const steerWord = "voice-steer-request-cobalt-orchard";
const deniedWord = "voice-denied-request-untouched-azalea";
const cancelWord = "voice-cancel-request-silver-lantern";
const positiveQuestion = "Read the disposable note.txt and return its exact harmless test word.";
const cancelQuestion = "Wait for the disposable fixture to finish the cancellation observation.";
const assistantReply = "I read the local test note. Its test word is " + readWord + ".";
const state = path.join(scratch, "state");
const workspace = path.join(scratch, "workspace");
const note = path.join(workspace, "note.txt");
const configPath = path.join(state, "openclaw.json");
const captured = { modelPosts: 0, received: 0, completed: 0, blockedMethod: 0, relayConnections: 0, startedRead: 0 };
const voiceOutputs = [];
const events = [];
const unrelatedEvents = [];
const clients = [];
const modelRequests = new Map();
const discoverableSkillAgents = new Set();
let socket, gateway, fault, stage = "initialize";
let relayId;
let liveProvider;
let gatewayClosed = false;
const boundaryRecords = [];
const gatewayCategories = new Set();
const chainChatLoadErrors = [];
const loadOperations = ["open", "stat", "lstat", "realpath", "mkdir", "rename", "readlink", "copyfile", "spawn"];

function captureChainChatLoadError(line) {
  const primary = /\[plugins\] chainchat failed during load from [^\r\n]{1,1024}?: /u.exec(line);
  const summary = /\[plugins\] plugin failed during load: (.*) \(plugin=chainchat(?:[,)]|$)/u.exec(line);
  if ((!primary && !summary) || chainChatLoadErrors.length >= 4) return;
  const detail = (primary ? line.slice(primary.index + primary[0].length) : summary[1]).replaceAll("\\", "/");
  const tokens = /\b(?:ERR_[A-Z0-9_]+|ERROR_[A-Z0-9_]+|MODULE_NOT_FOUND|E[A-Z0-9]{3,14})\b/gu;
  const codes = new Set(detail.match(tokens) ?? []);
  const causes = [
    ["module-missing", /cannot find (?:package|module)|could not resolve module/iu],
    ["sdk-export-missing", /does not provide an export named|not defined by ["']exports["']/iu],
    ["esm-url-scheme", /only URLs with a scheme|unsupported ESM URL scheme/iu],
    ["native-loader", /unable to load host Plugin SDK natively|native ESM capture has no live workspace owner/iu],
    ["entry-capture", /plugin (?:module|entry) (?:capture|path)|plugin snapshot|captured module|runtime worker generation/iu],
    ["module-syntax", /SyntaxError|Unexpected token|Cannot use import statement outside a module/iu],
    ["module-loader-cycle", /circular import|require cycle|before initialization/iu],
    ["native-addon", /not a valid Win32 application|cannot load native (?:binding|addon)|specified module could not be found/iu],
    ["filesystem-permission", /access is denied|permission denied|operation not permitted/iu],
    ["filesystem-path-length", /filename or extension is too long|path too long/iu],
  ].filter(([, pattern]) => pattern.test(detail)).map(([label]) => label);
  const sdkMembers = Object.keys(chainChatSdkMembers).filter((name) =>
    detail.includes("/plugin-sdk/" + name + ".js") || detail.includes("openclaw/plugin-sdk/" + name));
  const moduleClasses = [
    ["/chainchat/index.js", "chainchat-entry"], ["/node_modules/openclaw/", "openclaw-package"],
    ["/node_modules/jiti/", "source-loader"], ["/node_modules/@openclaw/fs-safe/", "native-file-boundary"],
    ["/node_modules/es-module-lexer/", "module-grammar"], ["/node_modules/@openclaw/", "openclaw-dependency"],
  ].filter(([part]) => detail.toLowerCase().includes(part)).map(([, label]) => label);
  if (/\.node(?:['"\s,]|$)/iu.test(detail)) moduleClasses.push("native-binary");
  const operations = loadOperations.filter((name) =>
    new RegExp("\\b" + name + "(?:Sync)? (?:['\"]|[A-Z]:[/])", "u").test(detail));
  const record = {
    lineClass: primary ? "load-error" : "registry-summary",
    codes: knownLoadCodes.filter((code) => codes.has(code)),
    causes,
    sdkMembers,
    moduleClasses,
    operations,
  };
  if (!chainChatLoadErrors.some((prior) => JSON.stringify(prior) === JSON.stringify(record))) {
    chainChatLoadErrors.push(record);
  }
}
const startupPluginTrace = {
  chainchat: { attempted: false, loadFailed: false, registerReached: false, registerFailed: false },
  openai: { attempted: false, loadFailed: false, registerReached: false, registerFailed: false },
  startupPlanRan: false,
  pluginRegistryPublished: false,
};
const readinessObserved = { socketError: false, nonReadyHttp: false };
const allowedBoundary = {
  category: ["preload-ready", "literal-loopback-lookup", "owned-broker-wait", "owned-broker-connected",
    "owned-gpt-live-socket-proxy",
    "owned-broker-carrier-connected", "denied-broker-worker-association",
    "denied-broker-listener", "denied-unowned-listener", "denied-broker-client", "denied-broker-registration",
    "denied-broker-unregistered", "denied-other-pipe", "denied-tcp",
    "denied-unknown-socket", "denied-dns", "denied-datagram"],
  role: ["gateway-main", "node-main", "node-worker"],
  shape: ["none", "normalized", "options", "positional"],
  hostClass: ["fixture-ipv4", "other-loopback", "other", "none"],
  portClass: ["fixture-port", "other-port", "none"],
};
const knownCallers = ["stock-resource-client", "stock-worker-lifecycle", "stock-broker-worker",
  "openclaw", "node-net", "node-dns", "undici"];
const poiRegistryReads = [];
const poiLoadedModules = new Set();

function collectStartupLine(line) {
  if (line.length > 2048) return;
  const loaded = /^CC_TALK_POI_MODULE (embedded-attempt|desktop-policy|builtin-harness|embedded-agent|harness-selection)$/u.exec(line);
  if (loaded) {
    poiLoadedModules.add(loaded[1]);
    console.log(JSON.stringify({ talkPoiLoadedRuntimeModule: loaded[1] }));
    return;
  }
  const poiPrefix = "CC_TALK_POI_REGISTRY ";
  if (line === "CC_TALK_POI_REGISTRY_UNAVAILABLE") {
    console.log(JSON.stringify({ talkPoiRegistryUnavailable: true }));
    return;
  }
  if (line.startsWith(poiPrefix)) {
    if (poiRegistryReads.length >= 4) return;
    let input;
    try { input = JSON.parse(line.slice(poiPrefix.length)); } catch { return; }
    const scopes = ["processRoot", "initialized", "request", "generation"];
    const statuses = ["absent", "no-chainchat", "loaded", "error", "disabled", "other"];
    if (!allowedBoundary.role.includes(input?.role) || !Array.isArray(input.effective) ||
        input.effective.length !== 3 || !input.effective.every((value) => typeof value === "boolean") ||
        !scopes.every((scope) => statuses.includes(input.reports?.[scope]?.status))) return;
    const callers = ["attempt-DdvJUQYd", "runtime-plugins-CVoDCwMd", "prepared-model-runtime.facts-BYu9i4nc",
      "agent-session-loop", "agent-harness", "openai-completions", "undici"];
    const record = { role: input.role, effective: input.effective,
      desktopEnv: { releasePresent: input.desktopEnv?.releasePresent === true,
        canonicalRoot: input.desktopEnv?.canonicalRoot === true },
      callers: Array.isArray(input.callers) ? callers.filter((kind) => input.callers.includes(kind)) : [],
      loadedModules: [...poiLoadedModules],
      reports: Object.fromEntries(scopes.map((scope) => {
        const facts = input.reports[scope];
        return [scope, { status: facts.status, prompt: facts.prompt === true, gate: facts.gate === true,
          end: facts.end === true }];
      })) };
    poiRegistryReads.push(record);
    console.log(JSON.stringify({ talkPoiModelDispatchRegistry: record }));
    return;
  }
  const prefix = "CC_TALK_STARTUP_BOUNDARY ";
  if (line.startsWith(prefix)) {
    if (boundaryRecords.length >= 16) return;
    let parsed;
    try { parsed = JSON.parse(line.slice(prefix.length)); } catch { return; }
    if (!parsed || typeof parsed !== "object") return;
    const output = {};
    for (const [field, allowed] of Object.entries(allowedBoundary)) {
      if (!allowed.includes(parsed[field])) return;
      output[field] = parsed[field];
    }
    if (parsed.dnsApi === "lookup" || parsed.dnsApi === "resolver") output.dnsApi = parsed.dnsApi;
    if (parsed.workerProof && typeof parsed.workerProof === "object") {
      output.workerProof = Object.fromEntries([
        "exactCarrier", "exactCarrierData", "exactResourceStart", "exactResourceAttach", "exactCarrierAttach",
      ].map((key) => [key, parsed.workerProof[key] === true]));
    }
    output.kinds = knownCallers.filter((kind) => Array.isArray(parsed.kinds) && parsed.kinds.includes(kind));
    if (boundaryRecords.some((entry) => JSON.stringify(entry) === JSON.stringify(output))) return;
    boundaryRecords.push(output);
    console.log(JSON.stringify({ talkBoundary: output }));
    return;
  }
  captureChainChatLoadError(line);
  const trace = /startup trace: plugins\.gateway-load\.plugin\.(chainchat|openai) /u.exec(line);
  if (trace) {
    const facts = startupPluginTrace[trace[1]];
    facts.attempted = true;
    facts.loadFailed ||= /\bloadFailedCount=1\.0\b/u.test(line);
    facts.registerReached ||= /\bregisterMs=\d{1,9}\.\d\b/u.test(line);
    facts.registerFailed ||= /\bregisterFailedCount=1\.0\b/u.test(line);
  }
  startupPluginTrace.startupPlanRan ||= /startup trace: plugins\.gateway-prepare /u.test(line);
  startupPluginTrace.pluginRegistryPublished ||=
    /startup trace: plugins\.runtime-post-bind loadedPluginCount=\d{1,9}\.\d gatewayMethodCount=\d{1,9}\.\d/u.test(line);
  const patterns = [
    ["chainchat-load-phase-failed", /\[plugins\] chainchat failed during load\b|plugin failed during load.*\(plugin=chainchat[,)]/iu],
    ["chainchat-register-phase-failed", /\[plugins\] chainchat failed during register\b|plugin failed during register.*\(plugin=chainchat[,)]/iu],
    ["chainchat-candidate-rejected", /blocked plugin candidate:.*chainchat|configured plugin path.*chainchat/iu],
    ["broker-readiness-deadline", /spawn broker readiness deadline exceeded/iu],
    ["broker-attachment-error", /native resource (?:attachment|transport|response identity)/iu],
    ["gateway-refused-config", /invalid config|configuration is invalid|unknown configuration|ZodError/iu],
    ["gateway-bind-error", /EADDRINUSE|listen EACCES|failed to bind/iu],
    ["gateway-memory-error", /heap out of memory|allocation failed/iu],
    ["gateway-plugin-load-error", /failed to load plugin|plugin file .*could not be loaded/iu],
    ["chainchat-entry-unavailable", /chainchat.*(?:not found|unavailable)|configured plugin load path .*chainchat/iu],
    ["chainchat-import-error", /chainchat.*(?:ERR_MODULE_NOT_FOUND|failed to load|cannot find package|import failed)|(?:failed to load|import failed).*chainchat/iu],
    ["chainchat-plugin-ownership-warning", /chainchat.*(?:owner mismatch|untrusted|permission denied|world-writable|blocked suspicious)/iu],
    ["chainchat-disabled", /chainchat.*(?:disabled|not in allowlist|not selected)/iu],
    ["node-preload-error", /ERR_INVALID_URL|ERR_MODULE_NOT_FOUND|bad option|not allowed in NODE_OPTIONS/iu],
  ];
  for (const [category, pattern] of patterns) if (pattern.test(line)) gatewayCategories.add(category);
}

function observeStartup(stream) {
  let pending = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    const lines = (pending + chunk).split(/\r?\n/u);
    pending = lines.pop().slice(-2048);
    for (const line of lines) collectStartupLine(line);
  });
  stream.on("end", () => collectStartupLine(pending));
}
function progress(value) {
  stage = value;
  console.log(JSON.stringify({ talkDelegationStage: value }));
}
function redact(value) {
  return [gatewayToken, voiceToken, modelToken, release, scratch].reduce(
    (current, privateValue) => current.replaceAll(privateValue, "[fixture]"),
    String(value),
  );
}
function messageText(content) {
  return typeof content === "string" ? content : (content ?? []).map((part) => part?.text ?? "").join("\n");
}
function allText(body) {
  return body.messages.map((entry) => messageText(entry.content)).join("\n");
}
function sse(response, delta, stop) {
  const responseMeta = { id: "chatcmpl-" + randomUUID(), object: "chat.completion.chunk", created: 1, model: selectedModel };
  const write = (choices, extra = {}) => response.write("data: " + JSON.stringify({ ...responseMeta, choices, ...extra }) + "\n\n");
  write([{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }]);
  write([{ index: 0, delta: {}, finish_reason: stop }], {
    usage: { prompt_tokens: 83, completion_tokens: 13, total_tokens: 96 },
  });
  response.end("data: [DONE]\n\n");
}
async function readBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    assert.ok(bytes <= 1024 * 1024, "Oversized fixture model request");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function isAbsoluteWindowsPath(value) {
  return typeof value === "string" && /^[a-z]:[/\\]/iu.test(value) &&
    !/(?:^|[/\\])\.{1,2}(?:[/\\]|$)|\x00/u.test(value);
}

function sameWindowsPath(value, expected) {
  return isAbsoluteWindowsPath(value) && path.win32.relative(expected, value) === "";
}

function readPoIGuidancePaths(system) {
  const lines = system.split(/\r?\n/u);
  const guidanceLines = lines.filter((line) => line.startsWith("Your agent's Timechain and registry are at "));
  if (guidanceLines.length !== 1) return [];
  const jsonString = /("(?:[^"\\]|\\.)*")/u.source;
  const match = new RegExp("^Your agent's Timechain and registry are at " + jsonString +
    "\\. Use " + jsonString + " with modules in " + jsonString + "\\.$", "u").exec(guidanceLines[0]);
  try {
    return match ? match.slice(1).map((value) => JSON.parse(value)) : [];
  } catch {
    return [];
  }
}

function getSkillCatalogLocations(system) {
  const catalogs = [...system.replaceAll("\r\n", "\n")
    .matchAll(/^<available_skills>\n([\s\S]*?)\n<\/available_skills>$/gmu)];
  if (catalogs.length !== 1) return [];
  const locations = [];
  for (const [, block] of catalogs[0][1].matchAll(/^ {2}<skill>\n([\s\S]*?)\n {2}<\/skill>$/gmu)) {
    if (/^ {4}<name>proof-of-interaction<\/name>$/mu.test(block)) {
      const location = /^ {4}<location>(.*)<\/location>$/mu.exec(block)?.[1] ?? "";
      locations.push(location.replaceAll("&lt;", "<").replaceAll("&gt;", ">")
        .replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&"));
    }
  }
  return locations;
}

async function isListedCanonicalSkill(value) {
  if (typeof value !== "string") return false;
  const location = /^~[/\\]/u.test(value) ? scratch + path.sep + value.slice(2) : value;
  if (sameWindowsPath(location, skillFile)) return true;
  const pluginLink = path.join(state, "plugin-skills", skillName, "SKILL.md");
  // Resolve only this exact OpenClaw-generated link, never prompt-supplied filesystem targets.
  return sameWindowsPath(location, pluginLink) &&
    (await fs.realpath(pluginLink).then((resolved) => sameWindowsPath(resolved, skillFile), () => false));
}

// The synthetic text peer intentionally cannot emit exec, writes or arbitrary tool input.
const peer = createServer(async (request, response) => {
  try {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: selectedModel }, { id: defaultModel }] }));
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      captured.blockedMethod++;
      response.writeHead(404).end();
      return;
    }
    captured.modelPosts++;
    assert.ok(request.headers.authorization === "Bearer " + modelToken, "The synthetic model credential did not match");
    const raw = await readBody(request);
    assert.ok(![gatewayToken, voiceToken, modelToken, deniedWord].some((value) => raw.includes(value)), "An unauthorized value entered inference");
    const body = JSON.parse(raw);
    const content = allText(body);
    const userMessages = body.messages.filter((row) => row.role === "user").map((row) => messageText(row.content));
    const system = body.messages.filter((row) => row.role === "system" || row.role === "developer")
      .map((row) => messageText(row.content)).join("\n");
    const finalUserText = userMessages.at(-1);
    const titleEnvelope = (() => {
      try {
        const value = JSON.parse(finalUserText);
        return Boolean(value && typeof value.conversationLabelSource === "string" &&
          Object.keys(value).length === 1);
      } catch {
        return false;
      }
    })();
    const dashboardTitle = system.includes("Generate a concise session title (3-6 words, max 60 characters)") &&
      system.includes('"conversationLabelSource"') && titleEnvelope;
    console.log(JSON.stringify({ fixtureModelRouteObserved: dashboardTitle ? "dashboard-title" : "other",
      titleEnvelope, selectedModel: body.model === selectedModel }));
    assert.equal(dashboardTitle, false, "An explicitly named fixture session requested background model naming");
    assert.equal(enforcementUnavailable, false, "An unavailable PoI turn reached model inference");
    const userText = userMessages.join("\n");
    const job = userText.includes(controlQuestion) ? "ordinary-control"
      : userText.includes(cancelQuestion) ? "cancel"
        : userText.includes(positiveQuestion) ? content.includes(readWord) ? "read-complete" : "read-start"
          : "unclassified";
    assert.equal(body.model, selectedModel, "The fixture conversation must use the session-selected model");
    assert.equal(body.stream, true);
    const markers = system.split("[ChainChat Proof of Interaction]").length - 1;
    const selectedOwner = job === "ordinary-control" ? controlAgentId : agentId;
    const ownChain = path.join(state, "chainchat", "agents", "agent-" + selectedOwner);
    const [promptChain, promptPython, promptSkillRoot] = readPoIGuidancePaths(system);
    const canonicalSkillRoot = sameWindowsPath(promptSkillRoot, skillRoot);
    const canonicalPython = sameWindowsPath(promptPython, pythonPath);
    const canonicalRevision = system.split(/\r?\n/u).includes("Your installed canonical skill revision is " + skillRevision + ".");
    const ownAgentChain = sameWindowsPath(promptChain, ownChain);
    const locations = getSkillCatalogLocations(system);
    const canonicalListedSkill = locations.length === 1 && await isListedCanonicalSkill(locations[0]);
    const canonicalDiscoveredSkill = discoverableSkillAgents.has(selectedOwner);
    const names = (body.tools ?? []).map((row) => row.function?.name);
    const read = names.find((name) => name?.toLowerCase() === "read");
    const skillReadAdvertised = names.includes("skills_read");
    const chainFilePresent = await fs.stat(path.join(ownChain, "chain", "rings.jsonl"))
      .then((entry) => entry.isFile() && entry.size > 0, () => false);
    console.log(JSON.stringify({ talkPoiProviderBoundary: job, selectedModel: true,
      taggedContext: markers === 1, unexpectedMarkerMultiplicity: markers > 1,
      canonicalSkillRoot, canonicalPython, canonicalRevision, canonicalListedSkill, canonicalDiscoveredSkill,
      listedSkillCount: locations.length, skillReadAdvertised, readAdvertised: Boolean(read), ownAgentChain, chainFilePresent }));
    assert.notEqual(job, "unclassified", "The observed provider call was not a known Talk or ordinary text request");
    assert.equal(markers, 1, "The classified model call must carry one native PoI context");
    assert.ok(canonicalSkillRoot && canonicalPython && canonicalRevision && ownAgentChain && chainFilePresent,
      "The loaded PoI context must match the exact installed skill and its own existing disposable chain");
    assert.ok(canonicalListedSkill && canonicalDiscoveredSkill && (read || skillReadAdvertised),
      "The model must be able to discover and read the same file through OpenClaw's native skill catalog");
    if (job === "ordinary-control") {
      assert.equal(poiFacts.controlWire, false);
      poiFacts.controlWire = true;
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      return sse(response, { content: controlReply }, "stop");
    }
    assert.ok(read, "Configured safe read missing from the delegated tool grant");
    assert.ok(!names.some((name) => /^(exec|process|write|edit|apply_patch|browser)$/iu.test(name)), "Delegated model gained a forbidden tool");
    assert.ok(!modelRequests.has(job), "Duplicate delegated request");
    captured.received++;
    const exchange = { body, content, read, response, closedEarly: false, released: false };
    modelRequests.set(job, exchange);
    response.on("close", () => { exchange.closedEarly = !response.writableFinished; });
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    response.flushHeaders();
    if (job === "read-complete") {
      const result = body.messages.find((row) => row.role === "tool" && row.tool_call_id === "fixtureReadOnce");
      assert.ok(messageText(result?.content).includes(readWord), "The actual native read result did not reach its delegated model");
    }
  } catch (error) {
    fault ??= error;
    if (!response.headersSent) {
      response.writeHead(400, { "content-type": "application/json" }).end('{"error":{"message":"Unexpected fixture inference"}}');
    } else {
      response.destroy();
    }
  }
});
function validateVoiceSessionUpdate(session, initialDetection) {
  const detection = session?.audio?.input?.turn_detection;
  assert.equal(session?.type, "realtime");
  assert.equal(detection?.type, "server_vad");
  assert.equal(typeof detection.create_response, "boolean");
  if (!initialDetection) {
    assert.ok(Array.isArray(session.tools) &&
      session.tools.filter((tool) => tool.name === consult).length === 1,
    "The initial realtime configuration must advertise its consult exactly once");
    return { ...detection };
  }
  // The stock GA bridge suppresses and restores auto-responses with a partial VAD-only update.
  assert.deepEqual(session, {
    type: "realtime",
    audio: { input: { turn_detection: { ...initialDetection, create_response: detection.create_response } } },
  }, "Only the initial configuration may change tools or other session fields");
  return initialDetection;
}

const realtime = new WebSocketServer({ server: peer, path: "/realtime", maxPayload: 1024 * 1024 });
realtime.on("error", (error) => { fault ??= error; });
realtime.on("connection", (client, request) => {
  try {
    assert.equal(++captured.relayConnections, 1);
    assert.ok(request.headers.authorization === "Bearer " + voiceToken);
    assert.equal(new URL(request.url, "http://127.0.0.1").searchParams.get("model"), voiceModel);
    socket = client;
  } catch (error) {
    fault ??= error;
    client.close();
    return;
  }
  client.on("error", (error) => { fault ??= error; });
  let voiceDetection;
  client.on("message", (data) => {
    try {
      const message = JSON.parse(data.toString());
      if (message.type === "session.update") {
        voiceDetection = validateVoiceSessionUpdate(message.session, voiceDetection);
        client.send(JSON.stringify({ type: "session.updated" }));
      }
      if (message.type === "conversation.item.create" && message.item?.type === "function_call_output") {
        assert.ok(voiceOutputs.length < 12);
        voiceOutputs.push({ id: message.item.call_id, output: message.item.output });
      }
    } catch (error) {
      fault ??= error;
    }
  });
});

async function waitFor(callback, description, duration = 45_000) {
  const deadline = Date.now() + duration;
  while (Date.now() < deadline) {
    if (fault) throw fault;
    assert.ok(!gateway || gateway.exitCode === null, "Disposable Gateway exited");
    const result = await callback();
    if (result) return result;
    await delay(90);
  }
  throw new Error("Timed out waiting for " + description);
}
function identity() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    deviceId: sha256(publicKey.export({ type: "spki", format: "der" }).subarray(-32)),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }),
  };
}
async function connect(GatewayClient, endpoint, scopes, sink, observeHello) {
  let ready = false;
  const connection = new GatewayClient({
    url: endpoint,
    deviceAuthScope: endpoint,
    token: gatewayToken,
    role: "operator",
    clientName: "cli",
    mode: "backend",
    scopes,
    sharedStateMode: "read-only",
    deviceIdentity: identity(),
    onHelloOk: (hello) => {
      observeHello?.({
        commitMatches: hello?.server?.commit === manifest.source.slice(0, 7) ||
          hello?.server?.commit === manifest.source,
        chainChatStatusAdvertised: hello?.features?.methods?.includes("chainchat.status") === true,
        chainChatReadinessAdvertised: hello?.features?.methods?.includes("chainchat.readiness") === true,
        talkRelayAdvertised: hello?.features?.methods?.includes("talk.session.create") === true,
      });
      ready = true;
    },
    onConnectError: (error) => { fault ??= error; },
    onEvent: (envelope) => {
      if (["talk.event", "chat"].includes(envelope.event)) {
        if (sink.length >= 600) {
          fault ??= new Error("Fixture received an unexpected event volume");
          return;
        }
        sink.push(envelope);
      }
    },
  });
  clients.push(connection);
  connection.start();
  await waitFor(() => ready, "synthetic authenticated operator");
  return (method, params, timeoutMs = 46_000) => connection.request(method, params, { timeoutMs });
}
function ownedEvent(predicate) {
  return events.find(({ event, payload }) => event === "talk.event" && payload?.relaySessionId === relayId && predicate(payload))?.payload;
}
async function beginConsult(owner, session, callId, question) {
  const countBefore = captured.received;
  if (enforcementUnavailable) progress("poi-unavailable-append-audio");
  await owner("talk.session.appendAudio", { sessionId: relayId, audioBase64: Buffer.alloc(960).toString("base64"), timestamp: Date.now() });
  const responseId = "response_" + callId;
  socket.send(JSON.stringify({ type: "response.created", response: { id: responseId, status: "in_progress" } }));
  socket.send(JSON.stringify({
    type: "response.done",
    response: {
      id: responseId,
      status: "completed",
      output: [{ id: "item_" + callId, type: "function_call", status: "completed", call_id: callId, name: consult, arguments: JSON.stringify({ question }) }],
    },
  }));
  if (enforcementUnavailable) progress("poi-unavailable-provider-tool-event");
  const toolEvent = await waitFor(
    () => ownedEvent(({ type, name, args }) => type === "toolCall" && name === consult && args?.question === question),
    "the native owner-scoped provider tool request",
  );
  assert.equal(captured.received, countBefore, "The browser-relay variant requires the native caller's consult RPC");
  // This is the real packaged browser's submitRealtimeTalkConsult RPC contract.
  if (enforcementUnavailable) progress("poi-unavailable-submit-consult");
  const call = await owner("talk.client.toolCall", {
    sessionKey: session.key,
    callId: toolEvent.callId,
    name: consult,
    args: toolEvent.args,
    relaySessionId: relayId,
  });
  assert.equal(call.agentId, agentId);
  assert.equal(call.agentSessionKey, session.key);
  assert.ok(call.runId);
  return { runId: call.runId, relayCallId: toolEvent.callId };
}

try {
  await Promise.all([workspace, state].map((directory) => fs.mkdir(directory, { mode: 0o700 })));
  await fs.writeFile(note, readWord + "\n", { flag: "wx" });
  const sourceBytes = await fs.readFile(note);
  await once(peer.listen(0, "127.0.0.1"), "listening");
  const peerPort = peer.address().port;
  const claimant = claimTcpPort().listen(0, "127.0.0.1");
  await once(claimant, "listening");
  const gatewayPort = claimant.address().port;
  await new Promise((resolve, reject) => claimant.close((error) => error ? reject(error) : resolve()));
  const gatewayOrigin = "http://127.0.0.1:" + gatewayPort;
  const endpoint = "ws://127.0.0.1:" + gatewayPort;
  let certificateAuthority;
  const voiceName = "marin";
  if (usesGptLiveRelay) {
    const certificatePath = (name) => fileURLToPath(new URL("./tls/" + name, import.meta.url));
    const readCertificate = async (name) => {
      const file = certificatePath(name);
      assert.equal(await fs.realpath(file), file);
      const info = await fs.lstat(file);
      assert.ok(info.isFile() && info.nlink === 1 && info.size > 0 && info.size < 32 * 1024);
      return fs.readFile(file);
    };
    const [root, cert, key] = await Promise.all(["ca.pem", "server.pem", "server-key.pem"].map(readCertificate));
    const ca = new X509Certificate(root);
    const leaf = new X509Certificate(cert);
    assert.ok(ca.ca && !leaf.ca && leaf.checkIssued(ca) && leaf.verify(ca.publicKey));
    assert.equal(leaf.checkHost("api.openai.com"), "api.openai.com");
    certificateAuthority = certificatePath("ca.pem");
    liveProvider = await startRelayProvider({ WebSocketServer, key, cert, credential: voiceToken, voice: voiceName });
  }
  const guarded = {
    CC_TALK_FIXTURE_PORTS: [peerPort, gatewayPort, ...(liveProvider
      ? [Number(new URL(liveProvider.proxyUrl).port), liveProvider.providerPort] : [])].join(","),
    CC_TALK_FIXTURE_SCRATCH: scratch,
    CC_TALK_FIXTURE_BROKER_ENTRY: broker,
    CC_TALK_FIXTURE_BROKER_NONCE: randomUUID().replaceAll("-", ""),
  };
  Object.assign(process.env, guarded);
  await import("./loopback.mjs");
  const providerRef = (model) => textProvider + "/" + model;
  const fixtureConfig = {
    gateway: { mode: "local", bind: "loopback", port: gatewayPort, auth: { mode: "token", token: gatewayToken }, controlUi: { enabled: false } },
    // The existing line consumer retains only allowlisted categories and booleans.
    logging: { consoleLevel: "info", level: "silent" },
    discovery: { mdns: { mode: "off" } },
    update: { checkOnStart: false },
    telemetry: { enabled: false },
    agents: {
      ownership: "explicit",
      defaults: { model: { primary: providerRef(defaultModel), fallbacks: [] }, skipBootstrap: true, utilityModel: "", systemAgent: { agentId } },
      entries: { [agentId]: { workspace }, [controlAgentId]: { workspace } },
    },
    tools: {
      profile: "minimal", alsoAllow: ["read"], deny: ["exec", "process", "write", "edit", "apply_patch", "browser"],
      exec: { security: "deny", ask: "always" }, fs: { workspaceOnly: true }, codeMode: false,
    },
    plugins: {
      enabled: true, allow: ["chainchat", "openai"], slots: { memory: "none" },
      load: { paths: ["${CHAINCHAT_PLUGIN_DIR}"] },
      entries: {
        chainchat: { enabled: true, hooks: {
        allowPromptModification: !enforcementUnavailable, allowConversationAccess: true,
      }, config: { pythonBin: "${CHAINCHAT_PYTHON}" } },
        openai: { enabled: true },
      },
    },
    skills: { load: { watch: false } },
    models: {
      mode: "replace", catalogRefresh: { enabled: false },
      providers: {
        [textProvider]: {
          api: "openai-completions", apiKey: modelToken, baseUrl: "http://127.0.0.1:" + peerPort + "/v1",
          request: { allowPrivateNetwork: true },
          models: [defaultModel, selectedModel].map((id) => ({ id, name: id, input: ["text"], contextWindow: 65536, maxTokens: 1024 })),
        },
      },
    },
    talk: {
      consultThinkingLevel: "off",
      realtime: {
        provider: "openai", model: voiceModel, mode: "realtime", transport: "gateway-relay", brain: "agent-consult",
        providers: { openai: usesGptLiveRelay
          ? { apiKey: voiceToken, voice: voiceName }
          : { apiKey: voiceToken, baseUrl: "ws://127.0.0.1:" + peerPort + "/realtime" } },
      },
    },
  };
  await fs.writeFile(configPath, JSON.stringify(fixtureConfig), { flag: "wx", mode: 0o600 });
  const isolatedEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:SystemRoot|WINDIR|COMSPEC|PATHEXT|PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|NO_COLOR|CI|NODE_DISABLE_COMPILE_CACHE)$/iu.test(key),
  ));
  const stateEnv = {
    OPENCLAW_HOME: scratch, OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: configPath,
    OPENCLAW_PROFILE: "chainchat-native", CHAINCHAT_RELEASE: manifest.version,
    CHAINCHAT_PLUGIN_DIR: pluginRoot, CHAINCHAT_PYTHON: pythonPath,
    CHAINCHAT_UI_DIR: path.join(release, "control-ui"),
    PATH: [path.dirname(process.execPath), path.dirname(pythonPath), isolatedEnv.PATH].join(path.delimiter),
    OPENCLAW_NO_RESPAWN: "1", OPENCLAW_SKIP_CRON: "1", OPENCLAW_SKIP_CHANNELS: "1", OPENCLAW_NO_AUTO_UPDATE: "1",
    OPENCLAW_GATEWAY_STARTUP_TRACE: "1",
  };
  const guardUrl = new URL("./loopback.mjs", import.meta.url).href;
  progress("gateway-start");
  gateway = spawn(process.execPath, [path.join(runtime, "openclaw.mjs"), "gateway", "run"], {
    cwd: scratch,
    env: {
      ...isolatedEnv, ...stateEnv, ...guarded,
      ...(liveProvider ? {
        HTTPS_PROXY: liveProvider.proxyUrl,
        NO_PROXY: "127.0.0.1",
        NODE_EXTRA_CA_CERTS: certificateAuthority,
      } : {}),
      NODE_OPTIONS: "--import=" + guardUrl,
    },
    windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  gateway.on("error", (error) => { fault ??= error; });
  gateway.once("close", () => { gatewayClosed = true; });
  // Only validated marker fields and fixed native error classes survive the callback.
  for (const stream of [gateway.stdout, gateway.stderr]) observeStartup(stream);
  await waitFor(
    () => fetch(gatewayOrigin + "/readyz", { redirect: "error", signal: AbortSignal.timeout(600) }).then((response) => {
      readinessObserved.nonReadyHttp ||= !response.ok;
      return response.ok;
    }, () => {
      readinessObserved.socketError = true;
      return false;
    }),
    "stock packaged Gateway readiness",
    125_000,
  );
  progress("gateway-authenticate");
  Object.assign(process.env, stateEnv);
  const { GatewayClient } = await import(pathToFileURL(path.join(runtime, "dist", "plugin-sdk", "gateway-runtime.js")).href);
  let ownerHello;
  const owner = await connect(GatewayClient, endpoint, ["operator.read", "operator.write", "operator.admin", "operator.talk"],
    events, (hello) => { ownerHello = hello; });
  const outsider = await connect(GatewayClient, endpoint, ["operator.talk"], unrelatedEvents);

  progress("chainchat-native-readiness");
  const readinessFailureClass = (error) => {
    const allowed = ["INVALID_REQUEST", "UNAVAILABLE", "FORBIDDEN", "CLIENT_TIMEOUT"];
    return allowed.includes(error?.code) ? error.code : "other";
  };
  function factForPluginConfig(config) {
    const plugins = config?.plugins;
    const configuredPath = plugins?.load?.paths;
    const entry = plugins?.entries?.chainchat;
    const python = entry?.config?.pythonBin;
    const pathKind = (value, expected, reference) => value === expected ? "owned"
      : value === reference ? "reference" : value === undefined ? "absent" : "other";
    return {
      pluginsEnabled: plugins?.enabled === true,
      chainChatAllowed: plugins?.allow?.includes("chainchat") === true,
      chainChatEnabled: entry?.enabled === true,
      promptHookAllowed: entry?.hooks?.allowPromptModification === true,
      conversationHookAllowed: entry?.hooks?.allowConversationAccess === true,
      configuredPath: Array.isArray(configuredPath) && configuredPath.length === 1
        ? pathKind(configuredPath[0], pluginRoot, "$" + "{CHAINCHAT_PLUGIN_DIR}") : "absent-or-nonunique",
      python: pathKind(python, pythonPath, "$" + "{CHAINCHAT_PYTHON}"),
    };
  }
  async function describeRegistration() {
    // Keep this to the exact, read-only local config route. Both catalog inspection
    // and listing can schedule outbound catalog fetches in this release.
    try {
      const snapshot = await owner("config.get", {}, 8_000);
      return {
        read: true,
        valid: snapshot?.valid === true,
        ownedConfig: snapshot?.path === configPath,
        resolved: factForPluginConfig(snapshot?.resolved),
        runtime: factForPluginConfig(snapshot?.runtimeConfig ?? snapshot?.config),
      };
    } catch (error) {
      return { read: false, error: readinessFailureClass(error) };
    }
  }
  try {
    const status = await owner("chainchat.status", {});
    assert.ok(status.skill === "proof-of-interaction" && status.activation === "native");
    assert.equal(status.release, manifest.version);
    poiFacts.status = true;
  } catch (error) {
    const config = await describeRegistration();
    console.log(JSON.stringify({
      talkPoiStatusRefused: readinessFailureClass(error),
      methodUnregistered: error?.message === "unknown method: chainchat.status",
      brokerConnected: boundaryRecords.some((entry) => entry.category === "owned-broker-connected"),
      ownerHello,
      startupPluginTrace,
      chainChatLoadErrors,
      config,
      nativeCategories: [...gatewayCategories],
    }));
    throw new Error("The installed fixture did not confirm ChainChat plugin registration");
  }
  try {
    const ready = await owner("chainchat.readiness", {});
    assert.ok(ready.ready === true && ready.skill === "proof-of-interaction");
    assert.equal(ready.pid, gateway.pid);
    assert.equal(ready.revision, skillRevision);
    assert.equal(ready.release, manifest.version);
    poiFacts.readiness = true;
  } catch (error) {
    console.log(JSON.stringify({ talkPoiReadinessRefused: readinessFailureClass(error), nativeCategories: [...gatewayCategories] }));
    throw new Error("The installed fixture did not verify the ChainChat Python and skill runtime");
  }
  await assert.rejects(owner("chainchat.readiness", { fixtureInvalid: true }), (error) =>
    error?.code === "INVALID_REQUEST");
  poiFacts.malformedReadinessDenied = true;
  await assert.rejects(outsider("chainchat.readiness", {}), (error) =>
    error?.details?.code === "MISSING_SCOPE" ||
      (error?.code === "FORBIDDEN" && /scope|permission/iu.test(error.message)));
  poiFacts.talkOnlyScopeDenied = true;
  assert.equal(captured.received, 0);
  assert.equal(captured.relayConnections, 0);
  console.log(JSON.stringify({
    talkPoiPreflight: { ...poiFacts },
    brokerConnected: boundaryRecords.some((entry) => entry.category === "owned-broker-connected"),
  }));
  const registration = await describeRegistration();
  assert.ok(registration.read && registration.valid && registration.ownedConfig);
  const runtimePlugin = registration.runtime;
  assert.ok(runtimePlugin.pluginsEnabled && runtimePlugin.chainChatAllowed && runtimePlugin.chainChatEnabled &&
    runtimePlugin.conversationHookAllowed && runtimePlugin.configuredPath === "owned" && runtimePlugin.python === "owned");
  assert.equal(runtimePlugin.promptHookAllowed, !enforcementUnavailable);
  console.log(JSON.stringify({ talkPoiAuthoredConfig: registration, startupPluginTrace }));

  async function createExplicitlyNamedSession(id, displayName) {
    // Use the ordinary durable Dashboard session and a supported title. The stock
    // background title worker skips explicitly named sessions before model selection.
    const session = await owner("sessions.create", { agentId: id, displayName, model: providerRef(selectedModel) });
    assert.ok(session.key.startsWith("agent:" + id + ":dashboard:") && session.sessionId && session.runStarted !== true);
    return session;
  }

  async function verifyDiscoveredSkill(id, session) {
    const result = await owner("skills.status", { agentId: id, sessionKey: session.key });
    const rows = result.skills.filter(({ name }) => name === skillName);
    const row = rows.length === 1 ? rows[0] : undefined;
    const status = {
      exactAgent: result.agentId === id,
      definitions: rows.length,
      eligible: row?.eligible === true,
      modelVisible: row?.modelVisible === true,
      enabled: row?.disabled === false,
      verifiedInstructionPath: await isListedCanonicalSkill(row?.filePath),
    };
    console.log(JSON.stringify({ nativePoiSkillDiscovery: id === controlAgentId ? "chat" : "talk", ...status }));
    assert.ok(status.exactAgent && status.eligible && status.modelVisible && status.enabled &&
      status.verifiedInstructionPath, "OpenClaw must discover the verified installed skill for this session");
    discoverableSkillAgents.add(id);
  }

  if (usesGptLiveRelay) {
    assert.ok(liveProvider);
    progress("gpt-live-relay-catalog");
    const session = await createExplicitlyNamedSession(agentId, "Isolated GPT-Live relay");
    const roster = await owner("sessions.list", { agentId, rowMode: "dashboard", source: "dashboard", limit: 10 });
    const scopedRow = roster.sessions.find(({ key }) => key === session.key);
    assert.ok(scopedRow && scopedRow.sessionId === session.sessionId);
    // Dashboard rows may omit model identity under operator presentation policy. The
    // creation receipt carries the committed entry, including the explicit selection.
    assert.equal(session.entry?.sessionId, session.sessionId);
    assert.equal(session.entry?.providerOverride, textProvider);
    assert.equal(session.entry?.modelOverride, selectedModel);
    assert.equal(session.entry?.modelOverrideSource, "user");
    assert.notEqual(session.entry?.modelOverride, defaultModel);
    assert.equal(captured.modelPosts, 0);
    console.log(JSON.stringify({ exactStoredTalkModel: true }));
    const inventory = await waitFor(async () => {
      try {
        return await owner("talk.catalog", { sessionKey: session.key, provider: "openai", model: voiceModel });
      } catch (error) {
        if (error?.code !== "UNAVAILABLE" || error.message !== "Talk catalog is warming; retry shortly") throw error;
        await delay(500);
        return false;
      }
    }, "the installed GPT-Live voice catalog", 25_000);
    const configuredVoice = inventory.realtime.providers.find((provider) => provider.id === "openai");
    assert.ok(configuredVoice?.configured && configuredVoice.models?.includes(voiceModel) &&
      configuredVoice.transports?.includes("gateway-relay"));
    await verifyDiscoveredSkill(agentId, session);

    progress("gpt-live-native-relay");
    const relay = await owner("talk.session.create", {
      sessionKey: session.key, provider: "openai", model: voiceModel,
      mode: "realtime", transport: "gateway-relay", brain: "agent-consult",
    });
    relayId = relay.sessionId;
    assert.ok(relayId && relayId === relay.voiceSessionId && relay.transport === "gateway-relay");
    await waitFor(() => ownedEvent(({ talkEvent }) => talkEvent?.type === "session.ready"), "GPT-Live relay ready");
    assert.equal(liveProvider.observations.sessionStarts, 1);
    assert.equal(liveProvider.observations.authenticatedUpgrades, 1);

    progress("gpt-live-relay-audio");
    const pcm = Buffer.alloc(960);
    for (let sample = 0; sample < 480; sample++) pcm.writeInt16LE(((sample * 71) % 4001) - 2000, sample * 2);
    await owner("talk.session.appendAudio", { sessionId: relayId, audioBase64: pcm.toString("base64"), timestamp: Date.now() });
    await waitFor(() => Buffer.concat(liveProvider.observations.audio).includes(pcm), "microphone PCM in worker-owned provider frames");
    liveProvider.submit([{ type: "session.output_audio.delta", delta: pcm.toString("base64") }]);
    const heard = () => Buffer.concat(events.filter(({ event, payload }) =>
      event === "talk.event" && payload?.relaySessionId === relayId && payload?.type === "audio")
      .map(({ payload }) => Buffer.from(payload.audioBase64, "base64"))).includes(pcm);
    await waitFor(heard, "provider PCM in the Gateway relay");

    progress("gpt-live-provider-delegation");
    const delegationId = "fixture-live-consult";
    liveProvider.submit([
      { type: "session.input_transcript.delta", delta: positiveQuestion, start_ms: 0, end_ms: 1000 },
      { type: "session.delegation.created", offset_ms: 1000,
        delegation: { id: delegationId, type: "delegation", target: "client" } },
    ]);
    const pending = await waitFor(() => modelRequests.get("read-start"), "the native GPT-Live consult with PoI and scoped tools");
    await assert.rejects(outsider("talk.session.steer", {
      sessionId: relayId, sessionKey: session.key, mode: "steer", text: deniedWord,
    }), /session|connection|scope|permission|forbidden/iu);
    const steering = owner("talk.session.steer", {
      sessionId: relayId, sessionKey: session.key, mode: "steer", text: "Use the short label " + steerWord + ".",
    });
    void steering.catch(() => {});
    await Promise.race([steering, delay(1650)]);
    pending.released = true;
    sse(pending.response, {
      tool_calls: [{ index: 0, id: "fixtureReadOnce", type: "function",
        function: { name: pending.read, arguments: JSON.stringify({ path: note }) } }],
    }, "tool_calls");
    const answer = await waitFor(() => modelRequests.get("read-complete"), "the admitted native read and steered continuation");
    assert.equal(answer.content.split(steerWord).length - 1, 1);
    assert.ok(!answer.content.includes(deniedWord));
    const controlled = await steering;
    assert.ok(controlled.ok && controlled.queued && controlled.mode === "steer" && controlled.sessionKey === session.key);
    sse(answer.response, { content: assistantReply }, "stop");
    await waitFor(() => liveProvider.observations.commentary.some(({ delegationId: id, text }) =>
      id === delegationId && text.includes(assistantReply)), "the correlated final returned directly to GPT-Live");
    assert.equal(liveProvider.observations.commentary.filter(({ delegationId: id, text }) =>
      id === delegationId && text.includes(assistantReply)).length, 1);

    progress("gpt-live-relay-retirement");
    assert.deepEqual(await owner("talk.session.close", { sessionId: relayId }), { ok: true });
    await waitFor(() => ownedEvent(({ talkEvent }) => talkEvent?.type === "session.closed"), "the native relay close event");
    await waitFor(() => liveProvider.observations.providerClosed, "the authenticated worker socket to close");
    assert.equal(liveProvider.observations.closeRequests, 1);
    assert.equal(liveProvider.observations.proxyConnects, 1);
    assert.equal(liveProvider.observations.unexpected, 0);
    assert.equal(captured.modelPosts, 2);
    assert.equal(captured.blockedMethod, 0);
    assert.deepEqual(await fs.readFile(note), sourceBytes);
    assert.ok(boundaryRecords.some(({ category }) => category === "owned-gpt-live-socket-proxy"));
    assert.ok(!boundaryRecords.some(({ category }) => category.startsWith("denied-")));
    assert.equal(unrelatedEvents.filter(({ event }) => event === "talk.event").length, 0);
    console.log(JSON.stringify({ exactInstalledGptLiveGatewayRelay: true, releaseSource: manifest.source,
      persistedUserModel: true, modelSelected: true, automaticPoI: true, stockMediaWorker: true, bidirectionalPcm: true,
      fileReadTool: true, ownerSteered: true, directProviderDelegation: true, ownerOnlyEvents: true,
      correlatedProviderResult: true, providerClosed: true, modelPosts: captured.modelPosts }));
  } else if (enforcementUnavailable) {
    progress("poi-unavailable-ordinary-chat");
    const control = await createExplicitlyNamedSession(controlAgentId, "Isolated PoI Chat control");
    const blockedChat = await owner("chat.send", {
      sessionKey: control.key, sessionId: control.sessionId, message: controlQuestion,
      idempotencyKey: randomUUID(), deliver: false,
    });
    assert.ok(blockedChat.runId);
    const waitForPoIBlock = (runId, sessionKey) => waitFor(() => {
      const terminal = events.find(({ event, payload }) => event === "chat" &&
        payload?.sessionKey === sessionKey && payload.runId === runId &&
        ["error", "final", "aborted"].includes(payload.state))?.payload;
      if (!terminal) return false;
      const detail = terminal.state === "error" ? terminal.errorMessage : messageText(terminal.message?.content);
      assert.ok(typeof detail === "string" && detail.includes(unavailableMessage), "The correlated turn did not report the desktop PoI fault");
      assert.equal(captured.modelPosts, 0);
      return true;
    }, "correlated native PoI refusal", 30_000);
    await waitForPoIBlock(blockedChat.runId, control.key);
    assert.equal(captured.relayConnections, 0);

    progress("poi-unavailable-create-talk-session");
    const session = await createExplicitlyNamedSession(agentId, "Isolated PoI Talk delegation");
    progress("poi-unavailable-create-relay");
    const relay = await owner("talk.session.create", {
      sessionKey: session.key, provider: "openai", model: voiceModel,
      mode: "realtime", transport: "gateway-relay", brain: "agent-consult",
    });
    relayId = relay.sessionId;
    assert.ok(relayId && relayId === relay.voiceSessionId && relay.transport === "gateway-relay");
    progress("poi-unavailable-relay-ready");
    await waitFor(() => ownedEvent(({ talkEvent }) => talkEvent?.type === "session.ready"), "unavailable-skill synthetic relay ready");
    const blockedTalk = await beginConsult(owner, session, "poi-unavailable", positiveQuestion);
    progress("poi-unavailable-consult-terminal");
    await waitForPoIBlock(blockedTalk.runId, session.key);
    progress("poi-unavailable-close-relay");
    assert.deepEqual(await owner("talk.session.close", { sessionId: relayId }), { ok: true });
    await waitFor(() => ownedEvent(({ talkEvent }) => talkEvent?.type === "session.closed"), "terminal relay event");
    await waitFor(() => socket.readyState === socket.CLOSED, "unavailable-skill voice socket closed");
    assert.equal(captured.relayConnections, 1);
    assert.equal(captured.modelPosts, 0);
    assert.equal(captured.blockedMethod, 0);
    assert.equal(unrelatedEvents.filter(({ event }) => event === "talk.event").length, 0);
    assert.equal(await fs.lstat(path.join(state, "chainchat", "agents")).then(() => true, (error) => {
      if (error.code === "ENOENT") return false;
      throw error;
    }), false, "Early admission must leave no agent Timechain");
    assert.ok(!boundaryRecords.some(({ category }) => category.startsWith("denied-")));
    console.log(JSON.stringify({ exactInstalledPoiUnavailableRefused: true,
      installed: manifest.version, releaseSource: manifest.source, ordinaryChatStopped: true,
      delegatedTalkStopped: true, modelPosts: captured.modelPosts, healthyPluginReadiness: true,
      malformedReadinessDenied: true, talkOnlyScopeDenied: true, configuredPromptAuthority: false }));
  } else {

  progress("ordinary-poi-text-control");
  // Match the installed Chat smoke's normal durable session inside this disposable run root.
  const control = await createExplicitlyNamedSession(controlAgentId, "Isolated PoI Chat control");
  await verifyDiscoveredSkill(controlAgentId, control);
  const controlRun = await owner("chat.send", {
    sessionKey: control.key, sessionId: control.sessionId, message: controlQuestion,
    idempotencyKey: randomUUID(), deliver: false,
  });
  assert.ok(controlRun.runId);
  await waitFor(() => events.some(({ event, payload }) => event === "chat" &&
    payload?.runId === controlRun.runId && payload?.state === "final" &&
    messageText(payload.message?.content).includes(controlReply)), "ordinary PoI text-control final");
  assert.equal(poiFacts.controlWire, true);
  poiFacts.ordinaryTextFinal = true;
  assert.equal(captured.received, 0, "The text canary is counted separately from delegated calls");
  assert.equal(captured.relayConnections, 0, "No voice socket before the ordinary text control");
  console.log(JSON.stringify({ talkPoiOrdinaryControl: { ...poiFacts } }));

  const session = await createExplicitlyNamedSession(agentId, "Isolated PoI Talk delegation");
  await verifyDiscoveredSkill(agentId, session);

  progress("gateway-relay-ready");
  const relay = await owner("talk.session.create", {
    sessionKey: session.key, provider: "openai", model: voiceModel, mode: "realtime", transport: "gateway-relay", brain: "agent-consult",
  });
  relayId = relay.sessionId;
  assert.ok(relayId && relayId === relay.voiceSessionId && relay.transport === "gateway-relay");
  await waitFor(() => ownedEvent(({ talkEvent }) => talkEvent?.type === "session.ready"), "relay ready");

  progress("delegated-selected-model-and-tool-grant");
  const active = await beginConsult(owner, session, "positive", positiveQuestion);
  const pending = await waitFor(() => modelRequests.get("read-start"), "delegated model, skill and permission validation");
  const requestControl = (connection, mode, text) => connection("talk.session.steer", { sessionId: relayId, sessionKey: session.key, mode, text });
  const status = await requestControl(owner, "status", "status");
  assert.equal(status.ok, true);
  assert.equal(status.mode, "status");
  assert.equal(status.active, true);
  assert.equal(status.sessionKey, session.key);
  const refuses = /session|connection|scope|permission|forbidden/iu;
  await assert.rejects(requestControl(outsider, "steer", deniedWord), refuses);
  await assert.rejects(requestControl(outsider, "cancel", "cancel"), refuses);
  assert.ok(!pending.closedEarly && !pending.released);
  assert.equal((await requestControl(owner, "status", "status")).sessionId, status.sessionId);

  progress("owned-active-steering");
  const steeringResult = requestControl(owner, "steer", "Use the short label " + steerWord + ".");
  void steeringResult.catch(() => {});
  // The gateway may be waiting for delivery while the model's current turn is still open.
  await Promise.race([steeringResult, delay(1650)]);
  pending.released = true;
  captured.startedRead++;
  sse(pending.response, {
    tool_calls: [{ index: 0, id: "fixtureReadOnce", type: "function", function: { name: pending.read, arguments: JSON.stringify({ path: note }) } }],
  }, "tool_calls");
  const answerExchange = await waitFor(() => modelRequests.get("read-complete"), "the native read and live steering delivery");
  assert.equal(answerExchange.content.split(steerWord).length - 1, 1, "The steered text must reach the active delegated model exactly once");
  const steering = await steeringResult;
  assert.equal(steering.ok, true);
  assert.equal(steering.queued, true);
  assert.equal(steering.mode, "steer");
  assert.equal(steering.sessionKey, status.sessionKey);
  assert.equal(steering.sessionId, status.sessionId);
  sse(answerExchange.response, { content: assistantReply }, "stop");
  const final = await waitFor(() => events.find(({ event, payload }) =>
    event === "chat" && payload?.runId === active.runId && payload?.state === "final" && messageText(payload.message?.content).includes(assistantReply)),
  "same accepted Chat run returning the scoped read result");
  assert.ok(final);
  await owner("talk.session.submitToolResult", { sessionId: relayId, callId: active.relayCallId, result: { result: assistantReply } });
  await waitFor(() => voiceOutputs.find(({ id, output }) => id === "positive" && output.includes(assistantReply)), "correlated result at the realtime peer");
  captured.completed++;

  progress("owned-cancellation-and-late-control");
  const cancelled = await beginConsult(owner, session, "cancellation", cancelQuestion);
  assert.notEqual(cancelled.runId, active.runId);
  const held = await waitFor(() => modelRequests.get("cancel"), "the held synthetic second consult");
  const cancelledStatus = await requestControl(owner, "status", "status");
  assert.equal(cancelledStatus.active, true);
  assert.equal(cancelledStatus.sessionId, status.sessionId);
  const abort = await requestControl(owner, "cancel", "cancel " + cancelWord);
  assert.equal(abort.ok, true);
  assert.equal(abort.mode, "cancel");
  assert.equal(abort.aborted, true);
  assert.equal(abort.sessionId, status.sessionId);
  await waitFor(() => held.closedEarly, "native cancellation closing the in-flight model response");
  const chatAbort = await waitFor(() => events.find(({ event, payload }) =>
    event === "chat" && payload?.runId === cancelled.runId && payload?.state === "aborted"),
  "the exact correlated native Chat abort");
  assert.ok(chatAbort);
  await waitFor(async () => !(await requestControl(owner, "status", "status")).active, "the owned run to retire");
  const late = await requestControl(owner, "steer", "Change the retired fixture's label.");
  assert.equal(late.ok, false);
  assert.equal(late.reason, "no_active_run");
  assert.equal(late.queued, false);
  assert.deepEqual(await owner("talk.session.close", { sessionId: relayId }), { ok: true });
  await waitFor(() => ownedEvent(({ talkEvent }) => talkEvent?.type === "session.closed"), "terminal relay event");
  await waitFor(() => socket.readyState === socket.CLOSED, "the realtime socket to close");
  assert.equal(unrelatedEvents.filter(({ event }) => event === "talk.event").length, 0);
  assert.equal(captured.blockedMethod, 0);
  assert.ok(!boundaryRecords.some(({ category }) => category.startsWith("denied-")),
    "The isolated runtime attempted a disallowed network boundary");
  assert.equal(captured.received, 3);
  assert.equal(captured.startedRead, 1);
  assert.deepEqual(await fs.readdir(workspace), ["note.txt"]);
  assert.deepEqual(await fs.readFile(note), sourceBytes);
  assert.equal(captured.modelPosts, 4, "Exactly one ordinary and three delegated model requests are expected");
  progress("verify-canonical-scratch-timechains");
  const chainsRoot = path.join(state, "chainchat", "agents");
  const skillRoot = path.join(pluginRoot, "skill", "proof-of-interaction");
  const verifier = path.join(skillRoot, "timechain.py");
  for (const id of [controlAgentId, agentId]) {
    const chain = path.join(chainsRoot, "agent-" + id);
    const rings = path.join(chain, "chain", "rings.jsonl");
    assert.equal(await fs.realpath(chain), chain);
    assert.equal(await fs.realpath(rings), rings);
    const ringFile = await fs.lstat(rings);
    assert.ok(ringFile.isFile() && ringFile.nlink === 1 && ringFile.size > 0 && ringFile.size < 65536);
    const before = await fs.readFile(rings);
    const genesis = JSON.parse(before.toString("utf8").split("\n")[0]);
    assert.equal(genesis.ring_type, "genesis");
    assert.equal(genesis.index, 0);
    assert.equal(genesis.payload.name, id);
    const proof = await promisify(execFile)(pythonPath, ["-B", "-E", verifier, "verify", "--root", chain], {
      cwd: skillRoot, env: { ...isolatedEnv, PATH: stateEnv.PATH },
      windowsHide: true, timeout: 12_000, maxBuffer: 65536, encoding: "utf8",
    });
    assert.equal(proof.stderr, "");
    assert.ok(proof.stdout.trimEnd().endsWith("VERIFY: PASS"));
    assert.deepEqual(await fs.readFile(rings), before, "Read-only verification must preserve each native chain");
  }
  console.log(JSON.stringify({
    exactInstalledTalkRelayDelegation: true, canonicalScratchTimechainsVerified: 2,
    modelPosts: captured.modelPosts,
    installed: manifest.version, openclaw: build.version, releaseSource: manifest.source,
    sessionSelectedModel: true, automaticPoI: true, ordinaryTextControlInference: 1, poiFacts, permissionProjection: true, fixedWorkspaceReads: 1,
    ownerSteeringDeliveredOnce: true, crossConnectionControlDenied: true,
    matchingRunAborted: true, providerStreamClosed: true, retiredRunSteeringRefused: true,
    nativeProviderToolResult: true, completedConsults: captured.completed, syntheticTextRequests: captured.received,
  }));
  }
} catch (error) {
  if (stage === "gateway-start" || stage === "gateway-authenticate") {
    if (gateway && !gatewayClosed && (gateway.exitCode !== null || gateway.signalCode !== null)) {
      await Promise.race([once(gateway, "close"), delay(500)]).catch(() => {});
    }
    const exit = !gateway ? "never-spawned" : gateway.signalCode ? "signaled"
      : gateway.exitCode === null ? "live" : gateway.exitCode === 0 ? "normal" : "nonzero";
    console.error(JSON.stringify({
      talkStartupStopped: true, stage, exit, readinessObserved,
      failureKind: error?.code === "ERR_ASSERTION" ? "assertion" : error?.name === "AbortError" ? "abort" : "runtime",
      nativeCategories: [...gatewayCategories], boundaryCategories: boundaryRecords,
    }));
  } else {
    const knownCode = ["INVALID_REQUEST", "UNAVAILABLE", "FORBIDDEN", "CLIENT_TIMEOUT", "NOT_FOUND", "TIMEOUT"];
    console.error(JSON.stringify({ installedPoiAcceptanceFailed: true, mode, stage, modelPosts: captured.modelPosts,
      relayConnections: captured.relayConnections,
      failureKind: error?.code === "ERR_ASSERTION" ? "assertion"
        : error?.message?.startsWith("Timed out waiting for ") ? "fixture-timeout"
          : error?.name === "AbortError" ? "abort" : "runtime",
      failureCode: knownCode.includes(error?.code) ? error.code : undefined,
      boundaryDenials: boundaryRecords.filter(({ category }) => category.startsWith("denied-")),
    }));
    if (!enforcementUnavailable) console.error("Bounded Talk fixture failed at " + stage + "\n" + redact(error.stack ?? error));
  }
  process.exitCode = 1;
} finally {
  for (const { response } of modelRequests.values()) {
    if (!response.writableFinished) response.destroy();
  }
  await Promise.allSettled(clients.map((connection) => connection.stopAndWait({ timeoutMs: 1500 })));
  if (gateway && gateway.exitCode === null && gateway.signalCode === null) {
    const ended = once(gateway, "exit");
    gateway.kill();
    await Promise.race([ended, delay(4500, undefined, { ref: false })]);
    if (gateway.exitCode === null && gateway.signalCode === null) process.exitCode = 1;
  }
  for (const client of realtime.clients) client.terminate();
  liveProvider?.close();
  await new Promise((resolve) => realtime.close(resolve));
  if (peer.listening) await new Promise((resolve) => {
    peer.close(resolve);
    peer.closeAllConnections();
  });
}
