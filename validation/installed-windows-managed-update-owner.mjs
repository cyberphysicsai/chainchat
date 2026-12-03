import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

assert.equal(process.platform, "win32");
assert.equal(process.argv.length, 5, "Provide installed release, Playwright Core, and Chromium paths");
const [release, playwright, chrome] = await Promise.all(process.argv.slice(2).map((file) => fs.realpath(file)));
const root = await fs.realpath(process.env.CHAINCHAT_QUALIFICATION_SCRATCH);
assert.equal(path.resolve(release, "..", ".."), root);
assert.equal(path.basename(root), "native");
assert.ok(path.basename(path.dirname(root)).startsWith("cc-combined-browser-install-"));
const state = path.join(root, "state");
const manifestPath = path.join(release, "release-manifest.json");
const configPath = path.join(state, "openclaw.json");
const ownerPath = path.join(root, "update-control", "owner.json");
const manifestBytes = await fs.readFile(manifestPath);
const manifest = JSON.parse(manifestBytes);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const json = async (file) => JSON.parse(await fs.readFile(file, "utf8"));
const source = "2673e05884b414e26b7fa37e7466c235c3e90192";
assert.equal(manifest.source, source);
assert.ok(manifest.forkRuntime);
assert.equal((await json(path.join(release, "node_modules/openclaw/dist/build-info.json"))).commit, source);
assert.equal(await fs.realpath(process.execPath), await fs.realpath(path.join(release, "node/node.exe")));
for (const file of ["launcher.py", "bootstrap/gateway_handoff.mjs", "bootstrap/stage_update.py", "chainchat/index.js", "control-ui/index.html"]) {
  assert.equal(hash(await fs.readFile(path.join(release, file))), manifest.files[file]);
}
const { chromium } = await import(pathToFileURL(path.join(playwright, "index.mjs")).href);
const python = path.join(release, "python/python.exe");
const launcher = path.join(release, "launcher.py");
const ui = path.join(release, "control-ui");
const exec = promisify(execFile);
const childEnv = {
  ...process.env,
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: configPath,
  CHAINCHAT_RELEASE: manifest.version,
  CHAINCHAT_PLUGIN_DIR: path.join(release, "chainchat"),
  CHAINCHAT_PYTHON: python,
  CHAINCHAT_UI_DIR: ui,
  PATH: [path.dirname(process.execPath), path.dirname(python), path.join(process.env.SystemRoot, "System32")].join(path.delimiter),
};
let supervisor, browser, gatewayPid;
let stage = "prepare the owned installation profile";
const token = randomUUID();
const attemptedWrites = [], requests = new Map(), responses = [], errors = [], external = [];
let downloads = 0;

async function until(check, message, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(120);
  }
  throw new Error("Timed out waiting for " + message);
}

async function terminateSupervisor() {
  if (!supervisor || supervisor.exitCode !== null || supervisor.signalCode !== null) return;
  if (gatewayPid) {
    try {
      const handoff = await exec(process.execPath, [path.join(release, "bootstrap/gateway_handoff.mjs"), String(gatewayPid)], {
        cwd: state, env: childEnv, windowsHide: true, timeout: 55_000,
      });
      const result = JSON.parse(handoff.stdout);
      assert.equal(result.status, "committed");
      assert.equal(result.pid, gatewayPid);
      await until(() => supervisor.exitCode !== null, "supervisor exit after managed Gateway retirement", 60_000);
      assert.equal(supervisor.exitCode, 0);
      await assert.rejects(fs.access(ownerPath), { code: "ENOENT" });
      return;
    } catch {
      // The verified proof below requires graceful cleanup. Contain a failed fixture as well.
    }
  }
  if (supervisor.exitCode === null && supervisor.signalCode === null) {
    const taskkill = path.join(process.env.SystemRoot, "System32/taskkill.exe");
    await exec(taskkill, ["/PID", String(supervisor.pid), "/T", "/F"], { windowsHide: true, timeout: 20_000 });
    await until(() => supervisor.exitCode !== null || supervisor.signalCode !== null, "fixture process tree cleanup", 15_000);
  }
  throw new Error("The packaged supervisor did not retire its fixture Gateway cleanly");
}

