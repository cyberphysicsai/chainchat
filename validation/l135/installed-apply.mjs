import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const source = "61e1e2f259fd7c00ff0bb1c0f7040308303f6b52";
const previous = "2.0.3";
const successor = "2.0.4";
const skill = "7fb41d7087aacc23e390441458e680d63c27d15a";
const settingsAsset = "control-ui/assets/updates-page-iVAcH_ZM.js";
const settingsDigest = "2fc5cc49c8c94916c40ed52238a8ab98b110b000f895a2c6346c89e0c3e6c16d";
const handoffModule = "node_modules/openclaw/dist/control-ui-handoff-BhhE2JMV.mjs";
const handoffDigest = "89d8971f5b8abd792f47549e95a656f338008135f1eeeed563a93b480961f24a";
const hash = (value) => createHash("sha256").update(value).digest("hex");
const readJson = async (name) => JSON.parse(await fs.readFile(name, "utf8"));
const fileHash = async (name) => hash(await fs.readFile(name));
const exec = promisify(execFile);

class FixtureTimeout extends Error {}

async function waitFor(check, stage, timeout = 90_000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const value = await check();
    if (value) return value;
    await sleep(140);
  }
  throw new FixtureTimeout("Timed out waiting for " + stage);
}

async function withDeadline(task, timeout) {
  const timer = new AbortController();
  try {
    return await Promise.race([task, sleep(timeout, undefined, { signal: timer.signal }).then(() => {
      throw new FixtureTimeout();
    })]);
  } finally {
    timer.abort();
  }
}

function errorCategory(error) {
  if (error instanceof FixtureTimeout || error?.name === "TimeoutError" || error?.killed === true) return "timeout";
  if (error?.code === "ERR_ASSERTION") return "assertion";
  if (error instanceof SyntaxError) return "invalid-json";
  if (error?.code === "ENOENT") return "missing-input";
  if (typeof error?.code === "number") return "child-exit";
  return "unclassified";
}

let browser, page, result;
let stage = "driver-input";
const external = [], sockets = [], apply = [], reads = [], status = [], offers = [], errors = [];
let malformedFrames = 0, checks = 0, rejectedRpcs = 0;
function begin(next) {
  stage = next;
  console.error(JSON.stringify({ event: "driver-stage", stage }));
}

function decodeFrame(payload) {
  if (typeof payload !== "string") return undefined;
  try {
    return JSON.parse(payload);
  } catch {
    malformedFrames++;
    return undefined;
  }
}

async function diagnostic(error) {
  const cap = (value) => Math.min(value, 99);
  const signal = {
    sockets: cap(sockets.length), authenticated: cap(sockets.filter((socket) => socket.authenticated).length),
    closed: cap(sockets.filter((socket) => socket.closed).length), applies: cap(apply.length),
    checks: cap(checks), rejectedRpcs: cap(rejectedRpcs), offers: cap(offers.length),
    statusReads: cap(reads.length), statusReplies: cap(status.length),
    readyReplies: cap(status.filter(({ receipt }) => receipt?.status === "ready").length),
    pageErrors: cap(errors.length), blockedRequests: cap(external.length), malformedFrames: cap(malformedFrames),
  };
  let display;
  if (page) {
    display = await withDeadline(Promise.resolve().then(() => page.evaluate(() => {
      const snapshot = window.openclawControlUi?.snapshot;
      const view = typeof snapshot === "function" ? window.openclawControlUi.snapshot() : undefined;
      return { snapshotExposed: typeof snapshot === "function", connected: view?.gatewayPhase === "connected",
        routeReady: view?.routeReady === true, updatesRoute: window.location.pathname === "/settings/updates" };
    })), 1_200).catch(() => undefined);
  }
  console.error(JSON.stringify({ event: "driver-failed", stage, reason: errorCategory(error), signal, ...(display ? { display } : {}) }));
}

