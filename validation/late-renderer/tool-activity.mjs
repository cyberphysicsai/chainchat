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

const expectedCommit = "1786089a9342a54e95a0a313693e9cc37d254312";
const expectedTree = "a006169cb341be09087fefeb162f565d6f977047";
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
assert.equal(manifest.deltaSha256, "254a0eb52f1498dbfb0681c1caed66a45b6c6f770276e85cc318120032adf7b7");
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
const assetNames = Object.keys(manifest.files).map(name => name.slice("control-ui/".length));
const required = ["index.html", ...entry];
for (const owner of ["chat-tool-card-row", "chat-tool-expanded"]) {
  const matcher = new RegExp(`^assets/${owner}\\.solid-[\\w-]+\\.js$`, "u");
  const matches = assetNames.filter(name => matcher.test(name));
  assert.equal(matches.length, 1, owner);
  required.push(matches[0]);
}
for (const name of required) await asset(name);
const generator = fileURLToPath(new URL("./tool-activity-wire.mjs", import.meta.url));
const tsx = pathToFileURL(path.join(source, "scripts", "tsx.mjs")).href;
const { stdout } = await promisify(execFile)(process.execPath,
  ["--max-old-space-size=192", "--import", tsx, generator, source, build.buildId],
  { cwd: scratch, windowsHide: true, timeout: 25_000, maxBuffer: 1024 * 1024 });
