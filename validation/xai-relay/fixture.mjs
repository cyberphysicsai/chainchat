import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { createServer as createTcpServer } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
const [releaseArg, scratchArg, playwrightArg, chromeArg] = process.argv.slice(2);
assert.equal(process.argv.length, 6);
assert.equal(process.platform, "win32");
const [release, sandbox, playwright, chrome] = await Promise.all(
  [releaseArg, scratchArg, playwrightArg, chromeArg].map((input) => fs.realpath(input)),
);
assert.match(path.basename(sandbox), /^cc-talk-delegation-[0-9a-f]{32}$/u);
for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR"]) {
  assert.equal(path.resolve(process.env[key]), sandbox);
}
assert.deepEqual(await fs.readdir(sandbox), []);
const runtime = path.join(release, "node_modules", "openclaw");
const cli = path.join(runtime, "openclaw.mjs");
const pins = JSON.parse(await fs.readFile(new URL("./candidate-runtime.json", import.meta.url), "utf8"));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function verifyInstalled(name, digest) {
  const full = path.join(release, name);
  assert.equal(await fs.realpath(full), full);
  assert.match(digest, /^[a-f0-9]{64}$/u);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(full)) hash.update(chunk);
  assert.equal(hash.digest("hex"), digest, "Exact installed xAI fixture member differs: " + name);
}
assert.equal(pins.source, "33c4a1428c55337d7f0c06b9eeae8c3cb51113d0");
assert.equal(pins.workflowRun, 47165500997);
assert.equal(pins.artifactId, 15756449616);
for (const [name, digest] of Object.entries({
  ...pins.files,
  "node_modules/openclaw/dist/extensions/xai/index.js": "3f7c7cd04229679f00ebcca342827fa513057c929722d0427e60e6a406eaa78a",
  "node_modules/openclaw/dist/extensions/xai/openclaw.plugin.json": "d3b2c83608729ebfb5f172c54812ebc1ec4e7a72e574ee91a3ea9a9d3715db88",
  "node_modules/openclaw/dist/control-ui-handoff-DyjHBKPg.mjs": "24a2d264ee9d80750ea533442ceeb4f1b746ddf351ec6037c16ea6090c3288e8",
})) await verifyInstalled(name, digest);
const manifest = JSON.parse(await fs.readFile(path.join(release, "release-manifest.json"), "utf8"));
const build = JSON.parse(await fs.readFile(path.join(runtime, "dist", "build-info.json"), "utf8"));
assert.equal(manifest.version, "2.0.3");
assert.equal(manifest.source, pins.source);
assert.equal(manifest.source, build.commit);
assert.equal(manifest.openclaw, build.version);
assert.equal((await fs.realpath(process.execPath)).toLowerCase(), path.join(release, "node", "node.exe").toLowerCase());
const installedUi = path.join(release, "control-ui");
const { chromium } = await import(pathToFileURL(playwright).href);
const { WebSocketServer } = createRequire(path.join(runtime, "package.json"))("ws");
const state = path.join(sandbox, "state");
const workspace = path.join(sandbox, "workspace");
const configPath = path.join(state, "openclaw.json");
const micFile = path.join(sandbox, "synthetic-microphone.wav");
const token = randomUUID();
const mediaToken = randomUUID();
const inferenceToken = randomUUID();
const secrets = [token, mediaToken, inferenceToken];
const model = "grok-voice-latest";
const assistantText = "Synthetic xAI voice relay reply.";
const existingHistory = "Synthetic Talk history is ready.";
const pcmOut = Buffer.alloc(960);
for (let i = 0; i < pcmOut.length / 2; i++) pcmOut.writeInt16LE(i % 11 - 5, i * 2);
const outboundMic = [];
const calls = [];
const events = [];
const browserErrors = [];
const errors = [];
let gateway;
let browser;
let handoffUrl;
let page;
let stage = "initialize";
let openCount = 0;
let closedCount = 0;
let httpRequests = 0;
let blockedBrowserHttp = 0;
let unexpectedBrowserSockets = 0;
let withheldBrowserProxyRequests = 0;
let privateCredentialObservedInBrowser = false;
let rejectedGatewayBoundary = 0;
let optionalCatalogOffline = 0;
let catalogOwnerPinRefused = false;
const gatewayBoundaryDenials = [];
const deniedLookupDiagnostics = [];
const lookupHostCategories = new Set([
  "clawhub-catalog", "openclaw-catalog", "openclaw-telemetry", "github-api", "github",
  "npm-registry", "xai-api", "openai-api", "google-api", "unclassified",
]);
const lookupFlags = [
  "promiseLookup", "exactCatalogHost", "allOptionTrue", "onlyOneOption",
  "pinnedSsrfOwner", "pinnedSsrfLine", "pinnedFetchOwner", "pinnedCatalogOwner",
  "pinnedCatalogSpan", "exactCatalogLookup",
];
const gatewayDenialCategories = new Set([
  "denied-broker-listener", "denied-unowned-listener", "denied-broker-client",
  "denied-broker-registration", "denied-broker-unregistered", "denied-broker-worker-association",
  "denied-other-pipe", "denied-tcp", "denied-unknown-socket", "denied-dns", "denied-datagram",
]);
const gatewayCallerKinds = new Set([
  "stock-resource-client", "stock-worker-lifecycle", "stock-broker-worker", "undici",
  "node-net", "node-dns", "openclaw",
]);

