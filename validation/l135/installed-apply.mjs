import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

assert.equal(process.platform, "win32");
assert.equal(process.argv.length, 5);
const [root, playwright, chrome] = await Promise.all(process.argv.slice(2).map((name) => fs.realpath(name)));
assert.equal(path.basename(root), "native");
assert.match(path.basename(path.dirname(root)), /^cc-l135-[\w-]+$/u);
const source = "61e1e2f259fd7c00ff0bb1c0f7040308303f6b52";
const previous = "2.0.3";
const successor = "2.0.4";
const skill = "7fb41d7087aacc23e390441458e680d63c27d15a";
const settingsAsset = "control-ui/assets/updates-page-iVAcH_ZM.js";
const settingsDigest = "2fc5cc49c8c94916c40ed52238a8ab98b110b000f895a2c6346c89e0c3e6c16d";
const release = (version) => path.join(root, "releases", version);
const state = path.join(root, "state");
const control = path.join(root, "update-control");
const current = path.join(root, "current");
const configPath = path.join(state, "openclaw.json");
const stagedPath = path.join(root, "staged-updates", previous + "-to-" + successor + ".json");
const hash = (value) => createHash("sha256").update(value).digest("hex");
const readJson = async (name) => JSON.parse(await fs.readFile(name, "utf8"));
const fileHash = async (name) => hash(await fs.readFile(name));
const exec = promisify(execFile);
const selected = async () => (await fs.readFile(current, "utf8")).trim();

async function waitFor(check, stage, timeout = 90_000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const value = await check();
    if (value) return value;
    await sleep(140);
  }
  throw new Error("Timed out waiting for " + stage);
}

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

