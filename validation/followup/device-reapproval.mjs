import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { embeddedBuildInfo } from "./embedded-build-info.mjs";

const expectedCommit = "2dfbcf23b38307041798cffba634f629fd7076c0";
const expectedTree = "cd15400517c3fac6915caae1f3f31a63c492909e";
assert.equal(process.argv.length, 5);
const [source, manifestPath, scratch] = await Promise.all(
  [process.argv[2], process.argv[3], process.cwd()].map(filename => fs.realpath(filename)));
assert.match(path.basename(scratch), /^cc-ui-[a-f0-9-]{36}$/u);
for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR"]) {
  assert.equal(process.env[key], scratch);
}
const manifestBytes = await fs.readFile(manifestPath);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const manifestSha256 = sha(manifestBytes);
assert.match(process.argv[4], /^[a-f0-9]{64}$/u);
assert.equal(manifestSha256, process.argv[4]);
const manifest = JSON.parse(manifestBytes);
assert.equal(manifest.source, expectedCommit);
assert.equal(manifest.tree, expectedTree);
const uiRoot = await fs.realpath(path.join(source, "dist", "control-ui"));
assert.equal(uiRoot, path.join(source, "dist", "control-ui"));
async function asset(name) {
  assert.match(name, /^[a-zA-Z0-9._/-]+$/u);
  assert.ok(!name.split("/").some(part => !part || part === "." || part === ".."));
  const expected = manifest.files["control-ui/" + name];
  assert.match(expected ?? "", /^[a-f0-9]{64}$/u);
  const target = await fs.realpath(path.join(uiRoot, name));
  assert.equal(path.relative(uiRoot, target).split(path.sep).join("/"), name);
  const bytes = await fs.readFile(target);
  assert.equal(sha(bytes), expected, name);
  return bytes;
}
const index = await asset("index.html");
const markup = index.toString("utf8");
const build = embeddedBuildInfo(markup);
assert.equal(build.release, true);
assert.equal(build.version, "2026.11.13");
assert.equal(build.commit, manifest.source);
assert.equal(build.buildId, manifest.buildId);
const entry = [...markup.matchAll(/\bsrc="(?:\.\/|\/)?(assets\/index-[\w-]+\.js)"/gu)].map(match => match[1]);
assert.equal(entry.length, 1);
const required = ["index.html", ...entry];
for (const name of required) await asset(name);
const generator = fileURLToPath(new URL("./device-reapproval-wire.mjs", import.meta.url));
const tsx = pathToFileURL(path.join(source, "scripts", "tsx.mjs")).href;
const { stdout } = await promisify(execFile)(process.execPath,
  ["--max-old-space-size=192", "--import", tsx, generator, source, build.buildId],
  { cwd: scratch, windowsHide: true, timeout: 25_000, maxBuffer: 1024 * 1024 });
const wire = JSON.parse(stdout);
assert.equal(wire.bootstrap.serverBuildId, build.buildId);
assert.equal(wire.pathname, "/settings/devices");
const playwrightPackage = createRequire(path.join(source, "ui", "package.json")).resolve("playwright/package.json");
const corePackage = createRequire(playwrightPackage).resolve("playwright-core/package.json");
assert.equal(JSON.parse(await fs.readFile(corePackage)).version, "1.64.1");
const playwright = path.dirname(corePackage);
const chromiumRegistry = JSON.parse(await fs.readFile(path.join(playwright, "browsers.json")));
const chromiumPin = chromiumRegistry.browsers.find(entry => entry.name === "chromium-headless-shell");
assert.equal(chromiumPin?.revision, "1248");
assert.equal(chromiumPin?.browserVersion, "156.0.8078.4");

const blocked = [];
const errors = [];
const missingAssets = new Set();
const hits = new Set();
const deviceOwners = new Set();
let origin;
const mediaTypes = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
  ".json": "application/json", ".woff2": "font/woff2", ".webmanifest": "application/manifest+json", ".webp": "image/webp" };