try {
  begin("driver-input");
  assert.equal(process.platform, "win32");
  assert.equal(process.argv.length, 5);
  const [root, playwright, chrome] = await Promise.all(process.argv.slice(2).map((name) => fs.realpath(name)));
  assert.equal(path.basename(root), "native");
  assert.match(path.basename(path.dirname(root)), /^cc-l135-[\w-]+$/u);
  const release = (version) => path.join(root, "releases", version);
  const state = path.join(root, "state");
  const control = path.join(root, "update-control");
  const current = path.join(root, "current");
  const configPath = path.join(state, "openclaw.json");
  const stagedPath = path.join(root, "staged-updates", previous + "-to-" + successor + ".json");
  const selected = async () => (await fs.readFile(current, "utf8")).trim();
  assert.equal(await fs.realpath(process.execPath), path.join(release(previous), "node/node.exe"));
  assert.equal(await fs.realpath(state), state);
  assert.equal(await fs.realpath(configPath), configPath);
  assert.equal(process.env.OPENCLAW_STATE_DIR, state);
  assert.equal(process.env.OPENCLAW_CONFIG_PATH, configPath);
  assert.equal(process.env.OPENCLAW_PROFILE, "chainchat-native");
  assert.equal(process.env.CHAINCHAT_RELEASE, previous);

  async function launcher(version, command) {
    const folder = release(version);
    const result = await exec(path.join(folder, "python/python.exe"), [
      "-I", "-B", path.join(folder, "launcher.py"), "--root", root, "--", ...command,
    ], { env: process.env, cwd: root, windowsHide: true, timeout: 50_000 });
    return JSON.parse(result.stdout);
  }

  async function owner(version) {
    const receipt = await readJson(path.join(control, "owner.json")).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (receipt?.release !== version) return null;
    assert.equal(receipt.schemaVersion, 1);
    assert.ok(Number.isSafeInteger(receipt.gatewayPid) && receipt.gatewayPid > 0);
    assert.match(receipt.supervisorId, /^[0-9a-f-]{36}$/u);
    return receipt;
  }

  begin("installed-manifests");
  assert.equal(await selected(), previous);
  const oldManifestPath = path.join(release(previous), "release-manifest.json");
  const successorManifestPath = path.join(release(successor), "release-manifest.json");
  assert.equal(await fileHash(oldManifestPath), "897f25269ecc218ca96d61659971544b1b1a4b9262b4e4dd1b6cbab21000e130");
  assert.equal(await fileHash(successorManifestPath), "70b5f28bd494639aa95f0c824e324f39dddb4b93a20bed3b3ec2a844b218a5a3");
  const [oldManifest, successorManifest] = await Promise.all([oldManifestPath, successorManifestPath].map(readJson));
  for (const [version, manifest] of [[previous, oldManifest], [successor, successorManifest]]) {
    assert.equal(manifest.source, source);
    assert.equal(manifest.version, version);
    assert.equal(manifest.files[settingsAsset], settingsDigest);
    assert.equal((await readJson(path.join(release(version), "node_modules/openclaw/dist/build-info.json"))).commit, source);
  }
  assert.deepEqual(oldManifest.forkRuntime, successorManifest.forkRuntime);
  const config = await readJson(configPath);
  assert.equal(config.gateway.bind, "loopback");
  assert.equal(config.gateway.auth.mode, "token");
  assert.ok(!config.gateway.controlUi?.basePath && !config.gateway.tls?.enabled);
  assert.ok(Number.isInteger(config.gateway.port) && config.gateway.port > 1024 && config.gateway.port < 65536);
  const origin = "http://127.0.0.1:" + config.gateway.port;
  const wsOrigin = "ws://127.0.0.1:" + config.gateway.port;
  const configHash = await fileHash(configPath);
  const checkedUi = async () => {
    const res = await fetch(origin + "/" + settingsAsset.replace(/^control-ui\//u, ""), {
      redirect: "error", signal: AbortSignal.timeout(15_000),
    });
    assert.equal(res.status, 200);
    assert.equal(hash(Buffer.from(await res.arrayBuffer())), settingsDigest);
  };
  const stagedSha = await fileHash(stagedPath);
  const staged = await readJson(stagedPath);
  assert.equal(staged.installedManifestSha256, await fileHash(successorManifestPath));

  begin("predecessor-owner");
  const before = await owner(previous);
  assert.ok(before, "The owned predecessor did not become ready");
  begin("predecessor-asset");
  await checkedUi();
  begin("dashboard-handoff");
  const installedHandoff = path.join(release(previous), handoffModule);
  assert.equal(await fs.realpath(installedHandoff), installedHandoff);
  assert.equal(await fileHash(installedHandoff), handoffDigest);
  // This is the exact issuer called by dashboard. The supervisor receipt and served asset
  // already verified readiness, so there is no need to inspect Windows background services.
  const { n: issueControlUiBrowserHandoff } = await import(pathToFileURL(installedHandoff).href);
  assert.equal(typeof issueControlUiBrowserHandoff, "function");
  const handoff = await withDeadline(issueControlUiBrowserHandoff({ httpUrl: `${origin}/`, wsUrl: wsOrigin }), 25_000);
  const browserUrl = new URL(handoff.browserUrl);
  const fragment = new URLSearchParams(browserUrl.hash.slice(1));
  assert.equal(browserUrl.origin, origin);
  assert.equal(browserUrl.pathname, "/");
  assert.ok(!browserUrl.username && !browserUrl.password && !browserUrl.search);
  assert.ok(fragment.size === 3 && Boolean(fragment.get("bootstrapToken")));
  assert.equal(fragment.get("bootstrapProfile"), "owner");
  assert.equal(fragment.get("gatewayUrl"), wsOrigin);
  assert.ok(Number.isSafeInteger(handoff.expiresAtMs) && handoff.expiresAtMs > Date.now());
  assert.deepEqual(await owner(previous), before);
  begin("browser-launch");
  const { chromium } = await import(pathToFileURL(path.join(playwright, "index.mjs")).href);
  browser = await chromium.launch({ executablePath: chrome, headless: true, timeout: 25_000,
    args: ["--disable-background-networking", "--no-proxy-server"] });
  begin("browser-guard");
  const context = await browser.newContext({ locale: "en-US", serviceWorkers: "block", acceptDownloads: false });
  await context.route("**/*", (route) => {
    if (new URL(route.request().url()).origin === origin && route.request().method() === "GET") return route.continue();
    external.push("http");
    return route.abort();
  });
  await context.routeWebSocket("**/*", (socket) => {
    if (new URL(socket.url()).origin !== wsOrigin) {
      external.push("websocket");
      return socket.close();
    }
    const upstream = socket.connectToServer();
    const id = sockets.length;
    const pending = new Map();
    const record = { closed: false, authenticated: false, identities: new Map() };
    sockets.push(record);
    const forwardClose = (peer) => (code, reason) => {
      if (record.closed) return;
      record.closed = true;
      return peer.close({ code, reason });
    };
    socket.onClose(forwardClose(upstream));
    upstream.onClose(forwardClose(socket));
    socket.onMessage((payload) => {
      const frame = decodeFrame(payload);
      if (frame?.type === "req") {
        const method = frame.method;
        if (method === "chainchat.update.apply") apply.push({ socket: id, params: frame.params });
        if (method === "chainchat.update.check") checks++;
        if (method === "chainchat.update.status") reads.push({ socket: id, operation: frame.params?.operationId });
        if (["connect", "system.info", "chainchat.update.check", "chainchat.update.status"].includes(method)) pending.set(frame.id, method);
      }
      upstream.send(payload);
    });
    upstream.onMessage((payload) => {
      const frame = decodeFrame(payload);
      if (frame?.type === "res" && pending.has(frame.id)) {
        const method = pending.get(frame.id);
        pending.delete(frame.id);
        if (!frame.ok) {
          rejectedRpcs++;
        } else {
          if (method === "connect" && frame.payload?.type === "hello-ok") {
            const { auth, server, features } = frame.payload;
            record.authenticated = true;
            record.admin = auth?.role === "operator" && auth.scopes?.includes("operator.admin");
            record.authMethod = auth?.method;
            record.bootId = server?.bootId;
            record.applyAdvertised = features?.methods?.includes("chainchat.update.apply");
          }
          if (method === "system.info") record.identities.set(frame.id, { pid: frame.payload?.pid });
          if (method === "chainchat.update.check") offers.push(frame.payload);
          if (method === "chainchat.update.status") status.push({ socket: id, receipt: frame.payload });
        }
      }
      socket.send(payload);
    });
  });
  await context.addInitScript((host) => {
    const NativeSocket = window.WebSocket;
    window.WebSocket = class extends NativeSocket {
      constructor(...args) {
        super(...args);
        if (new URL(this.url).origin === host) window.qualificationGateway = this;
      }
    };
  }, wsOrigin);
  page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.on("pageerror", () => errors.push(true));
  const ownerSocket = (socket, method) => socket?.authenticated && socket.admin && socket.authMethod === method;
  const verifyBrowserOwner = async (socket, pid) => {
    const id = await page.evaluate(() => {
      const request = crypto.randomUUID();
      window.qualificationGateway.send(JSON.stringify({ type: "req", id: request, method: "system.info", params: {} }));
      return request;
    });
    const identity = await waitFor(() => socket.identities.get(id), "authenticated Gateway identity", 15_000);
    assert.equal(identity.pid, pid);
  };
  begin("dashboard-navigation");
  await page.goto(browserUrl.href);
  begin("dashboard-connection");
  const bootstrap = await waitFor(() => sockets.find((socket) => ownerSocket(socket, "bootstrap-token")), "one-time owner bootstrap", 55_000);
  assert.match(bootstrap.bootId, /^[A-Za-z0-9_-]{1,96}$/u);
  await waitFor(() => sockets.find((socket) => !socket.closed && ownerSocket(socket, "device-token")), "durable dashboard owner", 30_000);
  const dashboardSocketCount = sockets.length;
  begin("updates-navigation");
  await page.goto(origin + "/settings/updates");
  begin("updates-connection");
  const updatesSocket = await waitFor(() => sockets.slice(dashboardSocketCount).find((socket) =>
    !socket.closed && ownerSocket(socket, "device-token")), "authenticated Updates owner", 55_000);
  assert.equal(updatesSocket.bootId, bootstrap.bootId);
  assert.equal(updatesSocket.applyAdvertised, true);
  begin("predecessor-identity");
  await verifyBrowserOwner(updatesSocket, before.gatewayPid);

  begin("update-check");
  await page.getByRole("button", { name: "Check for ChainChat updates", exact: true }).click();
  begin("activation-offer");
  const button = page.getByRole("button", { name: "Restart to apply…", exact: true });
  await button.waitFor({ timeout: 35_000 });
  const offer = offers.at(-1);
  assert.ok(offer?.staged);
  assert.equal(offer.current, previous);
  assert.equal(offer.latest, successor);
  assert.equal(offer.activationCommitment, stagedSha);
  const dialog = page.getByRole("dialog").filter({ hasText: "Restart to apply ChainChat " + successor + "?" });
  begin("cancel-apply");
  await button.click();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(apply.length, 0);
  assert.equal(await selected(), previous);
  begin("confirm-apply");
  await button.click();
  await dialog.getByRole("button", { name: "Restart to apply", exact: true }).click();
  const action = await waitFor(() => apply[0], "exact Apply request", 20_000);
  const applyingSocket = sockets[action.socket];
  assert.ok(ownerSocket(applyingSocket, "device-token"));
  assert.equal(applyingSocket.bootId, updatesSocket.bootId);
  const operationId = action.params.operationId;
  assert.match(operationId, /^[a-f0-9-]{36}$/u);
  assert.deepEqual(action.params, { current: previous, version: successor, stagedReceiptSha256: stagedSha, operationId });

  begin("successor-owner");
  const after = await waitFor(() => owner(successor), "the successor Gateway owner", 190_000);
  assert.equal(after.supervisorId, before.supervisorId);
  assert.notEqual(after.gatewayPid, before.gatewayPid);
  begin("operation-reconnect");
  const replacementRead = await waitFor(() => applyingSocket.closed && reads.find((read) => {
    const socket = sockets[read.socket];
    return !socket.closed && socket.bootId !== applyingSocket.bootId &&
      read.operation === operationId && ownerSocket(socket, "device-token");
  }), "same operation read over a replacement owner connection", 110_000);
  const replacementSocket = sockets[replacementRead.socket];
  assert.match(replacementSocket.bootId, /^[A-Za-z0-9_-]{1,96}$/u);
  assert.notEqual(replacementSocket.bootId, updatesSocket.bootId);
  begin("successor-identity");
  await verifyBrowserOwner(replacementSocket, after.gatewayPid);
  begin("ready-display");
  await page.getByText("ChainChat " + successor + " is ready.", { exact: false }).waitFor({ timeout: 60_000 });
  await page.getByText("Running release " + successor + ".", { exact: false }).waitFor({ timeout: 15_000 });
  const durable = { operationId, current: previous, version: successor, status: "ready", selected: successor, running: successor };
  begin("durable-status");
  const accepted = status.find((entry) => {
    const socket = sockets[entry.socket];
    return socket.bootId === replacementSocket.bootId && ownerSocket(socket, "device-token") &&
      entry.receipt?.operationId === operationId && entry.receipt.status === "ready";
  });
  assert.deepEqual(accepted?.receipt, durable);
  assert.deepEqual(await readJson(path.join(control, "status.json")), { schemaVersion: 1, ...durable });
  assert.equal(apply.length, 1);
  assert.equal(await selected(), successor);
  const activation = await readJson(path.join(root, "activations", successor + ".json"));
  assert.equal(activation.stagedReceiptSha256, stagedSha);
  assert.equal(activation.installedManifestSha256, await fileHash(successorManifestPath));
  begin("successor-readiness");
  await checkedUi();
  const readiness = await launcher(successor, ["gateway", "call", "chainchat.readiness", "--json", "--timeout", "15000"]);
  assert.deepEqual(readiness, { ready: true, skill: "proof-of-interaction", revision: skill, pid: after.gatewayPid, release: successor });
  assert.equal(await fileHash(configPath), configHash);
  begin("transport-postconditions");
  assert.deepEqual(external, []);
  assert.deepEqual(errors, []);
  assert.equal(malformedFrames, 0);
  result = {
    source, previousVersion: previous, successorVersion: successor, originalPid: before.gatewayPid,
    successorPid: after.gatewayPid, cancelledWithoutDispatch: true, oneApply: true,
    reconciledAfterReconnect: true, nativeReadyAndServing: true, packagedOwnerHandoff: true,
  };
} catch (error) {
  process.exitCode = 1;
  await diagnostic(error);
} finally {
  if (browser) {
    try {
      await withDeadline(browser.close(), 12_000);
    } catch (error) {
      process.exitCode = 1;
      console.error(JSON.stringify({ event: "browser-cleanup-failed", reason: errorCategory(error) }));
    }
  }
}
if (result && !process.exitCode) console.log(JSON.stringify(result));
