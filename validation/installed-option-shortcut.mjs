import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const release = await fs.realpath(process.argv[2]);
const playwrightRoot = await fs.realpath(process.argv[3]);
const chrome = await fs.realpath(process.argv[4]);
const runtime = path.join(release, "node_modules", "openclaw");
const cli = path.join(runtime, "openclaw.mjs");
const windows = process.platform === "win32";
const python = path.join(release, windows ? "python/python.exe" : "python/bin/python3");
assert.ok(["win32", "darwin", "linux"].includes(process.platform));
const manifest = JSON.parse(await fs.readFile(path.join(release, "release-manifest.json"), "utf8"));
const build = JSON.parse(await fs.readFile(path.join(runtime, "dist", "build-info.json"), "utf8"));
assert.match(manifest.version, /^\d+\.\d+\.\d+$/u);
assert.equal(manifest.source, "2673e05884b414e26b7fa37e7466c235c3e90192");
assert.equal(manifest.source, build.commit);
assert.equal(manifest.openclaw, "2026.11.13");
assert.equal(manifest.openclaw, build.version);
assert.ok(manifest.forkRuntime, "This must be a canonically packaged fork");
assert.equal(await fs.realpath(process.execPath), await fs.realpath(path.join(release, windows ? "node/node.exe" : "node/bin/node")));
const provenancePath = "chainchat/skill/provenance.json";
const provenanceBytes = await fs.readFile(path.join(release, provenancePath));
assert.equal(createHash("sha256").update(provenanceBytes).digest("hex"), manifest.files[provenancePath]);
const { commit: skillRevision } = JSON.parse(provenanceBytes);
assert.match(skillRevision, /^[a-f0-9]{40}$/u);
const { chromium } = await import(pathToFileURL(path.join(playwrightRoot, "index.mjs")).href);
const tmp = await fs.realpath(os.tmpdir());
const sandbox = await fs.mkdtemp(path.join(tmp, "cc-native-ability-shortcut-proof-"));
const state = path.join(sandbox, "state");
const workspace = path.join(sandbox, "workspace");
const uiRoot = path.join(sandbox, "control-ui");
const configPath = path.join(state, "openclaw.json");
const gatewayToken = randomUUID();
const modelToken = "sk-" + randomUUID().replaceAll("-", "");
const agentId = "shortcut-fixture";
const model = "shortcut-fixture";
const modelRef = "fixture/" + model;
const sessionKey = `agent:${agentId}:shortcut-check`;
const sentChatRequests = [];
const browserErrors = [];
const hash = (value) => createHash("sha256").update(value).digest("hex");
const redact = (value) => String(value).replaceAll(gatewayToken, "[fixture Gateway token]")
  .replaceAll(modelToken, "[fixture model token]");
let gateway, browser, page, fixtureFailure;
let stage = "prepare installed package";
let logs = "";
let proof;
let modelCompletionRequests = 0;
const deadline = setTimeout(() => {
  fixtureFailure ??= new Error("The disposable shortcut fixture reached its 10-minute deadline");
  void browser?.close().catch(() => {});
}, 600_000);
deadline.unref();

const provider = createServer((request, response) => {
  if (request.method === "GET" && request.url === "/v1/models") {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: model }] }));
    return;
  }
  if (request.method === "POST" && request.url === "/v1/chat/completions") {
    modelCompletionRequests += 1;
    response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
      error: { message: "End of shortcut fixture", type: "invalid_request_error" },
    }));
    return;
  }
  fixtureFailure ??= new Error("The shortcut fixture received an unexpected local provider request.");
  response.writeHead(400).end();
});

async function waitFor(check, description, limit = 45_000) {
  const expires = Date.now() + limit;
  while (Date.now() < expires) {
    if (fixtureFailure) throw fixtureFailure;
    assert.ok(!gateway || (gateway.exitCode === null && gateway.signalCode === null), "The isolated Gateway stopped early");
    const value = await check();
    if (value) return value;
    await delay(150);
  }
  throw new Error("Timed out waiting for " + description);
}

async function rpcFrame(method, params, target = page) {
  return target.evaluate(({ method, params }) => new Promise((resolve, reject) => {
    const socket = window.automationFixtureSocket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      reject(new Error("No authenticated fixture browser socket"));
      return;
    }
    const id = crypto.randomUUID();
    function cleanup() {
      clearTimeout(timeout);
      socket.removeEventListener("message", received);
      socket.removeEventListener("close", closed);
    }
    function received({ data }) {
      if (typeof data !== "string") return;
      const frame = JSON.parse(data);
      if (frame.type !== "res" || frame.id !== id) return;
      cleanup();
      resolve(frame);
    }
    function closed() {
      cleanup();
      reject(new Error("Fixture browser disconnected while waiting for " + method));
    }
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out while waiting for " + method));
    }, 30_000);
    socket.addEventListener("message", received);
    socket.addEventListener("close", closed);
    socket.send(JSON.stringify({ type: "req", id, method, params }));
  }), { method, params });
}