const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, origin);
    if (url.origin !== origin || request.headers.host !== new URL(origin).host || request.method !== "GET") {
      blocked.push("unexpected local HTTP request");
      response.writeHead(403).end();
      return;
    }
    const document = url.pathname === wire.pathname;
    const assetPath = !document && url.pathname.startsWith("/settings/")
      ? url.pathname.slice("/settings".length)
      : url.pathname;
    if (["/control-ui-config.json", "/__openclaw__/control-ui-config.json"].includes(assetPath)) {
      response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(JSON.stringify(wire.bootstrap));
      return;
    }
    const name = document ? "index.html" : assetPath.slice(1);
    if (!Object.hasOwn(manifest.files, "control-ui/" + name)) {
      missingAssets.add(url.pathname);
      response.writeHead(404).end();
      return;
    }
    const bytes = await asset(name);
    hits.add(name);
    if (name.endsWith(".js") && bytes.includes("reapprovalActions")) deviceOwners.add(name);
    response.writeHead(200, { "Content-Type": mediaTypes[path.extname(name)] ?? "application/octet-stream",
      "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" });
    response.end(bytes);
  } catch (error) {
    errors.push("static asset handling failed");
    response.writeHead(500).end();
  }
});
server.on("upgrade", (_request, socket) => { blocked.push("unexpected real WebSocket upgrade"); socket.destroy(); });

async function until(description, predicate) {
  const end = Date.now() + 12_000;
  while (true) {
    const value = await predicate();
    if (value) return value;
    if (errors.length) throw new Error(errors[0]);
    if (Date.now() >= end) throw new Error("Timed out waiting for " + description);
    await delay(50);
  }
}