try {
  const pointerPath = path.join(root, "current");
  const pointer = await fs.readFile(pointerPath);
  assert.equal(pointer.toString("utf8").trim(), manifest.version);
  assert.deepEqual(await fs.readdir(path.join(root, "releases")), [manifest.version]);
  await fs.mkdir(state, { recursive: true });
  await assert.rejects(fs.access(configPath), { code: "ENOENT" });
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  const origin = "http://127.0.0.1:" + port;
  const config = Buffer.from(JSON.stringify({
    gateway: { mode: "local", bind: "loopback", port, auth: { mode: "token", token }, controlUi: { root: ui } },
    update: { checkOnStart: false, auto: { enabled: false } }, discovery: { mdns: { mode: "off" } },
    telemetry: { enabled: false }, cron: { enabled: false }, models: { mode: "replace", catalogRefresh: { enabled: false } },
    plugins: { allow: ["chainchat"], slots: { memory: "none" }, load: { paths: [path.join(release, "chainchat")] },
      entries: { chainchat: { enabled: true, config: { pythonBin: python },
        hooks: { allowPromptModification: true, allowConversationAccess: true } } } },
  }));
  await fs.writeFile(configPath, config, { flag: "wx" });

  stage = "start the packaged supervisor and read its owned Gateway receipt";
  supervisor = spawn(python, ["-I", "-B", launcher, "--root", root, "--supervise-gateway", manifest.version], {
    cwd: root, env: childEnv, windowsHide: true, stdio: ["ignore", "ignore", "ignore"],
  });
  let supervisorStartError;
  supervisor.on("error", (error) => { supervisorStartError = error; });
  const owner = await until(async () => {
    if (supervisorStartError) throw supervisorStartError;
    assert.equal(supervisor.exitCode, null, "The packaged supervisor exited before creating its owner record");
    return json(ownerPath).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
  }, "the packaged supervisor owner after PoI readiness", 200_000);
  assert.equal(owner.schemaVersion, 1);
  assert.equal(owner.release, manifest.version);
  assert.match(owner.supervisorId, /^[0-9a-f-]{36}$/u);
  assert.ok(Number.isSafeInteger(owner.gatewayPid) && owner.gatewayPid > 0);
  gatewayPid = owner.gatewayPid;
  const ownerBytes = await fs.readFile(ownerPath);
  assert.notEqual(gatewayPid, supervisor.pid);
  const index = await fs.readFile(path.join(ui, "index.html"), "utf8");
  const uiEntry = /<script[^>]+src="\.?\/(assets\/[^"/]+\.js)"/u.exec(index)?.[1];
  assert.ok(uiEntry);
  const served = await fetch(origin + "/" + uiEntry, { redirect: "error", signal: AbortSignal.timeout(15_000) });
  assert.equal(served.status, 200);
  assert.equal(hash(Buffer.from(await served.arrayBuffer())), manifest.files["control-ui/" + uiEntry]);

  const { stdout } = await exec(python, ["-I", "-B", launcher, "--root", root, "--", "dashboard", "--json"],
    { cwd: root, env: childEnv, windowsHide: true, timeout: 50_000 });
  const dashboard = JSON.parse(stdout);
  assert.equal(new URL(dashboard.browserUrl).origin, origin);
  browser = await chromium.launch({ executablePath: chrome, headless: true, args: ["--disable-background-networking", "--no-proxy-server"] });
  const context = await browser.newContext({ locale: "en-US", serviceWorkers: "block", acceptDownloads: false });
  await context.route("**/*", (route) => {
    if (new URL(route.request().url()).origin === origin && route.request().method() === "GET") return route.continue();
    external.push(route.request().method());
    return route.abort();
  });
  const readMethods = new Set(["chainchat.update.check", "chainchat.update.status", "update.status", "update.runs.get", "system.info"]);
  await context.routeWebSocket("**/*", (socket) => {
    if (new URL(socket.url()).origin !== `ws://127.0.0.1:${port}`) {
      external.push("WebSocket");
      socket.close({ code: 1008, reason: "Fixture uses its own local Gateway" });
      return;
    }
    const upstream = socket.connectToServer();
    socket.onMessage((payload) => {
      const frame = JSON.parse(String(payload));
      if (frame.type === "req") {
        if (/^(?:(?:chainchat\.)?update\.|config\.(?:set|patch|apply))/u.test(frame.method) && !readMethods.has(frame.method)) {
          attemptedWrites.push(frame.method);
          socket.close({ code: 1008, reason: "Read-only managed update qualification" });
          return;
        }
        if (readMethods.has(frame.method) || frame.method === "connect") requests.set(frame.id, frame.method);
      }
      upstream.send(payload);
    });
    upstream.onMessage((payload) => {
      const frame = JSON.parse(String(payload));
      if (frame.type === "res" && requests.has(frame.id)) responses.push({ method: requests.get(frame.id), frame });
      socket.send(payload);
    });
  });
  await context.addInitScript(() => {
    const NativeSocket = window.WebSocket;
    window.WebSocket = class extends NativeSocket {
      constructor(...args) {
        super(...args);
        window.qualificationGateway = this;
      }
    };
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("download", () => { downloads += 1; });
  const hellos = () => responses.filter(({ method, frame }) =>
    method === "connect" && frame.ok && frame.payload?.type === "hello-ok");
  await page.goto(dashboard.browserUrl);
  await until(() => hellos().length > 0, "authenticated dashboard Gateway socket", 60_000);
  const initialHelloCount = hellos().length;
  await page.goto(origin + "/settings/updates");
  await until(() => hellos().length > initialHelloCount, "authenticated Updates Gateway socket", 60_000);
  const activeHello = hellos().at(-1).frame.payload;
  for (const method of ["check", "stage", "apply", "status"]) assert.ok(activeHello.features.methods.includes("chainchat.update." + method));

  await page.evaluate(() => window.qualificationGateway.send(JSON.stringify({ type: "req", id: crypto.randomUUID(), method: "system.info", params: {} })));
  const identity = await until(() => responses.findLast((entry) => entry.method === "system.info" && entry.frame.ok), "the actual owned Gateway identity", 15_000);
  assert.equal(identity.frame.payload.pid, gatewayPid);

  stage = "check official release metadata and cancel only an offered confirmation";
  const check = page.getByRole("button", { name: "Check for ChainChat updates", exact: true });
  await check.and(page.locator("button:enabled")).waitFor({ timeout: 25_000 });
  await check.click();
  const outcome = await until(() => responses.find((entry) => entry.method === "chainchat.update.check"), "the managed read-only check receipt", 20_000);
  assert.ok(outcome.frame.ok, "The official metadata check did not return a usable receipt");
  const offer = outcome.frame.payload;
  assert.equal(offer.current, manifest.version);
  let confirmation = "pending-no-eligible-offer";
  if (offer.status === "available" && offer.available && !offer.staged && typeof offer.commitment === "string") {
    await page.getByRole("button", { name: "Prepare update…", exact: true }).click();
    const prompt = page.getByRole("dialog", { name: `Prepare ChainChat ${offer.latest}?` });
    await prompt.getByRole("button", { name: "Cancel", exact: true }).click();
    await prompt.waitFor({ state: "hidden" });
    confirmation = "cancelled-without-dispatch";
  }
  assert.equal([...requests.values()].filter((value) => value === "chainchat.update.check").length, 1);
  assert.deepEqual(attemptedWrites, []);
  assert.deepEqual(external, []);
  assert.deepEqual(errors, []);
  assert.equal(downloads, 0);
  assert.deepEqual(await fs.readFile(ownerPath), ownerBytes);
  assert.deepEqual(await fs.readFile(pointerPath), pointer);
  assert.deepEqual(await fs.readFile(configPath), config);
  assert.deepEqual(await fs.readFile(manifestPath), manifestBytes);
  assert.deepEqual(await fs.readdir(path.join(root, "update-control")), ["owner.json"]);
  console.log(JSON.stringify({ source, release: manifest.version, managedOwnerAndGatewayIdentity: true,
    managedReadOnlyCheck: offer.status, confirmation, noUpdateDispatched: true, selectedReleasePreserved: true }));
} catch (error) {
  console.error(String(error.stack ?? error).replaceAll(token, "[fixture token]"));
  console.error("Managed qualification stopped at " + stage);
  process.exitCode = 1;
} finally {
  try { await browser?.close(); } finally { await terminateSupervisor(); }
  console.log(JSON.stringify({ managedOwnerCleanup: true }));
}