async function call(method, params, target = page) {
  const frame = await rpcFrame(method, params, target);
  assert.ok(frame.ok, `${method} failed ${JSON.stringify(frame.error)}`);
  return frame.payload;
}

try {
  await Promise.all([state, workspace].map((directory) => fs.mkdir(directory, { mode: 0o700 })));
  const installedUi = path.join(release, "control-ui");
  await fs.cp(installedUi, uiRoot, { recursive: true });
  for (const file of ["chainchat/index.js", "chainchat/skill/proof-of-interaction/SKILL.md", "chainchat/skill/proof-of-interaction/timechain.py"]) {
    assert.match(manifest.files[file], /^[a-f0-9]{64}$/u);
    assert.equal(hash(await fs.readFile(path.join(release, file))), manifest.files[file]);
  }
  await once(provider.listen(0, "127.0.0.1"), "listening");
  const claim = createTcpServer().listen(0, "127.0.0.1");
  await once(claim, "listening");
  const port = claim.address().port;
  await new Promise((resolve, reject) => claim.close((error) => (error ? reject(error) : resolve())));
  const origin = "http://127.0.0.1:" + port;
  const config = {
    gateway: { mode: "local", bind: "loopback", port, auth: { mode: "token", token: gatewayToken }, controlUi: { root: uiRoot } },
    discovery: { mdns: { mode: "off" } }, update: { checkOnStart: false }, telemetry: { enabled: false },
    cron: { enabled: false },
    agents: { ownership: "explicit", defaults: {
      model: { primary: "fixture/" + model, fallbacks: [] }, skipBootstrap: true, utilityModel: "", systemAgent: { agentId },
    }, entries: { [agentId]: { workspace } } },
    plugins: { allow: ["chainchat", "openai"], slots: { memory: "none" }, load: { paths: [path.join(release, "chainchat")] }, entries: {
      chainchat: { enabled: true, hooks: { allowPromptModification: true, allowConversationAccess: true }, config: { pythonBin: python } },
    } },
    models: { mode: "replace", catalogRefresh: { enabled: false }, providers: { fixture: {
      api: "openai-completions", apiKey: modelToken, baseUrl: "http://127.0.0.1:" + provider.address().port + "/v1",
      request: { allowPrivateNetwork: true }, models: [{ id: model, name: model, input: ["text"], contextWindow: 65_536, maxTokens: 4096, reasoning: true }],
    } } },
    skills: { load: { watch: false } },
    tools: { profile: "minimal", deny: ["*"], codeMode: false, toolSearch: false },
  };
  await fs.writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  const index = await fs.readFile(path.join(installedUi, "index.html"), "utf8");
  assert.equal(hash(index), manifest.files["control-ui/index.html"]);
  const appModule = /<script[^>]+src="\.?\/(assets\/[^"/]+\.js)"/u.exec(index)?.[1];
  assert.ok(appModule);
  const uiHash = hash(await fs.readFile(path.join(installedUi, appModule)));
  assert.equal(uiHash, manifest.files["control-ui/" + appModule]);
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(?:SystemRoot|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT|LANG|LC_ALL)$/iu.test(name))),
    PATH: [path.dirname(process.execPath), path.dirname(python), ...(windows ? [path.join(process.env.SystemRoot, "System32")] : ["/usr/bin", "/bin"])].join(path.delimiter),
    OPENCLAW_HOME: sandbox, OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: configPath, OPENCLAW_NO_RESPAWN: "1",
    USERPROFILE: sandbox, HOME: sandbox, APPDATA: sandbox, LOCALAPPDATA: sandbox, TEMP: sandbox, TMP: sandbox, TMPDIR: sandbox,
  };

  stage = "start exact installed Gateway and pair browser";
  gateway = spawn(process.execPath, [cli, "gateway", "run"], { cwd: sandbox, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  gateway.on("error", (error) => { fixtureFailure ??= error; });
  for (const stream of [gateway.stdout, gateway.stderr]) {
    stream.on("data", (chunk) => { logs = (logs + chunk.toString("utf8")).slice(-20_000); });
  }
  await waitFor(() => fetch(origin + "/readyz", { redirect: "error", signal: AbortSignal.timeout(800) }).then((value) => value.ok, () => false), "the isolated Gateway", 210_000);
  const entry = await fetch(origin + "/" + appModule, { redirect: "error", signal: AbortSignal.timeout(20_000) });
  assert.equal(entry.status, 200);
  assert.equal(hash(Buffer.from(await entry.arrayBuffer())), uiHash);
  browser = await chromium.launch({ executablePath: chrome, headless: true, timeout: 30_000,
    args: ["--disable-background-networking"] });
  const navigation = new WeakMap();
  const browserScripts = new Map();
  const pendingScriptChecks = new Set();
  async function createContext() {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: "block", locale: "en-US", colorScheme: "dark" });
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (request.resourceType() !== "script" || !url.pathname.startsWith("/assets/")) return route.continue();
      pendingScriptChecks.add(route);
      let response;
      try {
        assert.equal(request.method(), "GET");
        assert.match(url.pathname, /^\/assets\/[\w.-]+\.js$/u);
        const file = "control-ui" + url.pathname;
        assert.ok(Object.hasOwn(manifest.files, file), "The browser requested an undeclared Control UI script");
        response = await route.fetch({ maxRedirects: 0, timeout: 20_000 });
        assert.equal(response.status(), 200);
        const body = await response.body();
        const digest = hash(body);
        assert.equal(digest, manifest.files[file], `Installed browser script differs from its manifest: ${file}`);
        // Pass the bytes just verified to the browser before it can navigate away.
        const headers = response.headers();
        delete headers["content-encoding"];
        delete headers["content-length"];
        delete headers["transfer-encoding"];
        await route.fulfill({ status: 200, headers, body });
        browserScripts.set(file, digest);
      } catch (error) {
        fixtureFailure ??= error;
        await route.abort().catch(() => {});
      } finally {
        await response?.dispose().catch(() => {});
        pendingScriptChecks.delete(route);
      }
    });
    await context.addInitScript(({ host }) => {
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = class extends NativeWebSocket {
        constructor(...args) {
          if (new URL(args[0], location.href).host !== host) throw new Error("Fixture WebSocket must stay local");
          super(...args);
          window.automationFixtureSocket = this;
        }
      };
    }, { host: new URL(origin).host });
    return context;
  }
  async function gotoRoute(target, route) {
    const state = navigation.get(target);
    const previous = state.accepted;
    await target.goto(new URL(route, origin).href);
    await waitFor(() => state.accepted > previous && state.active.size > 0,
      "a fresh authenticated browser Gateway connection", 45_000);
    await waitFor(() => pendingScriptChecks.size === 0, "the requested browser scripts", 25_000);
  }
  async function createPage(context, route) {
    const tab = await context.newPage();
    const state = { accepted: 0, active: new Set() };
    navigation.set(tab, state);
    tab.setDefaultTimeout(22_000);
    tab.on("pageerror", (error) => browserErrors.push(redact(error.message)));
    tab.on("websocket", (socket) => {
      const endpoint = new URL(socket.url());
      if (endpoint.protocol !== "ws:" || endpoint.host !== new URL(origin).host) {
        fixtureFailure ??= new Error("The shortcut browser opened an unexpected Gateway socket");
        return;
      }
      const pendingConnects = new Set();
      socket.on("framesent", ({ payload }) => {
        const frame = JSON.parse(String(payload));
        if (frame.type === "req" && frame.method === "connect") pendingConnects.add(frame.id);
        if (frame.type === "req" && frame.method === "chat.send") {
          sentChatRequests.push({ message: frame.params?.message, sessionKey: frame.params?.sessionKey });
        }
      });
      socket.on("framereceived", ({ payload }) => {
        const frame = JSON.parse(String(payload));
        if (frame.type === "res" && pendingConnects.delete(frame.id) &&
            frame.ok && frame.payload?.type === "hello-ok") {
          state.accepted++;
          state.active.add(socket);
        }
      });
      socket.on("close", () => state.active.delete(socket));
    });
    // Native dashboard setup codes are consumed when the first tab pairs.
    const { stdout } = await promisify(execFile)(process.execPath, [cli, "dashboard", "--json"], { env, cwd: sandbox, timeout: 90_000, windowsHide: true });
    const handoff = JSON.parse(stdout);
    assert.equal(handoff.ok, true);
    assert.equal(new URL(handoff.browserUrl).origin, origin);
    await gotoRoute(tab, handoff.browserUrl);
    await gotoRoute(tab, route);
    return tab;
  }

  stage = "open the genuine installed ability bar and current-session composer";
  const initialConfig = await fs.readFile(configPath);
  const context = await createContext();
  page = await createPage(context, "/new");
  const created = await call("sessions.create", { agentId, key: sessionKey, label: "Keyboard shortcut proof", model: modelRef });
  assert.equal(created.key, sessionKey);
  await gotoRoute(page, `/chat/${agentId}/shortcut-check`);
  const recall = page.getByRole("group", { name: "Proof of Interaction abilities" }).getByRole("button", { name: "Recall", exact: true });
  await recall.waitFor();
  assert.equal(await recall.getAttribute("aria-keyshortcuts"), "Alt+1");
  await recall.and(page.locator("button:enabled")).waitFor({ timeout: 25_000 });
  const composer = page.locator(".agent-chat__composer-combobox textarea");
  await composer.fill("Keep this unsent fixture draft.");
  const sendKey = (init) => composer.evaluate((element, options) => {
    if (element.ownerDocument.activeElement !== element) throw new Error("The native composer is not focused");
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...options });
    const allowed = element.dispatchEvent(event);
    return { canceled: event.defaultPrevented, allowed };
  }, init);

  stage = "verify CTRL, META and a non-number key leave native behavior alone";
  const controlChord = await sendKey({ key: "¡", code: "Digit1", altKey: true, ctrlKey: true });
  assert.deepEqual(controlChord, { canceled: false, allowed: true });
  const metaChord = await sendKey({ key: "¡", code: "Digit1", altKey: true, metaKey: true });
  assert.deepEqual(metaChord, { canceled: false, allowed: true });
  const unrelated = await sendKey({ key: "=", code: "Equal", altKey: true });
  assert.deepEqual(unrelated, { canceled: false, allowed: true });
  assert.equal(sentChatRequests.length, 0);
  assert.equal(modelCompletionRequests, 0);

  stage = "exercise the simulated macOS Option+number event in the packaged UI";
  const optionGlyph = await sendKey({ key: "¡", code: "Digit1", altKey: true });
  assert.deepEqual(optionGlyph, { canceled: true, allowed: false });
  await waitFor(() => sentChatRequests.length === 1, "one normal chat.send from the simulated Option shortcut", 12_000);
  const expectedPrompt = "Use Proof of Interaction’s recall ladder for the current task. Retrieve the relevant Timechain evidence, cite the rings that support your answer, and state any gaps.";
  assert.deepEqual(sentChatRequests, [{ message: expectedPrompt, sessionKey }]);
  assert.equal(await composer.inputValue(), "Keep this unsent fixture draft.");
  assert.deepEqual(await fs.readFile(configPath), initialConfig);
  // Lazy split names and membership can change. Check the manifest against the actual
  // script responses used for this browser turn, with Recall remaining the route witness.
  if (fixtureFailure) throw fixtureFailure;
  assert.ok(browserScripts.has("control-ui/" + appModule), "The browser must load the installed entry script");
  const verifiedScripts = [...browserScripts].sort(([left], [right]) => left.localeCompare(right));
  assert.deepEqual(browserErrors, []);
  proof = {
    release: manifest.version, source: manifest.source, uiHash, skillRevision,
    verifiedBrowserScripts: verifiedScripts.length, browserScriptGraphSha256: hash(JSON.stringify(verifiedScripts)),
    platform: process.platform, arch: process.arch, gatewayPid: gateway.pid, advertisedShortcut: "Alt+1",
    simulatedOptionGlyphSentExactlyOneNativeChatRequest: true, browserDefaultCanceled: true, ctrlAndMetaChordsIgnored: true,
    unrelatedKeyIgnored: true, draftPreserved: true, gatewayConfigUnchanged: true,
    loopbackProviderRequestsObservedBeforeCleanup: modelCompletionRequests, browserErrors: browserErrors.length,
  };
} catch (error) {
  console.error(redact("Installed shortcut fixture failed at " + stage + "\n" + (fixtureFailure?.stack ?? error.stack ?? error)));
  if (logs) console.error(redact(logs.slice(-6000)));
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  try {
    await browser?.close();
  } finally {
    if (gateway?.exitCode === null && gateway?.signalCode === null) {
      const stopped = once(gateway, "exit");
      gateway.kill();
      const cancel = new AbortController();
      try {
        await Promise.race([stopped, delay(15_000, undefined, { signal: cancel.signal }).then(() => { throw new Error("The test Gateway did not exit."); })]);
      } finally {
        cancel.abort();
      }
    }
    if (provider.listening) await new Promise((resolve) => { provider.close(resolve); provider.closeAllConnections(); });
    assert.equal(await fs.realpath(sandbox), sandbox);
    assert.ok(path.dirname(sandbox) === tmp && path.basename(sandbox).startsWith("cc-native-ability-shortcut-proof-"));
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 3 });
    console.log("The disposable shortcut browser, Gateway and loopback sentinel stopped. The test profile was removed.");
    if (proof) console.log(JSON.stringify({ ...proof, testProfileRemoved: true }));
  }
}