let browser;
let page;
let stage = "launch guarded Chromium and manifest-only server";
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  assert.equal(server.address().address, "127.0.0.1");
  origin = "http://127.0.0.1:" + server.address().port;
  const { chromium } = await import(pathToFileURL(path.join(playwright, "index.mjs")));
  browser = await chromium.launch({ headless: true, timeout: 15_000,
    args: ["--disable-background-networking", "--disable-component-update", "--no-first-run", "--disable-sync",
      "--no-default-browser-check", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  assert.equal(browser.version(), chromiumPin.browserVersion);
  async function openScenario(initScript) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "en-US",
      timezoneId: "UTC", serviceWorkers: "block", acceptDownloads: false });
    await context.route("**/*", route => {
      if (new URL(route.request().url()).origin === origin && route.request().method() === "GET") return route.continue();
      blocked.push("unexpected external browser HTTP or method");
      return route.abort();
    });
    await context.routeWebSocket("**/*", socket => {
      blocked.push("unexpected real WebSocket");
      return socket.close({ code: 1008, reason: "In-browser synthetic wire only" });
    });
    await context.addInitScript({ content: initScript });
    page = await context.newPage();
    page.on("pageerror", () => errors.push("browser page error"));
    page.setDefaultTimeout(8_000);
    const navigation = await page.goto(origin + wire.pathname);
    assert.ok(navigation?.ok());
    assert.equal(sha(await navigation.body()), manifest.files["control-ui/index.html"]);
    await page.waitForFunction(() => window.openclawControlUi?.snapshot().gatewayPhase === "connected");
    return context;
  }

  const button = (within, name) => within.getByRole("button", { name, exact: true });
  const pending = name => page.locator(".device-entry--pending").filter({
    has: page.getByText(name, { exact: true }),
  });
  const latestDialog = () => page.locator("openclaw-modal-dialog").last();
  const menu = row => button(row, "Actions");
  const requestList = () => page.evaluate(() => window.openclawControlUiE2eGateway.findRequests()
    .map(({ method, params }) => ({ method, params })));
  const guardedWrites = /^(?:(?:device|node)\.pair\.(?:approve|reject|remove|rename|request|setupCode|setupStatus)|device\.token\.(?:rotate|revoke)|node\.invoke|config\.(?:set|apply|patch)|chat\.send|agent)$/u;
  const writeRequests = async () => (await requestList()).filter(({ method }) => guardedWrites.test(method));

  async function checkDeclaredNode(row, decision) {
    const reapproval = decision.scope === "reapproval";
    await row.getByText(reapproval ? "Device details changed; approval needed" : "New device pairing request",
      { exact: true }).waitFor();
    const capability = row.locator(".device-capability").filter({
      hasText: new RegExp(`^${decision.capability}$`, "u"),
    });
    await capability.waitFor();
    const commands = row.locator(".device-fact").filter({
      has: page.getByText("Commands", { exact: true }).and(page.locator("dt")),
    });
    const details = commands.locator("details");
    await details.locator("summary").click();
    assert.equal(await details.evaluate(element => element.open), true);
    const facts = await details.innerText();
    assert.ok(facts.includes(decision.requestedCommand));
    if (decision.oldCommand) assert.ok(!facts.includes(decision.oldCommand));
  }

  async function clickDecision(row, decision) {
    if (decision.scope === "reapproval") {
      const trigger = menu(row);
      assert.equal(await trigger.getAttribute("data-device-action"), "reapprovalActions");
      assert.equal(await trigger.getAttribute("aria-description"), decision.name);
      await trigger.click();
      const popup = row.getByRole("menu", { name: "Actions", exact: true });
      await popup.waitFor();
      for (const action of ["Approve", "Reject"]) {
        assert.ok(await popup.getByRole("menuitem", { name: action, exact: true }).isEnabled());
      }
      assert.equal(await trigger.getAttribute("aria-expanded"), "true");
      await popup.getByRole("menuitem", { name: decision.action, exact: true }).click();
      await popup.waitFor({ state: "hidden" });
    } else {
      assert.equal(await menu(row).count(), 0);
      await button(row, `${decision.action} ${decision.name}`).click();
    }
  }

  stage = "authorized Devices shows declared requests and the existing inventory";
  const owner = await openScenario(wire.owner);
  const pairedSection = page.locator(".settings-section").filter({
    has: page.getByRole("heading", { name: "Paired devices", exact: true }),
  });
  await pairedSection.getByText("Fixture already approved node", { exact: true }).waitFor();
  for (const read of ["device.pair.list", "node.list", "system-presence"]) {
    await until(read + " inventory read", async () => (await requestList()).some(frame => frame.method === read));
  }
  assert.deepEqual(await writeRequests(), []);
  let nodes = wire.nodes;
  let devices = wire.devices;
  let paired = wire.paired;
  const expectedWrites = [];
  let cancelled = 0;
  for (const decision of wire.decisions) {
    stage = decision.scope + " " + decision.action;
    const row = pending(decision.name);
    await row.waitFor();
    if (decision.scope !== "initial-device") {
      await checkDeclaredNode(row, decision);
    } else {
      await row.getByText("New device pairing request", { exact: true }).waitFor();
    }
    if (decision.scope !== "reapproval") {
      for (const action of ["Approve", "Reject"]) {
        assert.ok(await button(row, `${action} ${decision.name}`).isEnabled());
      }
    }

    if (decision.action === "Reject") {
      await clickDecision(row, decision);
      await latestDialog().getByText("Reject this device pairing request?", { exact: true }).waitFor();
      await button(latestDialog(), "Cancel").click();
      await latestDialog().waitFor({ state: "hidden" });
      assert.deepEqual(await writeRequests(), expectedWrites);
      assert.ok(await row.isVisible());
      cancelled++;
    }

    const expected = { method: decision.method, params: { requestId: decision.requestId } };
    await page.evaluate(({ method, params }) => window.openclawControlUiE2eGateway.deferNext(
      method, params, { exactParams: true }), expected);
    await clickDecision(row, decision);
    if (decision.action === "Reject") {
      await latestDialog().getByText("Reject this device pairing request?", { exact: true }).waitFor();
      assert.deepEqual(await writeRequests(), expectedWrites);
      await button(latestDialog(), "Reject").click();
    }
    expectedWrites.push(expected);
    await until("the exact pending-request decision", async () =>
      (await writeRequests()).length >= expectedWrites.length);
    assert.deepEqual(await writeRequests(), expectedWrites);

    if (decision.scope === "reapproval" && decision.action === "Approve") {
      await until("only the submitted reapproval is disabled", async () =>
        await menu(row).isDisabled() && await menu(pending(wire.decisions[1].name)).isEnabled());
    }
    if (decision.scope === "initial-device") {
      const device = devices.find(item => item.requestId === decision.requestId);
      assert.ok(device);
      devices = devices.filter(item => item !== device);
      if (decision.action === "Approve") {
        paired = [...paired, { deviceId: device.deviceId, displayName: device.displayName,
          roles: device.roles, scopes: device.scopes, approvedVia: "manual" }];
      }
    } else {
      nodes = nodes.map(node => {
        if (node.pendingRequestId !== decision.requestId) return node;
        const { pendingRequestId, pendingDeclaredCaps, pendingDeclaredCommands, ...current } = node;
        assert.equal(pendingRequestId, decision.requestId);
        return decision.action === "Approve"
          ? { ...current, paired: true, approvalState: "approved", caps: pendingDeclaredCaps,
            commands: pendingDeclaredCommands }
          : { ...current, approvalState: "approved" };
      });
    }
    await page.evaluate(({ method, params, rosters }) => {
      const gateway = window.openclawControlUiE2eGateway;
      gateway.setMethodResponse("device.pair.list", rosters.devices);
      gateway.setMethodResponse("node.list", rosters.nodes);
      gateway.resolveDeferred(method, { requestId: params.requestId }, { match: params, exactParams: true });
    }, { ...expected, rosters: { devices: { pending: devices, paired }, nodes: { nodes } } });
    await row.waitFor({ state: "detached" });
    await pairedSection.getByText("Fixture already approved node", { exact: true }).waitFor();
    console.log(JSON.stringify({ stage, exactSyntheticRequest: true, pendingRowRetired: true }));
  }
  assert.equal(cancelled, 2);
  assert.deepEqual(await writeRequests(), expectedWrites);
  await owner.close();

  stage = "read-only scope keeps node review visible and sends no pairing decisions";
  const reader = await openScenario(wire.reader);
  const readerNotice = "You can view devices, command approvals, and device bindings, but only admins can change them.";
  await page.getByRole("note").and(page.getByText(readerNotice, { exact: true })).waitFor();
  stage = "read-only pairing buttons are disabled without dispatching decisions";
  for (const decision of wire.decisions.filter(entry => entry.scope !== "initial-device")) {
    const row = pending(decision.name);
    await row.waitFor();
    const controls = decision.scope === "reapproval" ? [menu(row)] :
      [button(row, `Approve ${decision.name}`), button(row, `Reject ${decision.name}`)];
    for (const control of controls) {
      assert.ok(await control.isDisabled());
      await control.evaluate(element => element.click());
    }
    assert.equal(await row.getByRole("menu").count(), 0);
  }
  assert.equal((await requestList()).filter(entry => entry.method === "device.pair.list").length, 0);
  assert.deepEqual(await writeRequests(), []);
  await reader.close();

  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  assert.deepEqual([...missingAssets], []);
  assert.ok(required.every(name => hits.has(name)));
  assert.ok(deviceOwners.size > 0, "The compiled reapproval control must have been served");
  console.log(JSON.stringify({ canonicalCandidateDeviceReapproval: true, source: manifest.source,
    manifestSha256, verifiedAssets: hits.size, compiledDeviceOwners: [...deviceOwners],
    declaredCommandAndCapabilityFacts: true, exactReapprovalDecisions: 2, unchangedFirstTimeNodeDecisions: 1,
    unchangedDevicePairingDecisions: 2, cancelledWithoutRpc: cancelled, roleReadOnlyDecisions: 0,
    perRequestBusyGuard: true, realDevicePairings: 0, externalConnections: 0, browserErrors: 0 }));
} catch (error) {
  const facts = await page?.evaluate(() => ({
    route: location.pathname === "/settings/devices", pending: document.querySelectorAll(".device-entry--pending").length,
    actionsMenus: document.querySelectorAll('[data-device-action="reapprovalActions"]').length,
    reads: window.openclawControlUiE2eGateway?.findRequests("node.list").length ?? 0,
    pairingNotice: Array.from(document.querySelectorAll('[role="note"]')).some(element =>
      element.textContent?.includes("You can view devices, command approvals, and device bindings")),
  })).catch(() => null);
  console.error(JSON.stringify({ canonicalCandidateDeviceReapproval: false, stage, facts,
    reason: String(error?.message ?? "").split("\n")[0].slice(0, 160),
    forbiddenConnections: blocked.length, browserErrors: errors.length, missingAssets: missingAssets.size }));
  process.exitCode = 1;
} finally {
  try { await browser?.close(); } finally {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }
}
