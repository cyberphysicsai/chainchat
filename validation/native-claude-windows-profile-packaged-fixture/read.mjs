import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [release, home, marker, expectedGroup] = process.argv.slice(2);
assert.equal(process.platform, "win32");
assert.equal(await fs.realpath(process.execPath), path.join(release, "node", "node.exe"));
assert.equal(await fs.realpath(process.cwd()), home);
assert.match(path.basename(path.dirname(home)), /^cc-claude-win-fixture-[a-f0-9]{32}$/u);
assert.equal(process.env.HOME, home);
assert.equal(process.env.USERPROFILE, home);
assert.equal(process.env.APPDATA, path.join(home, "AppData", "Roaming"));
assert.equal(process.env.LOCALAPPDATA, path.join(home, "AppData", "Local"));
assert.equal(process.env.CLAUDE_CONFIG_DIR, undefined);
assert.equal(process.env.CODEX_HOME, undefined);
for (const scope of ["net", "child", "worker", "addon", "ffi"]) {
  assert.equal(process.permission.has(scope), false, `${scope} authority is unavailable`);
}
assert.equal(process.permission.has("fs.read", home), true);
assert.equal(process.permission.has("fs.read", release), true);
assert.equal(process.permission.has("fs.write", home), false);
assert.equal(process.permission.has("fs.write", release), false);
assert.equal(process.permission.has("fs.read", path.dirname(path.dirname(release))), false);
assert.equal(process.permission.has("fs.read", path.dirname(home)), false);

const listing = path.join(release, "node_modules/openclaw/dist/extensions/anthropic/session-catalog-listing.js");
const { listClaudeSessionCatalog } = await import(pathToFileURL(listing));
assert.equal(typeof listClaudeSessionCatalog, "function");
let nodeAuthorityAccess = 0;
const runtime = new Proxy({}, { get(_target, capability) {
  nodeAuthorityAccess++;
  throw new Error(`Unexpected runtime capability ${String(capability)}`);
} });

async function discover(allowProcessHomeFallback) {
  const published = [];
  const pending = [];
  const result = await listClaudeSessionCatalog({ runtime,
    query: { hostIds: ["gateway:local"], limitPerHost: 8 }, allowProcessHomeFallback,
    onHost: host => published.push(host), waitUntil: promise => pending.push(promise) });
  await Promise.all(pending);
  assert.deepEqual(published, result.hosts);
  return result.hosts;
}

const hosts = await discover(true);
assert.equal(hosts.length, 1);
const [host] = hosts;
assert.equal(host.hostId, "gateway:local");
assert.equal(host.kind, "gateway");
assert.equal(host.connected, true);
assert.equal(host.error, undefined);
assert.equal(host.sessions.length, 3);
const desktop = host.sessions.find(row => row.threadId === `${marker}-desktop`);
const unrelated = host.sessions.find(row => row.threadId === `${marker}-unrelated`);
const cli = host.sessions.find(row => row.threadId === `${marker}-cli`);
assert.equal(desktop?.source, "claude-desktop");
assert.equal(desktop?.customGroup, expectedGroup);
assert.equal(unrelated?.source, "claude-desktop");
assert.ok(!Object.hasOwn(unrelated, "customGroup"));
assert.equal(cli?.source, "claude-cli");
assert.ok(!Object.hasOwn(cli, "customGroup"));
assert.ok(host.sessions.every(row => !Object.hasOwn(row, "filePath")));

const fallbackDenied = await discover(false);
assert.deepEqual(fallbackDenied, []);
process.env.CLAUDE_CONFIG_DIR = path.join(home, ".claude");
const cliOnly = await discover(false);
assert.equal(cliOnly.length, 1);
assert.equal(cliOnly[0].hostId, "gateway:local");
assert.equal(cliOnly[0].sessions.length, 3);
assert.ok(cliOnly[0].sessions.every(row => row.source === "claude-cli" && !Object.hasOwn(row, "customGroup")));
assert.equal(nodeAuthorityAccess, 0);

console.log(JSON.stringify({ exactLocalClaudeCatalog: true, marker, hostId: host.hostId,
  nativeCliRows: 1, desktopRows: 2, group: desktop.customGroup,
  groupLimitedToMatchingDesktopId: true, localPhysicalPathsNotPublished: true, fallbackDenied: true,
  explicitCliDirectoryDisablesDesktopOverlay: true, remoteHostRequests: nodeAuthorityAccess,
  storeWritePermission: false, packageWritePermission: false }));