function inspectGatewayBoundaryDenial(line) {
  const denied = /^CC_TALK_STARTUP_BOUNDARY (\{"category":"denied-[a-z-]+".*)$/u.exec(line);
  if (!denied) return;
  rejectedGatewayBoundary++;
  if (gatewayBoundaryDenials.length >= 8) return;
  try {
    const record = JSON.parse(denied[1]);
    gatewayBoundaryDenials.push({
      stage,
      category: gatewayDenialCategories.has(record.category) ? record.category : "other",
      role: ["gateway-main", "node-main", "node-worker"].includes(record.role) ? record.role : "other",
      shape: ["none", "normalized", "options", "positional"].includes(record.shape) ? record.shape : "other",
      hostClass: ["fixture-ipv4", "other-loopback", "other", "none"].includes(record.hostClass)
        ? record.hostClass : "other",
      portClass: ["fixture-port", "other-port", "none"].includes(record.portClass) ? record.portClass : "other",
      dnsApi: ["lookup", "resolver"].includes(record.dnsApi) ? record.dnsApi : undefined,
      kinds: Array.isArray(record.kinds) ? record.kinds.filter((kind) => gatewayCallerKinds.has(kind)) : [],
    });
  } catch {
    gatewayBoundaryDenials.push({ stage, category: "invalid" });
  }
}

function inspectDeniedLookup(line) {
  if (deniedLookupDiagnostics.length >= 4) return;
  const match = /^CC_XAI_LOOKUP_DIAGNOSTIC (\{.*\})$/u.exec(line);
  if (!match) return;
  try {
    const record = JSON.parse(match[1]);
    deniedLookupDiagnostics.push({
      stage,
      hostCategory: lookupHostCategories.has(record.hostCategory) ? record.hostCategory : "unclassified",
      ...Object.fromEntries(lookupFlags.map((name) => [name, record[name] === true])),
    });
  } catch {
    deniedLookupDiagnostics.push({ stage, hostCategory: "invalid" });
  }
}

const http = createServer((request, response) => {
  if (/^https?:\/\//u.test(request.url)) {
    withheldBrowserProxyRequests++;
    response.writeHead(403).end();
    return;
  }
  httpRequests++;
  response.writeHead(418).end();
});
http.on("connect", (_request, socket) => {
  withheldBrowserProxyRequests++;
  socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
});
const websocket = new WebSocketServer({ server: http, path: "/v1/realtime", maxPayload: 1024 * 1024 });
websocket.on("error", (error) => errors.push(error));
websocket.on("connection", (peer, request) => {
  openCount++;
  peer.on("error", (error) => errors.push(error));
  peer.once("close", () => { closedCount++; });
  try {
    assert.equal(openCount, 1);
    assert.equal(request.socket.remoteAddress, "127.0.0.1");
    assert.ok(request.headers.authorization === "Bearer " + mediaToken, "Only the disposable media credential is used");
    assert.equal(new URL(request.url, "http://127.0.0.1").searchParams.get("model"), model);
  } catch (error) {
    errors.push(error);
    peer.close();
  }
  const send = (message) => peer.send(JSON.stringify(message));
  peer.on("message", (message) => {
    try {
      const frame = JSON.parse(message.toString());
      if (frame.type === "session.update") {
        assert.equal(frame.session.voice, "eve");
        assert.deepEqual(frame.session.output_modalities, ["audio"]);
        assert.equal(frame.session.audio.input.transcription.model, "grok-transcribe");
        send({ type: "session.updated" });
      }
      if (frame.type === "input_audio_buffer.append") {
        const pcm = Buffer.from(frame.audio, "base64");
        assert.ok(pcm.length && pcm.length % 2 === 0);
        if (outboundMic.length < 80) outboundMic.push(pcm);
        if (outboundMic.length === 1) {
          const responseId = "response_browser_fixture";
          const itemId = "item_browser_fixture";
          send({ type: "response.created", response: { id: responseId, status: "in_progress" } });
          send({ type: "response.output_audio_transcript.delta", response_id: responseId, item_id: itemId, delta: assistantText });
          send({ type: "response.output_audio.delta", response_id: responseId, item_id: itemId, delta: pcmOut.toString("base64") });
          send({ type: "response.output_audio_transcript.done", response_id: responseId, item_id: itemId, transcript: assistantText });
        }
      }
    } catch (error) {
      errors.push(error);
    }
  });
});

const redacted = (value) => secrets
  .reduce((result, secret) => result.replaceAll(secret, "[fixture secret]"), String(value));

function syntheticMicrophoneWave() {
  const sampleRate = 48000;
  const dataSize = sampleRate * 2 * 3;
  const wave = Buffer.alloc(44 + dataSize);
  wave.write("RIFF", 0);
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write("WAVEfmt ", 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(sampleRate, 24);
  wave.writeUInt32LE(sampleRate * 2, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write("data", 36);
  wave.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < dataSize / 2; i++) {
    const sample = 7800 * Math.sin(i * 2 * Math.PI * 231 / sampleRate) * (0.6 + 0.3 * Math.sin(i * 2 * Math.PI * 4 / sampleRate));
    wave.writeInt16LE(Math.round(sample), 44 + i * 2);
  }
  return wave;
}

async function waitFor(predicate, description, ms = 45_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (errors.length) throw errors[0];
    assert.ok(!gateway || (gateway.exitCode === null && gateway.signalCode === null), "The test-owned Gateway stopped early");
    const value = await predicate();
    if (value) return value;
    await delay(100);
  }
  throw new Error("Timed out waiting for " + description);
}

try {
  await Promise.all([state, workspace].map((folder) => fs.mkdir(folder, { mode: 0o700 })));
  await fs.writeFile(micFile, syntheticMicrophoneWave(), { mode: 0o600 });
  await once(http.listen(0, "127.0.0.1"), "listening");
  const peerPort = http.address().port;
  const claim = createTcpServer().listen(0, "127.0.0.1");
  await once(claim, "listening");
  const port = claim.address().port;
  await new Promise((resolve, reject) => claim.close((error) => error ? reject(error) : resolve()));
  const origin = "http://127.0.0.1:" + port;
  const url = "ws://127.0.0.1:" + port;
  const guarded = {
    CC_TALK_FIXTURE_PORTS: peerPort + "," + port,
    CC_TALK_FIXTURE_SCRATCH: sandbox,
    CC_TALK_FIXTURE_BROKER_ENTRY: path.join(runtime, "dist", "process", "spawn-broker", "worker.js"),
    CC_TALK_FIXTURE_BROKER_NONCE: randomUUID().replaceAll("-", ""),
  };
  Object.assign(process.env, guarded);
  await import("./loopback.mjs");
  const config = {
    gateway: { mode: "local", bind: "loopback", port, auth: { mode: "token", token },
      controlUi: { root: "$" + "{CHAINCHAT_UI_DIR}" } },
    logging: { consoleLevel: "info", level: "silent" },
    discovery: { mdns: { mode: "off" } },
    agents: {
      ownership: "explicit",
      defaults: { skipBootstrap: true, utilityModel: "", model: { primary: "fixture/text-fixture" }, systemAgent: { agentId: "fixture" } },
      entries: { fixture: { workspace } },
    },
    plugins: {
      allow: ["chainchat", "xai"], slots: { memory: "none" },
      load: { paths: ["$" + "{CHAINCHAT_PLUGIN_DIR}"] },
      entries: {
        chainchat: {
          enabled: true,
          hooks: { allowPromptModification: true, allowConversationAccess: true },
          config: { pythonBin: "$" + "{CHAINCHAT_PYTHON}" },
        },
        xai: { enabled: true },
      },
    },
    models: { mode: "replace", catalogRefresh: { enabled: false }, providers: { fixture: {
      api: "openai-completions", apiKey: inferenceToken, baseUrl: "http://127.0.0.1:" + peerPort + "/v1",
      request: { allowPrivateNetwork: true }, models: [{ id: "text-fixture", name: "Unused loopback text model", input: ["text"], contextWindow: 32768, maxTokens: 512 }],
    } } },
    talk: {
      realtime: {
        provider: "xai", model, mode: "realtime", speakerVoice: "eve",
        providers: { xai: { apiKey: mediaToken, baseUrl: "http://127.0.0.1:" + peerPort + "/v1" } },
      },
    },
    skills: { load: { watch: false } },
    tools: { profile: "minimal", deny: ["exec", "process", "write", "edit", "apply_patch", "browser"],
      exec: { security: "deny", ask: "always" }, fs: { workspaceOnly: true }, codeMode: false },
    update: { checkOnStart: false },
    telemetry: { enabled: false },
  };
  await fs.writeFile(configPath, JSON.stringify(config), { flag: "wx", mode: 0o600 });
  const stateEnv = {
    OPENCLAW_HOME: sandbox, OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: configPath,
    OPENCLAW_PROFILE: "chainchat-native", CHAINCHAT_RELEASE: manifest.version,
    CHAINCHAT_PLUGIN_DIR: path.join(release, "chainchat"), CHAINCHAT_PYTHON: path.join(release, "python", "python.exe"),
    CHAINCHAT_UI_DIR: installedUi,
    OPENCLAW_NO_RESPAWN: "1", OPENCLAW_SKIP_CRON: "1", OPENCLAW_SKIP_CHANNELS: "1", OPENCLAW_NO_AUTO_UPDATE: "1",
  };
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      /^(?:SystemRoot|WINDIR|COMSPEC|PATHEXT|PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|NO_COLOR|CI|NODE_DISABLE_COMPILE_CACHE)$/iu.test(name))),
    ...stateEnv, ...guarded, NODE_OPTIONS: "--import=" + new URL("./network-gate.mjs", import.meta.url).href,
  };
  Object.assign(process.env, stateEnv);
  stage = "issue the stock one-use handoff before Gateway startup";
  const { n: issueHandoff } = await import(pathToFileURL(path.join(runtime, "dist", "control-ui-handoff-DyjHBKPg.mjs")).href);
  const handoff = await issueHandoff({ httpUrl: origin + "/", wsUrl: url });
  handoffUrl = handoff.browserUrl;
  const browserHandoff = new URL(handoffUrl);
  const bootstrapToken = new URLSearchParams(browserHandoff.hash.slice(1)).get("bootstrapToken");
  assert.ok(browserHandoff.origin === origin && bootstrapToken && handoff.expiresAtMs > Date.now());
  secrets.push(handoffUrl, bootstrapToken);
  stage = "exact Gateway and Control UI startup";
  gateway = spawn(process.execPath, [cli, "gateway", "run"], {
    cwd: sandbox, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  gateway.on("error", (error) => errors.push(error));
  for (const stream of [gateway.stdout, gateway.stderr]) {
    let pending = "";
    stream.setEncoding("utf8");
    stream.on("data", (message) => {
      const lines = (pending + message).split(/\r?\n/u);
      pending = lines.pop().slice(-4096);
      for (const line of lines) {
        if (line === "CC_XAI_OFFICIAL_PLUGIN_CATALOG_OFFLINE") optionalCatalogOffline++;
        else if (line === "CC_XAI_CATALOG_OWNER_PIN_REFUSED") catalogOwnerPinRefused = true;
        else if (line.startsWith("CC_XAI_LOOKUP_DIAGNOSTIC ")) inspectDeniedLookup(line);
        else inspectGatewayBoundaryDenial(line);
      }
    });
  }
  await waitFor(() => fetch(origin + "/readyz", { redirect: "error", signal: AbortSignal.timeout(500) })
    .then(({ ok }) => ok, () => false), "the isolated Gateway", 150_000);
  const html = await fs.readFile(path.join(installedUi, "index.html"), "utf8");
  const appModule = /<script[^>]+src="\.?\/(assets\/[^"/]+\.js)"/u.exec(html)?.[1];
  assert.ok(appModule);
  const moduleResponse = await fetch(origin + "/" + appModule, { redirect: "error" });
  assert.equal(moduleResponse.status, 200);
  assert.equal(sha(Buffer.from(html)), manifest.files["control-ui/index.html"]);
  const installedModuleHash = sha(await fs.readFile(path.join(installedUi, appModule)));
  assert.equal(installedModuleHash, manifest.files["control-ui/" + appModule]);
  assert.equal(sha(Buffer.from(await moduleResponse.arrayBuffer())), installedModuleHash);

  stage = "create the browser's default session without a model call";
  const { GatewayClient } = await import(pathToFileURL(path.join(runtime, "dist", "plugin-sdk", "gateway-runtime.js")).href);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  let seedConnected = false;
  const seedClient = new GatewayClient({
    url, deviceAuthScope: url, token, role: "operator", clientName: "cli", mode: "backend",
    scopes: ["operator.read", "operator.write", "operator.admin"], sharedStateMode: "read-only",
    deviceIdentity: {
      deviceId: sha(publicKey.export({ type: "spki", format: "der" }).subarray(-32)),
      publicKeyPem: publicKey.export({ type: "spki", format: "pem" }),
      privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }),
    },
    onHelloOk: () => { seedConnected = true; }, onConnectError: (error) => errors.push(error),
  });
  try {
    seedClient.start();
    await waitFor(() => seedConnected, "the isolated session creator");
    const session = await seedClient.request("sessions.create", {
      key: "agent:fixture:main", agentId: "fixture", model: "fixture/text-fixture",
    });
    assert.equal(session.key, "agent:fixture:main");
    assert.notEqual(session.runStarted, true);
    const injected = await seedClient.request("chat.inject", { sessionKey: session.key, message: existingHistory });
    assert.ok(injected.ok && injected.messageId);
  } finally {
    await seedClient.stopAndWait({ timeoutMs: 2_000 });
  }

  stage = "native browser pairing and synthetic media device configuration";
  browser = await chromium.launch({ executablePath: chrome, headless: true, args: [
    "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
    "--use-file-for-fake-audio-capture=" + micFile, "--mute-audio",
    "--disable-background-networking", "--disable-component-update", "--disable-sync",
    "--proxy-server=http://127.0.0.1:" + peerPort,
    "--proxy-bypass-list=<-loopback>;127.0.0.1:" + port,
  ] });
  const context = await browser.newContext({ viewport: { width: 1340, height: 900 }, serviceWorkers: "block" });
  await context.grantPermissions(["microphone"], { origin });
  await context.route("**/*", async (route) => {
    const request = route.request();
    if ([request.url(), request.postData() ?? "", ...Object.values(await request.allHeaders())]
      .some((value) => value.includes(mediaToken))) privateCredentialObservedInBrowser = true;
    if (new URL(request.url()).origin === origin) return route.continue();
    blockedBrowserHttp++;
    return route.abort();
  });
  await context.addInitScript(() => {
    // Observe real Chrome streams. The fake hardware is process-local; no DOM or capture API is mocked.
    window.chainchatFixtureTracks = [];
    window.chainchatFixturePlayback = 0;
    window.chainchatFixtureCaptureAttempts = 0;
    window.chainchatFixtureGestures = [];
    document.addEventListener("click", (event) => {
      const name = event.target.closest?.("button")?.getAttribute("aria-label");
      if (name === "Start voice input" || name === "Stop voice input" || name === "Tap to talk") {
        window.chainchatFixtureGestures.push({ name, detail: event.detail, trusted: event.isTrusted });
      }
    }, { capture: true });
    const capture = navigator.mediaDevices?.getUserMedia.bind(navigator.mediaDevices);
    if (capture) navigator.mediaDevices.getUserMedia = async (constraints) => {
      window.chainchatFixtureCaptureAttempts++;
      const stream = await capture(constraints);
      window.chainchatFixtureTracks.push(...stream.getAudioTracks());
      return stream;
    };
    if (window.AudioBufferSourceNode) {
      const start = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function (...args) {
        window.chainchatFixturePlayback++;
        return start.apply(this, args);
      };
    }
  });
  page = await context.newPage();
  page.setDefaultTimeout(45_000);
  page.on("pageerror", (error) => browserErrors.push(error.message));
  page.on("websocket", (socket) => {
    if (new URL(socket.url()).origin !== url) {
      unexpectedBrowserSockets++;
      errors.push(new Error("Browser opened a socket outside the isolated Gateway"));
      return;
    }
    const pending = new Map();
    socket.on("framesent", ({ payload }) => {
      if (String(payload).includes(mediaToken)) privateCredentialObservedInBrowser = true;
      const frame = JSON.parse(String(payload));
      if (frame.type === "req" && frame.method?.startsWith("talk.")) pending.set(frame.id, frame);
    });
    socket.on("framereceived", ({ payload }) => {
      if (String(payload).includes(mediaToken)) privateCredentialObservedInBrowser = true;
      const frame = JSON.parse(String(payload));
      if (frame.type === "res" && pending.has(frame.id)) {
        const request = pending.get(frame.id);
        pending.delete(frame.id);
        if (request.method !== "talk.session.appendAudio" || calls.length < 180) {
          calls.push({ method: request.method, params: request.params, ok: frame.ok, reply: frame.payload,
            unavailable: frame.error?.code === "UNAVAILABLE" });
        }
      }
      if (frame.type === "event" && frame.event === "talk.event" && events.length < 240) events.push(frame.payload);
    });
  });
  await page.goto(handoffUrl);
  await page.waitForFunction(() => window.openclawControlUi?.snapshot().gatewayPhase === "connected");
  await page.getByText(existingHistory, { exact: true }).waitFor();
  await page.waitForFunction(() => window.openclawControlUi?.snapshot().routeReady === true);
  const readyTalk = page.getByRole("button", { name: "Start voice input", exact: true });
  const stopTalk = page.getByRole("button", { name: "Stop voice input", exact: true });

  stage = "browser Talk start, ready, and bidirectional synthetic PCM";
  await readyTalk.waitFor();
  await readyTalk.hover();
  const catalog = await waitFor(() => calls.find(({ method, reply, ok }) => method === "talk.catalog" && ok && reply?.realtime?.ready), "the browser's realtime provider catalog readiness");
  assert.equal(catalog.reply.realtime.activeProvider, "xai");
  const advertised = catalog.reply.realtime.providers.find(({ id }) => id === "xai");
  assert.equal(advertised?.configured, true);
  assert.deepEqual(advertised.transports, ["gateway-relay"]);
  await page.locator('[data-chat-talk-capability="realtime"]').waitFor({ state: "detached" });
  await page.keyboard.press("Escape");
  await readyTalk.click();
  const tapToTalk = page.getByRole("button", { name: "Tap to talk", exact: true });
  if (await tapToTalk.isVisible() && await tapToTalk.isEnabled()) await tapToTalk.click();
  const creation = await waitFor(() => calls.find(({ method, ok }) => method === "talk.session.create" && ok), "the browser's native relay creation");
  assert.equal(creation.reply.provider, "xai");
  assert.equal(creation.params.mode, "realtime");
  assert.equal(creation.params.transport, "gateway-relay");
  assert.equal(creation.reply.transport, "gateway-relay");
  assert.equal(creation.reply.audio.inputEncoding, "pcm16");
  const sessionId = creation.reply.sessionId;
  assert.ok(sessionId);
  const event = (kind) => events.find(({ relaySessionId, type }) => relaySessionId === sessionId && type === kind);
  await waitFor(() => event("ready"), "gateway readiness delivered to the browser");
  await stopTalk.waitFor();
  assert.ok(await page.evaluate(() => window.chainchatFixtureTracks.some((track) => track.readyState === "live")));
  const sent = await waitFor(() => calls.find(({ method, ok }) => method === "talk.session.appendAudio" && ok), "the browser's first acknowledged microphone frame");
  await waitFor(() => outboundMic.some((frame) => frame.some((byte) => byte !== 0)), "nonzero microphone PCM at the provider");
  assert.ok(outboundMic.some((buffer) => buffer.equals(Buffer.from(sent.params.audioBase64, "base64"))), "The provider sees actual bytes from the browser RPC");
  const received = await waitFor(() => event("audio"), "provider PCM arriving in the browser websocket");
  assert.ok(pcmOut.equals(Buffer.from(received.audioBase64, "base64")));
  await page.waitForFunction(() => window.chainchatFixturePlayback >= 1);
  await page.getByText(assistantText, { exact: true }).first().waitFor();

  stage = "browser Talk stop, media release and relay teardown";
  await stopTalk.click();
  await waitFor(() => calls.some(({ method, params, ok }) => method === "talk.session.close" && params.sessionId === sessionId && ok), "native relay close acknowledgment");
  await waitFor(() => closedCount === 1, "the provider WebSocket close");
  await page.waitForFunction(() => window.chainchatFixtureTracks.length > 0 && window.chainchatFixtureTracks.every((track) => track.readyState === "ended"));
  await readyTalk.waitFor();
  assert.equal(openCount, 1);
  assert.equal(calls.filter(({ method }) => method === "talk.session.create").length, 1);
  const providerOwned = calls.filter(({ method }) => method === "talk.client.create");
  assert.equal(providerOwned.length, 1, "The installed browser should fall back once after trying provider-owned Talk");
  assert.ok(providerOwned[0].ok === false && providerOwned[0].unavailable,
    "The backend-only provider must never issue a browser-owned session");
  assert.equal(httpRequests, 0, "An audio-only fixture makes no agent inference requests");
  assert.equal(browserErrors.length, 0);
  assert.equal(blockedBrowserHttp, 0);
  assert.equal(unexpectedBrowserSockets, 0);
  assert.equal(privateCredentialObservedInBrowser, false, "The browser must never receive the xAI bearer");
  console.log(JSON.stringify({
    exactInstalledXaiRelayFunctionallyVerified: true, releaseSource: manifest.source, backendOnlyRelaySelected: true,
    installed: manifest.version, openclaw: manifest.openclaw, exactUiModuleSha256: installedModuleHash,
    nativeBrowserPaired: true, browserTalkStarted: true, relayReady: true, microphoneFrames: outboundMic.length,
    providerPcmReceived: pcmOut.length, browserPlaybackScheduledMuted: true, browserTranscriptRendered: true,
    browserTalkStopped: true, microphoneTracksReleased: true, providerSocketClosed: true,
    modelRequests: httpRequests, pageErrors: browserErrors.length, providerCredentialAbsentFromBrowser: true,
  }));
  assert.equal(rejectedGatewayBoundary, 0);
  assert.equal(optionalCatalogOffline, 1, "This isolated run must identify the formerly rejected catalog lookup");
  console.log(JSON.stringify({
    exactInstalledXaiVoiceRelay: true, releaseSource: manifest.source,
    withheldBrowserProxyRequests, blockedBrowserHttp, unexpectedBrowserSockets, rejectedGatewayBoundary, optionalCatalogOffline,
  }));
} catch (error) {
  console.error("Native browser Talk fixture failed at " + stage + "\n" + redacted((errors[0] ?? error).stack ?? error));
  if (browserErrors.length) console.error(redacted(browserErrors.join("\n")));
  console.error(JSON.stringify({ openCount, closedCount, audioFrames: outboundMic.length,
    browserMethods: calls.map(({ method, ok }) => [method, ok]).slice(0, 30),
    browserEvents: [...new Set(events.map(({ type }) => type))],
    withheldBrowserProxyRequests, blockedBrowserHttp, unexpectedBrowserSockets,
    rejectedGatewayBoundary, gatewayBoundaryDenials, optionalCatalogOffline, catalogOwnerPinRefused,
    deniedLookupDiagnostics, privateCredentialObservedInBrowser,
    talkCatalog: calls.filter(({ method, ok }) => method === "talk.catalog" && ok).map(({ reply }) => ({
      ready: reply?.realtime?.ready, activeProvider: reply?.realtime?.activeProvider,
      providers: reply?.realtime?.providers?.map(({ id, configured, transports }) => ({ id, configured, transports })),
      dictationReady: reply?.transcription?.ready,
    })),
    talkConfig: calls.filter(({ method, ok }) => method === "talk.config" && ok).map(({ reply }) => ({
      mode: reply?.config?.talk?.realtime?.mode, transport: reply?.config?.talk?.realtime?.transport,
    })),
  }));
  if (page) {
    const states = await page.evaluate(() => {
      const start = document.querySelector('button[aria-label="Start voice input"]');
      const ready = window.openclawControlUi?.snapshot();
      return { tooltip: start?.parentElement?.content ?? null, routeReady: ready?.routeReady, phase: ready?.gatewayPhase,
        gestures: window.chainchatFixtureGestures, captureAttempts: window.chainchatFixtureCaptureAttempts,
        captureTracks: window.chainchatFixtureTracks?.map(({ readyState }) => readyState) };
    }).catch(() => undefined);
    if (states) console.error(redacted(JSON.stringify(states)));
  }
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (gateway && gateway.exitCode === null && gateway.signalCode === null) {
    const ended = once(gateway, "exit");
    gateway.kill();
    await Promise.race([ended, delay(20_000, null, { ref: false })]);
  }
  for (const peer of websocket.clients) peer.terminate();
  if (http.listening) await new Promise((resolve) => http.close(resolve));
}
