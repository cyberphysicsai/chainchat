import "./loopback.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import dns from "node:dns/promises";
import { readFileSync, realpathSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";

const runtime = path.resolve(process.env.CC_TALK_FIXTURE_BROKER_ENTRY, "..", "..", "..", "..");
const cli = path.join(runtime, "openclaw.mjs");
const catalog = "official-external-plugin-catalog-hosted-Htcb6Cxb.mjs";
const fetchGuard = "fetch-guard-B_7-F5Lc.mjs";
const ssrf = "ssrf-BzkUH7oD.mjs";
const ownerHashes = {
  [catalog]: "f913a08ff2a19db398bfc682fd9321c24f4ba0961f703b9b141920fd6c86cbc7",
  "fetch-guard-C0TnyfyA.mjs": "f97595d2210a10609f89ba85b9396d0c3bf10f9254e3813452848c4fc4c3caa8",
  [fetchGuard]: "b905b290e513cfe84e7a7baefb4dd4bcf47c8105a030dbafa913e6ac920345a6",
  [ssrf]: "a73e4048c58852ff52eb79d327a125d410e3551c20fe66e6e5c4f52ab410a2dd",
};

function matchesOfficialCatalogLookup(host, options, frames) {
  if (host !== "clawhub.ai" || options === null || typeof options !== "object" ||
      Object.keys(options).length !== 1 || options.all !== true) return false;
  const lookup = frames.findIndex((frame) => frame.name === ssrf && frame.line === 5);
  const fetch = frames.findIndex((frame) => frame.name === fetchGuard);
  const feed = frames.findIndex((frame) =>
    frame.name === catalog && frame.line === 3 && frame.column >= 8056 && frame.column <= 8094);
  return lookup >= 0 && fetch > lookup && feed > fetch;
}

if (isMainThread && process.argv.length === 4 &&
    path.resolve(process.argv[1]).toLowerCase() === cli.toLowerCase() &&
    process.argv[2] === "gateway" && process.argv[3] === "run") {
  const pinnedUrls = new Map();
  for (const [name, signature] of Object.entries(ownerHashes)) {
    const file = path.join(runtime, "dist", name);
    try {
      assert.equal(realpathSync(file), file);
      assert.equal(createHash("sha256").update(readFileSync(file)).digest("hex"), signature);
    } catch {
      process.stderr.write("CC_XAI_CATALOG_OWNER_PIN_REFUSED\n");
      throw new Error("The isolated catalog owner did not match its exact packaged identity");
    }
    pinnedUrls.set(pathToFileURL(file).href, name);
  }
  function ownerFrames() {
    const frames = [];
    for (const frame of (new Error().stack ?? "").split("\n").slice(1, 14)) {
      const parsed = /(file:\/\/\/[^()\r\n]+):(\d{1,7}):(\d{1,7})\)?$/u.exec(frame);
      if (!parsed) continue;
      const name = pinnedUrls.get(parsed[1]);
      if (name) frames.push({ name, line: Number(parsed[2]), column: Number(parsed[3]) });
    }
    return frames;
  }

  let offlineReported = false;
  const guardedLookup = dns.lookup;
  dns.lookup = async function (host, options) {
    if (!matchesOfficialCatalogLookup(host, options, ownerFrames())) {
      return Reflect.apply(guardedLookup, this, [host, options]);
    }
    if (!offlineReported) {
      offlineReported = true;
      process.stderr.write("CC_XAI_OFFICIAL_PLUGIN_CATALOG_OFFLINE\n");
    }
    // Preserve normal DNS failure behavior without sending a resolver request.
    throw Object.assign(new Error("The official plugin catalog is offline in this fixture"), { code: "ENOTFOUND" });
  };
  syncBuiltinESMExports();
}
