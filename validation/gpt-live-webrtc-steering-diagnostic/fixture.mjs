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
import { createLiveProvider, launchMediaPeers } from "./provider-peer.mjs";
import { createSteeringCapture } from "./steering-capture.mjs";

const [releaseArg, scratchArg, mode, playwrightArg, chromiumArg, chromiumSha] = process.argv.slice(2);
assert.ok(releaseArg && scratchArg && playwrightArg && chromiumArg && process.argv.length === 8);
assert.equal(mode, "active");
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
const [playwright, chromium] = await Promise.all([fs.realpath(playwrightArg), fs.realpath(chromiumArg)]);
assert.equal(playwright, playwrightArg);
assert.equal(chromium, chromiumArg);
assert.match(chromiumSha, /^[a-f0-9]{64}$/u);
assert.equal(await hashFile(chromium), chromiumSha);
assert.ok(/[/\\]node_modules[/\\]playwright(?:-core)?[/\\]index\.mjs$/u.test(playwright));
const tlsRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "tls");
assert.equal(await fs.realpath(tlsRoot), tlsRoot);
const tlsCaPath = path.join(tlsRoot, "ca.pem");
const tlsFiles = [tlsCaPath, path.join(tlsRoot, "server.pem"), path.join(tlsRoot, "server-key.pem")];
for (const file of tlsFiles) {
  assert.equal(await fs.realpath(file), file);
  const stat = await fs.lstat(file);
  assert.ok(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size < 16_384);
}
const [caPem, cert, key] = await Promise.all(tlsFiles.map((file) => fs.readFile(file)));
const ca = new X509Certificate(caPem);
const leaf = new X509Certificate(cert);
assert.ok(ca.ca && !leaf.ca && ca.checkIssued(ca) && ca.verify(ca.publicKey));
assert.equal(leaf.checkHost("api.openai.com", { subject: "never", wildcards: false }), "api.openai.com");
assert.ok(leaf.checkIssued(ca) && leaf.verify(ca.publicKey));
const source = "be7bac238d50c4cdc5c9fae27f09335f4bc642ce";
const sourceTree = "0e4545ff3db1902d29369de5612efe7e8f2476f5";
const skillTree = "b74f5d5318e96e0b31efc678ef14753a0787d71b";
const skillRevision = "7fb41d7087aacc23e390441458e680d63c27d15a";
const artifact = JSON.parse(await fs.readFile(new URL("./candidate-runtime.json", import.meta.url), "utf8"));
assert.equal(artifact.source, source);
assert.equal(artifact.tree, sourceTree);
assert.equal(artifact.skillTree, skillTree);
assert.ok(Number.isSafeInteger(artifact.workflowRun) && artifact.workflowRun > 0);
assert.ok(Number.isSafeInteger(artifact.artifactId) && artifact.artifactId > 0);
const requiredFiles = [
  "release-manifest.json", "openclaw-fork.tgz", "node/node.exe", "python/python.exe",
  "node_modules/openclaw/openclaw.mjs", "node_modules/openclaw/package.json",
  "node_modules/openclaw/dist/build-info.json", "chainchat/index.js",
  "node_modules/openclaw/dist/attempt-D2RXngSF.mjs",
  "node_modules/openclaw/dist/chainchat-desktop-policy-DMF6A85o.mjs",
  "node_modules/openclaw/dist/dashboard-session-title-CSSdFU-P.mjs",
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
const diagnostic = path.join(release, "node_modules", "openclaw", "dist",
  "native-talk-steering-diagnostics-4zf-Yazp.mjs");
assert.equal(await fs.realpath(diagnostic), diagnostic);
assert.equal(await hashFile(diagnostic), "588b2f5b3ec27d4219c05506b3bd86f178fccfe56a3ebba5f4868916e1024b82",
  "The installed steering observation producer must match the attested fork");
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
const voiceToken = randomUUID();
const modelToken = randomUUID();
const agentId = "talk-delegation-fixture";
const controlAgentId = "talk-poi-text-control";
const controlQuestion = "Reply briefly for the isolated Talk PoI text control. Do not use tools.";
const controlReply = "The isolated PoI text control completed.";
const poiFacts = { status: false, readiness: false, malformedReadinessDenied: false,
  talkOnlyScopeDenied: false, controlWire: false, ordinaryTextFinal: false };
const textProvider = "talkfixture";
const defaultModel = "text-fixture-default";
const selectedModel = "text-fixture-selected";
const voiceModel = "gpt-live-1";
const readWord = "voice-readback-coral-citrine";
const steerWord = "voice-steer-request-cobalt-orchard";
const deniedWord = "voice-denied-request-untouched-azalea";
const positiveQuestion = "Read the disposable note.txt and return its exact harmless test word.";
const latestQuestion = "Read the same disposable note and put the answer under the heading violet-aurora.";
const assistantReply = "I read the local test note. Its test word is " + readWord + ".";
const ownerReadCall = "fixtureReadOnce";
const latestReadCall = "fixtureReadAgain";
const settlingReadCall = "fixtureReadWhileSteeringSettles";
const state = path.join(scratch, "state");
const workspace = path.join(scratch, "workspace");
const note = path.join(workspace, "note.txt");
const configPath = path.join(state, "openclaw.json");
const captured = { modelPosts: 0, received: 0, completed: 0, blockedMethod: 0, proxyDenials: 0, startedRead: 0 };
const events = [];
const unrelatedEvents = [];
let observedVoiceSessionId;
let newerUtteranceAt;
let firstNativeSteerErrorAt;
let signalLatestTranscript;
const elapsedAfterLatest = (observedAt) => newerUtteranceAt === undefined || observedAt === undefined
  ? null : Math.min(60_000, Math.round(observedAt - newerUtteranceAt));
const nativeSteerLogReasons = new Set();
const nativeSteerReasons = new Map([
  ["OpenClaw could not confirm that input. It was not sent again; check the conversation before retrying.", "delivery-unconfirmed"],
  ["No active Talk consult is available to steer", "owner-missing"],
  ["The active Talk consult is no longer current", "owner-retired"],
  ["The active Talk consult admission is no longer current", "admission-retired"],
  ["The active Talk consult backend is no longer current", "backend-retired"],
  ["The active Talk consult caller authority no longer matches", "authority-projection"],
  ["The original Talk caller authority no longer matches", "authority-stale"],
  ["The original Talk run is no longer current", "run-stale"],
  ["Talk chat caller authority is unavailable", "caller-unavailable"],
  ["This agent runtime cannot safely accept scoped voice steering. Check status, cancel the run, or start a new explicit request.", "runtime-authority-mismatch"],
  ["This agent runtime cannot safely accept scoped voice steering. Check status, cancel the run, or start a new explicit request. Update the runtime when guarded injection is supported.", "runtime-unsupported"],
  ["OpenClaw is compacting the active run and cannot accept voice steering yet.", "compacting"],
  ["OpenClaw has an active run, but it is not currently accepting steering.", "runtime-not-accepting"],
  ["OpenClaw could not steer the active run.", "undifferentiated-refusal"],
  ["Got it. I steered the active run.", "accepted-while-owner-retired"],
  ["GPT-Live session ended with a provider or connection failure", "provider-ended"],
  ["Realtime delegation steering failed", "unknown-steering-failure"],
]);

function describeOwnerSteerEvents() {
  if (!observedVoiceSessionId) return [];
  return events.flatMap(({ event, payload }) => {
    if (event !== "talk.event" || payload?.voiceSessionId !== observedVoiceSessionId) return [];
    const talk = payload.talkEvent;
    if (talk?.type === "session.error") return [{ type: "session.error",
      reason: nativeSteerReasons.get(talk.payload?.message) ?? "unclassified", final: talk.final === true }];
    return ["session.ready", "session.closed"].includes(talk?.type) ? [{ type: talk.type,
      final: talk.final === true }] : [];
  }).slice(-8);
}
const clients = [];
const modelRequests = new Map();
const steeringBoundary = {
  ownerAck: "pending", firstReadObserved: false, ordinaryOwnerCanary: false,
  sameSessionBeforeLatest: false, latestSpeechSent: false, secondReadObserved: false, latestCanary: false,
  transcriptFinalMs: null, secondReadReleaseMs: null, additionalRead: false, sameSessionBeforeFinal: false,
};
const discoverableSkillAgents = new Set();
let gateway, fault, liveProvider, mediaPeers, stage = "initialize";
let gatewayClosed = false;
let scenarioPassed = false;
const steeringCapture = createSteeringCapture();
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
    "owned-broker-carrier-connected", "denied-broker-worker-association",
    "denied-broker-listener", "denied-unowned-listener", "denied-broker-client", "denied-broker-registration",
    "denied-broker-unregistered", "denied-other-pipe", "denied-tcp",
    "denied-unknown-socket", "denied-dns", "denied-datagram", "denied-live-provider-tls-shape"],
  role: ["gateway-main", "node-main", "node-worker"],
  shape: ["none", "normalized", "options", "positional"],
  hostClass: ["fixture-ipv4", "other-loopback", "other", "none"],
  portClass: ["fixture-port", "other-port", "none"],
};
const knownCallers = ["stock-resource-client", "stock-worker-lifecycle", "stock-broker-worker",
  "openclaw", "node-net", "node-dns", "undici"];
