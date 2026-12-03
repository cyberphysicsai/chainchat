import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [releaseArg, probeRootArg] = process.argv.slice(2);
assert.equal(process.argv.length, 4);
const [release, privateRoot] = await Promise.all([fs.realpath(releaseArg), fs.realpath(probeRootArg)]);
const outer = await fs.realpath(process.env.CC_TALK_FIXTURE_SCRATCH);
assert.equal(process.platform, "win32");
assert.equal(path.dirname(privateRoot), outer);
assert.match(path.basename(privateRoot), /^loader-probe-[a-zA-Z0-9]+$/u);
for (const name of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "OPENCLAW_HOME"]) {
  assert.equal(await fs.realpath(process.env[name]), privateRoot);
}
assert.equal(await fs.realpath(process.cwd()), privateRoot);
assert.equal(process.env.OPENCLAW_STATE_DIR, path.join(privateRoot, "state"));
assert.equal(process.env.OPENCLAW_CONFIG_PATH, path.join(privateRoot, "state", "openclaw.json"));
assert.equal(await fs.realpath(process.execPath), path.join(release, "node", "node.exe"));

const host = path.join(release, "node_modules", "openclaw");
const plugin = path.join(release, "chainchat");
const python = path.join(release, "python", "python.exe");
assert.equal(process.env.CHAINCHAT_PLUGIN_DIR, plugin);
assert.equal(process.env.CHAINCHAT_PYTHON, python);
const expected = {
  "release-manifest.json": "6775786b9fa466c9bea148586b3df5fecb13e41f77e3c19d07074d12579c88f3",
  "chainchat/index.js": "a52b481c13f3e213de7de8f0267c6fa2179711f994a83cfd0dc9089a543806a8",
  "node_modules/openclaw/dist/loader-runtime-load-Cq-cfpqN.mjs": "4171faad405d3c2588f8d4668260673c30a91f93a98c1f2f6aa32813cae46c1b",
  "node_modules/openclaw/dist/loader-runtime-load-BNcN6z04.mjs": "7b34df0bb40e19973171a5b9cb1f6b6d6f4060dfe6a44c2548c3a9e7e79b8a34",
};
for (const [member, digest] of Object.entries(expected)) {
  assert.match(digest, /^[a-f0-9]{64}$/u, "Installed loader probe requires exact Windows package pins");
  const file = path.join(release, member);
  assert.equal(await fs.realpath(file), file);
  assert.equal(createHash("sha256").update(await fs.readFile(file)).digest("hex"), digest);
}

const names = ["Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError", "AggregateError", "AssertionError",
  "AbortError", "FsSafeError", "PluginLoadFailureError"];
const codes = ["ENOENT", "EACCES", "EPERM", "EBUSY", "ENOSPC", "EEXIST", "EINVAL", "ENAMETOOLONG",
  "MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED", "ERR_DLOPEN_FAILED",
  "ERR_UNSUPPORTED_ESM_URL_SCHEME", "ERR_UNKNOWN_FILE_EXTENSION", "ERR_IMPORT_ATTRIBUTE_MISSING",
  "ERR_INVALID_ARG_TYPE", "ERR_INVALID_URL", "ERR_REQUIRE_ESM", "ERR_REQUIRE_ASYNC_MODULE",
  "ERR_WORKER_OUT_OF_MEMORY", "ERR_ACCESS_DENIED", "ERR_INVALID_STATE", "ERR_ASSERTION"];