const wire = JSON.parse(stdout);
assert.equal(wire.bootstrap.serverBuildId, build.buildId);
assert.match(wire.pathname, /^\/chat(?:\/|$)/u);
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
let origin;
const mediaTypes = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2", ".webmanifest": "application/manifest+json" };
const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, origin);
    if (url.origin !== origin || request.headers.host !== new URL(origin).host || request.method !== "GET") {
      blocked.push("unexpected local HTTP request");
      response.writeHead(403).end();
      return;
    }
    if (url.pathname === "/control-ui-config.json" || url.pathname === "/__openclaw__/control-ui-config.json") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(wire.bootstrap));
      return;
    }
    const assetOffset = url.pathname.indexOf("/assets/");
    const name = ["/", wire.pathname].includes(url.pathname) ? "index.html" : url.pathname.slice(Math.max(0, assetOffset) + 1);
    if (!Object.hasOwn(manifest.files, "control-ui/" + name)) {
      missingAssets.add(url.pathname);
      response.writeHead(404).end();
      return;
    }
    const bytes = await asset(name);
    hits.add(name);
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
let stage = "launch owned browser and local read-only static server";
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
  const prohibited = /^(?:agent|chat\.(?:abort|inject)|config\.(?:set|apply|patch)|(?:tools?|node)\.invoke|sessions\.(?:patch|create|dispatch|abort|delete|reset))$/u;
  async function onlySyntheticSends(expected) {
    const names = await page.evaluate(() => window.openclawControlUiE2eGateway.findRequests().map(({ method }) => method));
    assert.deepEqual(names.filter(name => prohibited.test(name)), []);
    assert.equal(names.filter(name => name === "chat.send").length, expected);
  }

  stage = "fresh saved Chat shows exact operation and outcome counts in one collapsed group";
  const counted = await openScenario(wire.counts);
  await page.getByText(wire.countsDone, { exact: true }).waitFor();
  const countedGroups = page.locator(".chat-activity-group");
  const countedSummary = countedGroups.locator(":scope > .chat-activity-group__summary");
  await countedSummary.waitFor();
  assert.equal(await countedGroups.count(), 1);
  assert.equal(await countedSummary.getAttribute("aria-expanded"), "false");
  const expectedCounts = "2 commands · 2 reads · 1 edit · 1 failed · 1 blocked · 1 unknown";
  const countedLabel = countedSummary.locator(".chat-activity-group__label");
  await until("the exact compact saved-operation label", async () =>
    (await countedLabel.textContent())?.trim() === expectedCounts);
  await countedSummary.click();
  const countedRows = countedGroups.locator(".chat-activity-group__body .chat-tool-msg-summary");
  await until("five distinct saved operation rows", async () => await countedRows.count() === 5);
  const countedReads = countedGroups.locator(".chat-tool-row__verb").filter({ hasText: /^Read$/u });
  assert.equal(await countedReads.count(), 2);
  await onlySyntheticSends(0);
  console.log(JSON.stringify({ stage: "verified saved compact counts", label: expectedCounts,
    distinctOperations: 5, distinctRepeatedReads: 2, syntheticSends: 0 }));
  await counted.close();

  stage = "saved tool operations render as one bounded activity group";
  const archived = await openScenario(wire.archived);
  await page.getByText(wire.done, { exact: true }).waitFor();
  const group = page.locator(".chat-activity-group").first();
  const summary = group.locator(":scope > .chat-activity-group__summary");
  await summary.waitFor();
  assert.equal(await page.getByText("First fixture output", { exact: false }).count(), 0);
  if (await summary.getAttribute("aria-expanded") !== "true") await summary.click();
  const body = group.locator(".chat-activity-group__body");
  const summaryRows = body.locator(".chat-tool-msg-summary");
  const command = summaryRows.filter({ hasText: "fixture-terminal" });
  await command.waitFor();
  assert.equal(await summaryRows.count(), 8, "Each operation must have its own inspectable row");
  const verbs = body.locator(".chat-tool-row__verb");
  assert.equal((await verbs.allTextContents()).filter(verb => verb === "Read").length, 2,
    "Separate reads of the same file must stay inspectable");

  stage = "installed shell syntax and terminal output";
  const token = command.locator(".chat-tool-row__cmd span[class^=chat-cmd--]");
  await token.first().waitFor();
  assert.equal(await command.locator(".chat-tool-row__cmd").innerText(), wire.command);
  await command.click();
  const output = body.getByText(wire.commandOutput, { exact: true });
  await output.waitFor();
  assert.equal(await output.evaluate(node => Boolean(node.closest("pre, .chat-tool-msg-body, .chat-tool-card"))), true);

  stage = "a repeated saved read opens its remaining arguments and exact result";
  const firstRead = summaryRows.filter({
    has: page.locator(".chat-tool-row__verb").filter({ hasText: /^Read$/u }),
  }).first();
  const readToggle = firstRead.locator(".chat-tool-row__toggle");
  await readToggle.press("Enter");
  await body.getByText("Initial fixture version", { exact: true }).waitFor();
  for (const [name, value] of [["offset:", "40"], ["limit:", "70"]]) {
    const argument = body.locator(".chat-tool-kv__row").filter({ hasText: name });
    await until("a remaining read argument", async () =>
      (await argument.locator(".chat-tool-kv__value").textContent())?.trim() === value);
  }

  stage = "typed diff, source highlighting, line numbers, stats, and Raw view";
  const patch = summaryRows.filter({ has: page.locator(".chat-tool-row__verb").filter({ hasText: /^Edited$/u }) });
  await patch.first().waitFor();
  await patch.first().click({ position: { x: 4, y: 4 } });
  await body.locator(".chat-diff__row--del .chat-diff__text").getByText(wire.removed, { exact: true }).waitFor();
  await body.locator(".chat-diff__row--add .chat-diff__text").getByText(wire.added, { exact: true }).waitFor();
  await body.locator(".chat-diff__row--add .chat-diff__text .tok-keyword")
    .filter({ hasText: /^const$/u }).first().waitFor();
  assert.ok((await body.locator(".chat-diff__gutter").allTextContents()).some(content => /\b8\b/u.test(content)));
  const combined = await body.innerText();
  assert.match(combined, /\+\s*1/u);
  assert.match(combined, /[-−]\s*1/u);
  await body.getByRole("tab", { name: "Raw", exact: true }).click();
  await body.getByText(wire.patchOutput, { exact: true }).waitFor();

  stage = "large change renders the stock bounded inline diff";
  const largePatch = summaryRows.filter({ hasText: "fixture-large.ts" });
  await largePatch.click({ position: { x: 4, y: 4 } });
  const boundedDiff = body.locator(".chat-diff").last();
  await boundedDiff.locator(".chat-diff__row--skip").waitFor();
  const renderedPatchRows = await boundedDiff.locator(".chat-diff__row--add").count();
  assert.equal(renderedPatchRows, 400);
  assert.match(await boundedDiff.innerText(), /fixtureValue399/u);
  assert.doesNotMatch(await boundedDiff.innerText(), /fixtureValue429/u);

  stage = "a failed outcome remains visible";
  assert.match(await body.innerText(), /(?:failed|exit code 1)/iu);
  stage = "a blocked outcome remains distinguishable from failure";
  await body.getByText("Blocked", { exact: true }).first().waitFor();
  stage = "an unknown outcome remains distinguishable from failure or block";
  await body.getByText("Outcome unknown", { exact: true }).first().waitFor();
  const archivedRows = await summaryRows.count();
  assert.ok(archivedRows >= 7);
  await onlySyntheticSends(0);
  await archived.close();

  stage = "newest running call owns the group header and updates live";
  const live = await openScenario(wire.live);
  await page.getByText(wire.liveReady, { exact: true }).waitFor();
  stage = "one real composer send starts only the synthetic run";
  await page.locator(".agent-chat__input textarea").fill(wire.prompt);
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  const send = await until("the canonical synthetic chat.send RPC", () => page.evaluate(() =>
    window.openclawControlUiE2eGateway.findRequests("chat.send")[0]?.params));
  assert.equal(send.message, wire.prompt);
  assert.equal(send.sessionKey, wire.key);
  assert.match(send.idempotencyKey, /^[0-9a-f-]{36}$/u);
  assert.ok(!send.attachments?.length);
  const runId = send.idempotencyKey;
  await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
  let sequence = 0;
  async function event(stream, data) {
    const payload = { stream, data, runId, sessionKey: wire.key, seq: ++sequence, ts: Date.now() };
    await page.evaluate(payload => window.openclawControlUiE2eGateway.emit("agent", payload), payload);
  }
  async function progress(id, title, phase, status) {
    await event("item", { itemId: "tool:" + id, toolCallId: id, kind: "tool", name: "exec",
      title, phase, status, commandBearing: true });
  }
  const runningText = title => page.waitForFunction(expected =>
    [...document.querySelectorAll(".chat-activity-group__label--running")]
      .some(label => label.textContent.trim() === expected), title);
  function starts(id, title) {
    return event("tool", { toolCallId: id, name: "exec", phase: "start",
      args: { command: "printf fixture-" + id, title } });
  }
  stage = "the first live call supplies its group header";
  await progress("oldest", "First running fixture call", "start", "running");
  await starts("oldest", "First running fixture call");
  await runningText("Running printf fixture-oldest");
  stage = "the second live call replaces the first header";
  await progress("newest", "Second running fixture call", "start", "running");
  await starts("newest", "Second running fixture call");
  await runningText("Running printf fixture-newest");
  stage = "opening the newest live row reveals streaming output";
  const liveSummary = page.locator(".chat-activity-group__summary").first();
  await liveSummary.click();
  const liveRow = page.locator(".chat-tool-msg-summary").filter({ hasText: "fixture-newest" });
  await liveRow.waitFor();
  await liveRow.click();
  await event("tool", { toolCallId: "newest", name: "exec", phase: "update",
    partialResult: { content: [{ type: "text", text: "In-progress fixture output" }] } });
  await page.getByText("In-progress fixture output", { exact: true }).waitFor();
  stage = "completion replaces interim output while the run remains live";
  await event("tool", { toolCallId: "newest", name: "exec", phase: "result",
    result: { content: [{ type: "text", text: "Completed live fixture output" }] } });
  await progress("newest", "Second running fixture call", "end", "completed");
  await page.getByText("Completed live fixture output", { exact: true }).waitFor();
  assert.equal(await page.getByText("In-progress fixture output", { exact: true }).count(), 0);
  await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
  stage = "expanded group summarizes live activity while the older row remains active";
  assert.equal(await liveSummary.getAttribute("aria-expanded"), "true");
  assert.match(await liveSummary.innerText(), /\bRunning commands\b/u);
  await page.locator(".chat-tool-row--running").filter({ hasText: "fixture-oldest" }).waitFor();
  stage = "the remaining live operation supplies the collapsed header";
  await liveSummary.click();
  assert.equal(await liveSummary.getAttribute("aria-expanded"), "false");
  await runningText("Running printf fixture-oldest");
  await onlySyntheticSends(1);
  await live.close();
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  assert.ok(required.every(name => hits.has(name)));
  assert.deepEqual([...missingAssets], []);
  console.log(JSON.stringify({ canonicalCandidateChatToolPresentation: true, source: manifest.source, manifestSha256, verifiedAssets: hits.size,
    chromiumRevision: chromiumPin.revision, chromiumVersion: browser.version(),
    groupedSavedOperations: archivedRows, exactCompactCounts: expectedCounts, commandSyntax: true, terminalOutput: true,
    expandedReadArguments: true, inlinePatchAndStats: true, sourceSyntax: true, renderedPatchRows,
    outcomesVisible: ["failed", "blocked", "unknown"], newestRunningHeader: true, liveProgressAndCompletion: true,
    syntheticGateway: true, syntheticChatSends: 1, actualToolsExecuted: 0, browserErrors: 0, outsideConnections: 0 }));
} catch (error) {
  const facts = await page?.evaluate(() => {
    const query = selector => document.querySelectorAll(selector).length;
    return { groups: query(".chat-activity-group"), rows: query(".chat-tool-msg-summary"),
      rowEvidence: [...document.querySelectorAll(".chat-tool-msg-summary")].slice(0, 12).map(row => ({
        verb: row.querySelector(".chat-tool-row__verb")?.textContent?.trim().slice(0, 36) ?? "",
        command: row.querySelector(".chat-tool-row__cmd")?.textContent?.trim().slice(0, 50),
        running: row.classList.contains("chat-tool-row--running"),
      })),
      terminal: query(".chat-tool-row__cmd"), diffs: query(".chat-diff"),
      liveLabels: [...document.querySelectorAll(".chat-activity-group__label--running")]
        .slice(0, 4).map(label => label.textContent.trim().slice(0, 70)),
      anyLabels: [...document.querySelectorAll(".chat-activity-group__label")]
        .slice(0, 4).map(label => label.textContent.trim().slice(0, 70)),
      route: location.pathname.startsWith("/chat") };
  }).catch(() => null);
  console.error(JSON.stringify({ canonicalCandidateChatToolPresentation: false, stage, facts,
    browserErrors: errors.length, blocked: blocked.length,
    reason: String(error?.message ?? "").split("\n")[0].slice(0, 180) }));
  process.exitCode = 1;
} finally {
  try { await browser?.close(); } finally {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }
}