let browser;
let stage = "verify installed fixture manifests";
try {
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
  assert.ok(Number.isInteger(config.gateway.port) && config.gateway.port > 1024 && config.gateway.port < 65536);
  const origin = "http://127.0.0.1:" + config.gateway.port;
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

  stage = "connect the owned browser to the verified predecessor";
  const before = await owner(previous);
  assert.ok(before, "The owned predecessor did not become ready");
  await checkedUi();
  const handoff = await launcher(previous, ["dashboard", "--json"]);
  assert.equal(new URL(handoff.browserUrl).origin, origin);
  const { chromium } = await import(pathToFileURL(path.join(playwright, "index.mjs")).href);
  browser = await chromium.launch({ executablePath: chrome, headless: true, args: ["--disable-background-networking", "--no-proxy-server"] });
  const context = await browser.newContext({ locale: "en-US", serviceWorkers: "block", acceptDownloads: false });
  const external = [];
  await context.route("**/*", (route) => {
    if (new URL(route.request().url()).origin === origin && route.request().method() === "GET") return route.continue();
    external.push("http");
    return route.abort();
  });
  await context.routeWebSocket("**/*", (socket) => {
    if (new URL(socket.url()).origin === origin.replace("http:", "ws:")) return socket.connectToServer();
    external.push("websocket");
    return socket.close();
  });
  const page = await context.newPage();
  const sockets = [], apply = [], reads = [], status = [], offers = [], errors = [];
  page.on("pageerror", (error) => errors.push(error.name));
  page.on("websocket", (socket) => {
    if (new URL(socket.url()).origin !== origin.replace("http:", "ws:")) return;
    const id = sockets.length;
    const pending = new Map();
    sockets.push({ closed: false });
    socket.on("close", () => { sockets[id].closed = true; });
    socket.on("framesent", ({ payload }) => {
      if (typeof payload !== "string") return;
      const frame = JSON.parse(payload);
      if (frame.type !== "req") return;
      const method = frame.method;
      if (method === "chainchat.update.apply") apply.push({ socket: id, params: frame.params });
      if (method === "chainchat.update.status") reads.push({ socket: id, operation: frame.params?.operationId });
      if (method === "chainchat.update.check" || method === "chainchat.update.status") pending.set(frame.id, method);
    });
    socket.on("framereceived", ({ payload }) => {
      if (typeof payload !== "string") return;
      const frame = JSON.parse(payload);
      if (frame.type !== "res" || !pending.has(frame.id)) return;
      const method = pending.get(frame.id);
      pending.delete(frame.id);
      if (!frame.ok) return;
      if (method === "chainchat.update.check") offers.push(frame.payload);
      if (method === "chainchat.update.status") status.push({ socket: id, receipt: frame.payload });
    });
  });
  const connected = () => page.waitForFunction(() => {
    const view = window.openclawControlUi?.snapshot();
    return view?.gatewayPhase === "connected" && view.routeReady;
  }, undefined, { timeout: 55_000 });
  await page.goto(handoff.browserUrl);
  await connected();
  await page.goto(origin + "/settings/updates");
  await connected();

  stage = "authorize one explicit Apply after cancel proves inert";
  await page.getByRole("button", { name: "Check for ChainChat updates", exact: true }).click();
  const button = page.getByRole("button", { name: "Restart to apply…", exact: true });
  await button.waitFor({ timeout: 35_000 });
  const offer = offers.at(-1);
  assert.ok(offer?.staged);
  assert.equal(offer.current, previous);
  assert.equal(offer.latest, successor);
  assert.equal(offer.activationCommitment, stagedSha);
  const dialog = page.getByRole("dialog").filter({ hasText: "Restart to apply ChainChat " + successor + "?" });
  await button.click();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(apply.length, 0);
  assert.equal(await selected(), previous);
  await button.click();
  await dialog.getByRole("button", { name: "Restart to apply", exact: true }).click();
  const action = await waitFor(() => apply[0], "exact Apply request", 20_000);
  const operationId = action.params.operationId;
  assert.match(operationId, /^[a-f0-9-]{36}$/u);
  assert.deepEqual(action.params, { current: previous, version: successor, stagedReceiptSha256: stagedSha, operationId });

  stage = "verify successor and same browser operation after reconnect";
  const after = await waitFor(() => owner(successor), "the successor Gateway owner", 190_000);
  assert.equal(after.supervisorId, before.supervisorId);
  assert.notEqual(after.gatewayPid, before.gatewayPid);
  await waitFor(() => sockets[action.socket].closed &&
    reads.find((read) => read.socket !== action.socket && read.operation === operationId),
  "same operation read over a replacement connection", 110_000);
  await page.getByText("ChainChat " + successor + " is ready.", { exact: false }).waitFor({ timeout: 60_000 });
  await page.getByText("Running release " + successor + ".", { exact: false }).waitFor({ timeout: 15_000 });
  const durable = { operationId, current: previous, version: successor, status: "ready", selected: successor, running: successor };
  const accepted = status.find((entry) => entry.socket !== action.socket &&
    entry.receipt?.operationId === operationId && entry.receipt.status === "ready");
  assert.deepEqual(accepted?.receipt, durable);
  assert.deepEqual(await readJson(path.join(control, "status.json")), { schemaVersion: 1, ...durable });
  assert.equal(apply.length, 1);
  assert.equal(await selected(), successor);
  const activation = await readJson(path.join(root, "activations", successor + ".json"));
  assert.equal(activation.stagedReceiptSha256, stagedSha);
  assert.equal(activation.installedManifestSha256, await fileHash(successorManifestPath));
  await checkedUi();
  const readiness = await launcher(successor, ["gateway", "call", "chainchat.readiness", "--json", "--timeout", "15000"]);
  assert.deepEqual(readiness, { ready: true, skill: "proof-of-interaction", revision: skill, pid: after.gatewayPid, release: successor });
  assert.equal(await fileHash(configPath), configHash);
  assert.deepEqual(external, []);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({
    source, previousVersion: previous, successorVersion: successor, originalPid: before.gatewayPid,
    successorPid: after.gatewayPid, cancelledWithoutDispatch: true, oneApply: true,
    reconciledAfterReconnect: true, nativeReadyAndServing: true,
  }));
} catch (error) {
  // CLI and browser errors may contain synthetic pairing details. Report only the test stage.
  console.error(JSON.stringify({ stage, error: error?.name ?? "Error" }));
  process.exitCode = 1;
} finally {
  await browser?.close();
}