const causes = [
  ["boundary-denied", /The Talk fixture rejected an unowned boundary operation/u],
  ["native-capture-owner", /Plugin native ESM capture has no live workspace owner/u],
  ["native-source-digest", /source digest|module (?:source|entry) changed after (?:capture|validation)/iu],
  ["native-file-boundary", /fs-safe|openBeneath|native helper (?:is )?unavailable/iu],
  ["module-not-found", /cannot find (?:package|module)|could not resolve module/iu],
  ["sdk-export", /does not provide an export named|not defined by ["']exports["']/iu],
  ["esm-url-scheme", /only URLs with a scheme|unsupported ESM URL scheme/iu],
  ["module-syntax", /unexpected token|cannot use import statement outside a module/iu],
  ["initialization-order", /before initialization|circular import|require cycle/iu],
  ["plugin-module-loading", /Plugin module loading/iu],
  ["artifact-capture", /cannot capture|required file.*capture|plugin artifact|captured module/iu],
  ["native-addon", /not a valid Win32 application|cannot load native (?:binding|addon)|specified module could not be found/iu],
  ["path-length", /filename or extension is too long|path too long/iu],
  ["permissions", /access is denied|permission denied|operation not permitted/iu],
];
const sites = [
  ["chainchat-entry", "/chainchat/index.js"],
  ["loader-implementation", "/loader-runtime-load-bncn6z04.mjs"],
  ["loader-wrapper", "/loader-runtime-load-cq-cfpqn.mjs"],
  ["sdk", "/dist/plugin-sdk/"],
  ["native-fs", "/@openclaw/fs-safe/"],
  ["jiti", "/jiti/"],
  ["node-esm", "node:internal/modules/esm/"],
  ["node-cjs", "node:internal/modules/cjs/"],
];
const candidatePhases = ["prepare", "evaluate", "register"];
const own = (value, key) => Object.getOwnPropertyDescriptor(value, key)?.value;
const known = (value, members) => members.includes(value) ? value : "other";
function describeError(thrown) {
  const inspected = [];
  const visited = new Set();
  let current = thrown;
  while (current && typeof current === "object" && inspected.length < 4 && !visited.has(current)) {
    visited.add(current);
    const message = own(current, "message");
    const stack = own(current, "stack");
    const foundCode = own(current, "code");
    const foundSyscall = own(current, "syscall");
    const inheritedName = Object.getPrototypeOf(current);
    const messageText = typeof message === "string" ? message.slice(0, 4096) : "";
    const stackText = typeof stack === "string" ? stack.slice(0, 8192).replaceAll("\\", "/").toLowerCase() : "";
    const nativeName = own(current, "name") ?? (inheritedName ? own(inheritedName, "name") : undefined);
    inspected.push({
      name: known(nativeName, names),
      code: typeof foundCode === "string" ? known(foundCode, codes) : "absent",
      operation: typeof foundSyscall === "string"
        ? known(foundSyscall, ["open", "stat", "lstat", "realpath", "mkdir", "rename", "readlink", "copyfile", "spawn"])
        : "absent",
      causes: causes.filter(([, match]) => match.test(messageText)).map(([category]) => category),
      sites: sites.filter(([, part]) => stackText.includes(part)).map(([category]) => category),
    });
    current = own(current, "cause");
  }
  return { valueType: typeof thrown, inspected };
}

const workspace = path.join(privateRoot, "workspace");
await fs.mkdir(workspace, { mode: 0o700 });
const config = {
  agents: { defaults: { workspace } },
  plugins: {
    enabled: true, allow: ["chainchat"], load: { paths: [plugin] }, slots: { memory: "none" },
    entries: { chainchat: { enabled: true, hooks: {
      allowPromptModification: true, allowConversationAccess: true,
    }, config: { pythonBin: python } } },
  },
};
await fs.mkdir(process.env.OPENCLAW_STATE_DIR, { mode: 0o700 });
await fs.writeFile(process.env.OPENCLAW_CONFIG_PATH, JSON.stringify(config), { flag: "wx", mode: 0o600 });
const facts = { trace: [], record: "absent", diagnosticCodes: [], methodOwned: false };
const noop = () => {};
let calls = 0;
try {
  const { loadOpenClawPluginsAsync } = await import(pathToFileURL(path.join(host, "dist", "loader-runtime-load-Cq-cfpqN.mjs")).href);
  const registry = await loadOpenClawPluginsAsync({
    config, activationSourceConfig: config, env: process.env, workspaceDir: workspace,
    activate: false, runtimeSideEffects: true, cache: false, preferBuiltPluginArtifacts: true,
    channelPluginLoadIntent: "full", onlyPluginIds: ["chainchat"],
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    startupTrace: {
      detail: noop,
      run(name, run) {
        if (name !== "plugins.gateway-load.plugin.chainchat") return run();
        const phase = candidatePhases[calls++] ?? "other";
        const fail = (error) => {
          if (facts.trace.length < 4) {
            try { facts.trace.push({ phase, outcome: "error", error: describeError(error) }); }
            catch { facts.trace.push({ phase, outcome: "uninspectable-error" }); }
          }
          throw error;
        };
        const success = (result) => {
          if (facts.trace.length < 4) facts.trace.push({ phase, outcome: "returned" });
          return result;
        };
        let result;
        try { result = run(); } catch (error) { return fail(error); }
        return result instanceof Promise ? result.then(success, fail) : success(result);
      },
    },
  });
  const record = registry.plugins.find((entry) => entry.id === "chainchat");
  facts.record = record ? known(record.status, ["loaded", "disabled", "error"]) : "absent";
  facts.methodOwned = typeof registry.gatewayHandlers?.["chainchat.status"] === "function";
  facts.diagnosticCodes = [...new Set(registry.diagnostics.filter((row) => row.pluginId === "chainchat")
    .map((row) => row.errorCode).filter((code) => codes.includes(code)))].slice(0, 6);
} catch (error) {
  facts.topError = describeError(error);
}

console.log(JSON.stringify({ talkStockLoaderProbe: facts }));