const poiRegistryReads = [];
const poiLoadedModules = new Set();

function collectStartupLine(line, gatewayStderr) {
  if (line.length > 2048) return;
  if (steeringCapture.receive(line, gatewayStderr)) return;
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
    if (poiRegistryReads.length >= 5) return;
    let input;
    try { input = JSON.parse(line.slice(poiPrefix.length)); } catch { return; }
    const scopes = ["processRoot", "initialized", "request", "generation"];
    const statuses = ["absent", "no-chainchat", "loaded", "error", "disabled", "other"];
    if (!allowedBoundary.role.includes(input?.role) || !Array.isArray(input.effective) ||
        input.effective.length !== 3 || !input.effective.every((value) => typeof value === "boolean") ||
        !scopes.every((scope) => statuses.includes(input.reports?.[scope]?.status))) return;
    const callers = [
      "attempt-D2RXngSF", "runtime-plugins-DXMx1jYM", "runtime-plugins-rR1iCc5Y",
      "prepared-model-runtime.facts-CTzv3g_X", "prepared-model-runtime.facts-CrkcwUlR", "agent-session-loop",
      "agent-harness", "openai-completions", "undici",
    ];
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
  const providerErrorPrefix = "talk Gateway control provider error: ";
  const providerErrorAt = line.indexOf(providerErrorPrefix);
  if (providerErrorAt >= 0 && nativeSteerLogReasons.size < 12) {
    const suffix = line.slice(providerErrorAt + providerErrorPrefix.length).trim();
    nativeSteerLogReasons.add(nativeSteerReasons.get(suffix) ?? "unclassified");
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

function observeStartup(stream, gatewayStderr) {
  let pending = "";
  let truncated = false;
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    const lines = (pending + chunk).split(/\r?\n/u);
    const tail = lines.pop();
    for (let index = 0; index < lines.length; index++) {
      if (index > 0 || !truncated) collectStartupLine(lines[index], gatewayStderr);
    }
    truncated = (lines.length === 0 && truncated) || tail.length > 2048;
    pending = tail.slice(-2048);
  });
  stream.on("end", () => {
    if (!truncated) collectStartupLine(pending, gatewayStderr);
  });
}
function progress(value) {
  stage = value;
  console.log(JSON.stringify({ talkDelegationStage: value }));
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
    if (typeof request.url === "string" && !request.url.startsWith("/")) {
      // Browser-generated proxy traffic is discarded. This listener never forwards requests.
      captured.proxyDenials++;
      response.writeHead(403).end();
      return;
    }
    if (request.method === "GET" && request.url === "/fixture-voice-peer") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end("<!doctype html><title>Owned GPT-Live peer</title>");
      return;
    }
    if (request.method === "GET" && request.url === "/favicon.ico") {
      response.writeHead(204).end();
      return;
    }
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
    const userText = userMessages.join("\n");
    const toolResults = body.messages.filter(({ role }) => role === "tool");
    const firstReadResults = toolResults.filter(({ tool_call_id }) => tool_call_id === ownerReadCall);
    const secondReadResults = toolResults.filter(({ tool_call_id }) => tool_call_id === latestReadCall);
    const settlingReadResults = toolResults.filter(({ tool_call_id }) => tool_call_id === settlingReadCall);
    const job = userText.includes(controlQuestion) ? "ordinary-control"
      : userText.includes(positiveQuestion)
        ? settlingReadResults.length ? "settling-read-complete" : secondReadResults.length ? "latest-read-complete"
          : firstReadResults.length ? "owner-read-complete" : "read-start"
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
    const exchange = { body, content, userText, read, response, closedEarly: false, released: false };
    modelRequests.set(job, exchange);
    response.on("close", () => { exchange.closedEarly = !response.writableFinished; });
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    response.flushHeaders();
    if (job !== "read-start") {
      assert.equal(firstReadResults.length, 1);
      assert.ok(messageText(firstReadResults[0].content).includes(readWord), "The first native read result did not reach its delegated model");
    }
    if (job === "latest-read-complete" || job === "settling-read-complete") {
      assert.equal(secondReadResults.length, 1);
      assert.ok(messageText(secondReadResults[0].content).includes(readWord), "The second native read result did not reach the same delegated run");
    }
    if (job === "settling-read-complete") {
      assert.equal(settlingReadResults.length, 1);
      assert.ok(messageText(settlingReadResults[0].content).includes(readWord), "The bounded extra native read result is missing");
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
peer.on("connect", (_request, socket) => {
  captured.proxyDenials++;
  socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
});
async function waitFor(callback, description, duration = 45_000) {
  const deadline = Date.now() + duration;
  while (Date.now() < deadline) {
    if (fault) throw fault;
    if (liveProvider?.failure()) throw liveProvider.failure();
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
        talkClientAdvertised: hello?.features?.methods?.includes("talk.client.create") === true,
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
        if (sink === events && observedVoiceSessionId && newerUtteranceAt !== undefined &&
            envelope.event === "talk.event" && envelope.payload?.voiceSessionId === observedVoiceSessionId) {
          const talk = envelope.payload.talkEvent;
          if (talk?.type === "session.error") firstNativeSteerErrorAt ??= performance.now();
          if (talk?.type === "transcript.done" && talk.final === true && talk.payload?.role === "user" &&
              talk.payload.text === latestQuestion && signalLatestTranscript) {
            steeringBoundary.transcriptFinalMs = elapsedAfterLatest(performance.now());
            signalLatestTranscript();
            signalLatestTranscript = undefined;
          }
        }
      }
    },
  });
  clients.push(connection);
  connection.start();
  await waitFor(() => ready, "synthetic authenticated operator");
  return (method, params, timeoutMs = 46_000) => connection.request(method, params, { timeoutMs });
}
try {
  await Promise.all([workspace, state].map((directory) => fs.mkdir(directory, { mode: 0o700 })));
  await fs.writeFile(note, readWord + "\n", { flag: "wx" });
  const sourceBytes = await fs.readFile(note);
  await once(peer.listen(0, "127.0.0.1"), "listening");
  const peerPort = peer.address().port;
  liveProvider = await createLiveProvider({ key, cert, WebSocketServer, credential: voiceToken, voiceModel });
  const claimant = claimTcpPort().listen(0, "127.0.0.1");
  await once(claimant, "listening");
  const gatewayPort = claimant.address().port;
  await new Promise((resolve, reject) => claimant.close((error) => error ? reject(error) : resolve()));
  const gatewayOrigin = "http://127.0.0.1:" + gatewayPort;
  const endpoint = "ws://127.0.0.1:" + gatewayPort;
  const guarded = {
    CC_TALK_FIXTURE_PORTS: peerPort + "," + gatewayPort,
    CC_TALK_FIXTURE_SCRATCH: scratch,
    CC_TALK_FIXTURE_BROKER_ENTRY: broker,
    CC_TALK_FIXTURE_BROKER_NONCE: randomUUID().replaceAll("-", ""),
    CC_TALK_WEBRTC_TLS_PORT: String(liveProvider.port),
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
        allowPromptModification: true, allowConversationAccess: true,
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
        provider: "openai", model: voiceModel, mode: "realtime", transport: "webrtc", brain: "agent-consult",
        providers: { openai: { apiKey: voiceToken } },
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
      NODE_OPTIONS: "--import=" + guardUrl,
      NODE_EXTRA_CA_CERTS: tlsCaPath,
    },
    windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  gateway.on("error", (error) => { fault ??= error; });
  gateway.once("close", () => { gatewayClosed = true; });
  // Only validated marker fields and fixed native error classes survive the callback.
  observeStartup(gateway.stdout, false);
  observeStartup(gateway.stderr, true);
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
  console.log(JSON.stringify({
    talkPoiPreflight: { ...poiFacts },
    brokerConnected: boundaryRecords.some((entry) => entry.category === "owned-broker-connected"),
  }));
  const registration = await describeRegistration();
  assert.ok(registration.read && registration.valid && registration.ownedConfig);
  const runtimePlugin = registration.runtime;
  assert.ok(runtimePlugin.pluginsEnabled && runtimePlugin.chainChatAllowed && runtimePlugin.chainChatEnabled &&
    runtimePlugin.conversationHookAllowed && runtimePlugin.configuredPath === "owned" && runtimePlugin.python === "owned");
  assert.equal(runtimePlugin.promptHookAllowed, true);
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
  assert.equal(liveProvider.facts.attach, 0, "No voice socket before the ordinary text control");
  console.log(JSON.stringify({ talkPoiOrdinaryControl: { ...poiFacts } }));

  const session = await createExplicitlyNamedSession(agentId, "Isolated PoI Talk delegation");
  await verifyDiscoveredSkill(agentId, session);

  progress("verify-persisted-selected-talk-model-before-create");
  const roster = await owner("sessions.list", {
    agentId, includeGlobal: false, includeUnknown: false, configuredAgentsOnly: true,
    rowMode: "compact", source: "sessions-page", limit: 8,
  });
  const selectedSessionRows = roster.sessions.filter(({ key }) => key === session.key);
  assert.equal(selectedSessionRows.length, 1);
  assert.equal(selectedSessionRows[0].sessionId, session.sessionId);
  // Compact roster visibility can omit model fields. Creation acknowledges the committed entry.
  assert.equal(session.entry?.sessionId, session.sessionId);
  assert.equal(session.entry?.providerOverride, textProvider);
  assert.equal(session.entry?.modelOverride, selectedModel);
  assert.equal(session.entry?.modelOverrideSource, "user");
  assert.notEqual(session.entry?.modelOverride, defaultModel);
  assert.equal(captured.received, 0);
  assert.equal(liveProvider.facts.create, 0);
  console.log(JSON.stringify({ persistedSelectedTalkModel: true, matchingSessionIncarnation: true,
    selectedModelSource: "committed-session-create-entry", differsFromConfiguredDefault: true, beforeVoiceCreate: true }));

  progress("create-owned-browser-voice");
  assert.ok(ownerHello?.talkClientAdvertised);
  const voice = await owner("talk.client.create", {
    sessionKey: session.key, provider: "openai", model: voiceModel, voice: "marin",
    mode: "realtime", transport: "webrtc", brain: "agent-consult",
    capabilities: ["gateway-control-v1", "voice-transcript"],
  });
  assert.ok(voice.voiceSessionId && voice.clientSecret);
  assert.notEqual(voice.clientSecret, voiceToken);
  assert.equal(voice.provider, "openai");
  assert.equal(voice.model, voiceModel);
  assert.equal(voice.transport, "webrtc");
  assert.equal(voice.clientControl?.owner, "gateway");
  assert.equal(liveProvider.facts.create, 0);
  observedVoiceSessionId = voice.voiceSessionId;

  progress("connect-owned-loopback-webrtc");
  mediaPeers = await launchMediaPeers({ playwright, chromium, gatewayOrigin,
    peerOrigin: "http://127.0.0.1:" + peerPort });
  liveProvider.bindPeer(mediaPeers.answer);
  progress("owned-media-peers-mounted");
  await mediaPeers.connect(voice);
  progress("native-webrtc-offer-answered-and-replay-refused");
  await waitFor(mediaPeers.inboundLoops, "owned audio packets in both directions", 15_000);
  assert.equal(liveProvider.facts.create, 1);
  assert.equal(liveProvider.facts.attach, 1);
  assert.equal(liveProvider.facts.refused, 0);

  const controlRequest = (client, mode, text) =>
    client("talk.client.steer", { sessionKey: session.key, text, mode }, 28_000);

  progress("observe-native-voice-delegation");
  liveProvider.spokenTask(positiveQuestion, "fixture_first", 0);
  const pending = await waitFor(() => modelRequests.get("read-start"), "selected model's first PoI delegation");
  const status = await controlRequest(owner, "status", "status");
  assert.ok(status.ok && status.active && status.sessionId === session.sessionId);
  await assert.rejects(controlRequest(outsider, "steer", deniedWord), (error) =>
    ["INVALID_REQUEST", "FORBIDDEN"].includes(error?.code));

  const releaseFixedRead = (exchange, id) => {
    assert.equal(exchange.closedEarly, false);
    assert.equal(exchange.released, false);
    exchange.released = true;
    captured.startedRead++;
    sse(exchange.response, {
      tool_calls: [{ index: 0, id, type: "function", function: {
        name: exchange.read, arguments: JSON.stringify({ path: note }),
      } }],
    }, "tool_calls");
  };

  progress("send-explicit-owner-steer");
  const steeringResult = controlRequest(owner, "steer", "Use the short label " + steerWord + ".").then((reply) => {
    steeringBoundary.ownerAck = reply.ok && reply.queued ? "queued" : "refused";
    return reply;
  }, (error) => {
    steeringBoundary.ownerAck = "rpc-error";
    throw error;
  });
  void steeringResult.catch(() => {});
  await Promise.race([steeringResult, delay(1650)]);
  progress("observe-explicit-owner-steer-on-first-continuation");
  releaseFixedRead(pending, ownerReadCall);
  const ownerContinuation = await waitFor(() => modelRequests.get("owner-read-complete"),
    "same delegated run receiving the first read and explicit owner steer");
  steeringBoundary.firstReadObserved = true;
  steeringBoundary.ordinaryOwnerCanary = ownerContinuation.content.split(steerWord).length - 1 === 1;
  assert.ok(steeringBoundary.ordinaryOwnerCanary);
  const steering = await steeringResult;
  assert.ok(steering.ok && steering.queued && steering.mode === "steer");
  assert.equal(steering.sessionId, status.sessionId);
  assert.equal(steering.sessionKey, status.sessionKey);
  assert.equal(pending.closedEarly, false);
  // The owner's canary reached the model. The same Gateway stderr pipe already carried
  // that request's registry marker, fencing all earlier steering diagnostics on the pipe.
  await waitFor(() => poiRegistryReads.length === 3 && poiRegistryReads.every(({ role }) => role === "gateway-main"),
    "the exact Gateway stderr fence after the ordinary owner continuation", 4_000);
  console.log(JSON.stringify({ explicitOwnerSteerDelivered: true, firstReadObserved: true, sameSessionIncarnation: true }));

  progress("send-newer-provider-utterance-to-the-held-run");
  const active = await controlRequest(owner, "status", "status");
  steeringBoundary.sameSessionBeforeLatest = active.ok && active.active && active.sessionId === status.sessionId &&
    active.sessionKey === status.sessionKey;
  assert.ok(steeringBoundary.sameSessionBeforeLatest && !ownerContinuation.closedEarly);
  const transcriptDone = new Promise((resolve) => { signalLatestTranscript = () => resolve(true); });
  assert.ok(steeringCapture.armAfterOwnerControl(), "Ordinary owner control must emit zero native steering markers");
  newerUtteranceAt = performance.now();
  liveProvider.spokenTask(latestQuestion, "fixture_latest", 200);
  steeringBoundary.latestSpeechSent = true;
  const transcriptObserved = await Promise.race([transcriptDone, delay(8_000, false, { ref: false })]);
  signalLatestTranscript = undefined;
  assert.equal(transcriptObserved, true, "The signed voice owner did not receive the exact newest transcript");
  steeringBoundary.secondReadReleaseMs = elapsedAfterLatest(performance.now());
  progress("observe-newer-utterance-on-second-continuation");
  releaseFixedRead(ownerContinuation, latestReadCall);
  let continuation = await waitFor(() => modelRequests.get("latest-read-complete"),
    "same delegated run receiving both exact read results and the newer spoken task");
  steeringBoundary.secondReadObserved = true;
  const latestOccurrences = ({ userText }) => userText.split("<input>" + latestQuestion + "</input>").length - 1;
  if (latestOccurrences(continuation) === 0) {
    steeringBoundary.additionalRead = true;
    releaseFixedRead(continuation, settlingReadCall);
    continuation = await waitFor(() => modelRequests.get("settling-read-complete"),
      "one additional read boundary for the same run to consume the newest speech");
  }
  assert.equal(continuation.content.split(steerWord).length - 1, 1);
  steeringBoundary.latestCanary = latestOccurrences(continuation) === 1;
  assert.ok(steeringBoundary.latestCanary);
  assert.deepEqual([...modelRequests.keys()], ["read-start", "owner-read-complete", "latest-read-complete",
    ...(steeringBoundary.additionalRead ? ["settling-read-complete"] : [])]);
  const activeBeforeFinal = await controlRequest(owner, "status", "status");
  steeringBoundary.sameSessionBeforeFinal = activeBeforeFinal.ok && activeBeforeFinal.active &&
    activeBeforeFinal.sessionId === status.sessionId && activeBeforeFinal.sessionKey === status.sessionKey &&
    !continuation.closedEarly && !ownerContinuation.closedEarly;
  assert.ok(steeringBoundary.sameSessionBeforeFinal);

  progress("verify-final-owned-by-latest-provider-delegation");
  sse(continuation.response, { content: assistantReply }, "stop");
  await waitFor(() => liveProvider.frames.some((frame) => frame.type === "session.commentary.append" &&
    frame.delegation_id === "fixture_latest" && frame.content === assistantReply),
  "latest provider delegation receiving the native final");
  const finals = liveProvider.frames.filter((frame) =>
    frame.type === "session.commentary.append" && frame.content?.includes(assistantReply));
  assert.equal(finals.length, 1);
  assert.equal(finals[0].delegation_id, "fixture_latest");
  assert.ok(!liveProvider.frames.some((frame) =>
    frame.delegation_id === "fixture_first" && frame.type === "session.commentary.append"));
  assert.equal(pending.closedEarly, false, "The stock Gateway steers in place instead of aborting");
  assert.equal(ownerContinuation.closedEarly, false);
  captured.completed++;

  progress("verify-browser-voice-retirement");
  assert.deepEqual(await owner("talk.client.close", { sessionKey: session.key, voiceSessionId: voice.voiceSessionId }), { ok: true });
  await waitFor(liveProvider.retired, "the exact provider sideband to close", 20_000);
  try {
    const retired = await controlRequest(owner, "steer", "Change an already retired test run.");
    assert.ok(retired.ok === false && retired.reason === "no_active_run" && retired.queued === false);
  } catch (error) {
    assert.equal(error?.code, "INVALID_REQUEST");
  }
  assert.equal(mediaPeers.blockedDocument(), 0);
  assert.equal(liveProvider.facts.refused, 0);
  assert.ok([0, 1].includes(liveProvider.facts.hangup));
  assert.ok(!boundaryRecords.some(({ category }) => category.startsWith("denied-")));
  assert.equal(captured.blockedMethod, 0);
  const expectedReads = steeringBoundary.additionalRead ? 3 : 2;
  assert.equal(captured.received, expectedReads + 1);
  assert.equal(captured.startedRead, expectedReads);
  assert.deepEqual(await fs.readdir(workspace), ["note.txt"]);
  assert.deepEqual(await fs.readFile(note), sourceBytes);
  assert.equal(captured.modelPosts, expectedReads + 2);
  assert.equal(poiRegistryReads.length, captured.modelPosts);
  assert.ok(poiRegistryReads.every(({ effective }) => effective.every(Boolean)));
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
  scenarioPassed = true;
  console.log(JSON.stringify({
    exactInstalledGptLiveBrowserGateway: true, source, installed: manifest.version,
    realAuthenticatedTalkClientCreate: true, gatewayProviderSideband: true,
    actualChromiumLoopbackAudioBothWays: true, replayDenied: true, providerBoundary: liveProvider.facts,
    sessionSelectedModelReadback: true, selectedModelAndPoI: true, nativeReadContinuations: expectedReads, callerSteerDelivered: true,
    crossConnectionControlDenied: true, newerSpokenTaskRetainedCurrentRun: true,
    finalOnlyOnLatestDelegation: true, retiredSteeringDenied: true,
    verifiedScratchTimechains: 2, modelRequests: captured.modelPosts,
    nodeDeniedNetwork: 0, unexpectedBrowserDocuments: 0, refusedBrowserProxyRequests: captured.proxyDenials,
    scope: "direct-browser-caller-real-installed-gateway",
  }));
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
      providerBoundary: liveProvider?.facts,
      failureKind: error?.code === "ERR_ASSERTION" ? "assertion"
        : error?.message?.startsWith("Timed out waiting for ") ? "fixture-timeout"
          : error?.name === "AbortError" ? "abort" : "runtime",
      failureCode: knownCode.includes(error?.code) ? error.code : undefined,
      boundaryDenials: boundaryRecords.filter(({ category }) => category.startsWith("denied-")),
    }));
    console.error(JSON.stringify({ failedStage: stage, errorName: error?.name, providerFacts: liveProvider?.facts,
      steeringBoundary, earlyModelClosures: Object.fromEntries([...modelRequests].map(([kind, response]) => [kind, response.closedEarly])),
      nativeVoiceOwnerEvents: describeOwnerSteerEvents(), nativeSteerLogReasons: [...nativeSteerLogReasons],
      signedErrorMs: elapsedAfterLatest(firstNativeSteerErrorAt),
      millisecondsFromLatestSpeech: elapsedAfterLatest(performance.now()),
      sidebandCloseSent: liveProvider?.frames.some(({ type }) => type === "session.close") ?? false,
      sidebandRetired: liveProvider?.retired() ?? false }));
  }
  process.exitCode = 1;
} finally {
  const observedAtVerdict = steeringCapture.snapshot().phases.length;
  try {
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
    if (mediaPeers) await mediaPeers.close();
    if (liveProvider) await liveProvider.close();
    if (peer.listening) await new Promise((resolve) => {
      peer.close(resolve);
      peer.closeAllConnections();
    });
  } finally {
    if (gateway && !gatewayClosed && (gateway.exitCode !== null || gateway.signalCode !== null)) {
      await Promise.race([once(gateway, "close"), delay(500)]).catch(() => {});
    }
    const observation = steeringCapture.snapshot();
    console.log(JSON.stringify({ nativeSteeringObservation: true, scenarioPassed, diagnosticStreamClosed: gatewayClosed,
      observedAtVerdict, ...observation }));
    if (observation.invalid || (scenarioPassed && (!observation.ownerControlSilent || !gatewayClosed ||
        !observation.phases.includes("deferred-preparation-started") || !observation.phases.includes("mailbox-accepted")))) {
      process.exitCode = 1;
    }
  }
}
