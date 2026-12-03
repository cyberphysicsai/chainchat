import assert from "node:assert/strict";
import child from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import net from "node:net";
import threads from "node:worker_threads";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

export function installLoopbackGuard(chrome) {
  let admittedServer;
  let endpoint;
  let bound = false;
  let denied = 0;
  const deniedByOperation = Object.create(null);
  const refuse = (operation) => {
    denied++;
    deniedByOperation[operation] = (deniedByOperation[operation] ?? 0) + 1;
    throw new Error("The hosted component guard refused an operation outside its owned process or loopback endpoint");
  };
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (...args) {
    if (this !== admittedServer || bound || args[0] !== 0 || args[1] !== "127.0.0.1") return refuse("listen");
    bound = true;
    this.prependOnceListener("listening", () => {
      const address = this.address();
      assert.ok(address?.address === "127.0.0.1" && address.port > 0);
      endpoint = address.port;
    });
    return Reflect.apply(listen, this, args);
  };
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...incoming) {
    const args = Array.isArray(incoming[0]) ? incoming[0] : incoming;
    const [first, host] = args;
    const options = typeof first === "number" ? { port: first, host } : first;
    if (!endpoint) return refuse("tcp-before-bind");
    if (options?.host !== "127.0.0.1") return refuse("tcp-other-host-or-shape");
    if (Number(options.port) !== endpoint) return refuse("tcp-other-port");
    if (options.path !== undefined || options.socketPath !== undefined) return refuse("tcp-socket-path");
    return Reflect.apply(connect, this, incoming);
  };
  const literalLookup = dns.lookup;
  const literalLookupAsync = dns.promises.lookup;
  for (const owner of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
    for (const name of ["lookup", "lookupService", "resolve", "resolve4", "resolve6", "resolveAny", "resolveCaa",
      "resolveCname", "resolveMx", "resolveNaptr", "resolveNs", "resolvePtr", "resolveSoa", "resolveSrv",
      "resolveTlsa", "resolveTxt", "reverse"]) {
      if (typeof owner[name] !== "function") continue;
      owner[name] = function (host, ...args) {
        const lookup = owner === dns ? literalLookup : owner === dns.promises ? literalLookupAsync : undefined;
        if (name !== "lookup" || host !== "127.0.0.1" || !lookup) return refuse("dns");
        return Reflect.apply(lookup, this, [host, ...args]);
      };
    }
  }
  dgram.createSocket = () => refuse("udp");
  threads.Worker = class { constructor() { refuse("worker"); } };
  const spawn = child.spawn;
  let chromiumStarted = false;
  child.spawn = function (command, args, ...options) {
    if (chromiumStarted || typeof command !== "string" || !path.isAbsolute(command) ||
        path.resolve(command).toLowerCase() !== chrome.toLowerCase() ||
        !Array.isArray(args) || !args.includes("--remote-debugging-pipe") ||
        !args.includes("--use-fake-device-for-media-stream") ||
        !args.includes("--proxy-server=http://127.0.0.1:" + endpoint)) return refuse("spawn");
    chromiumStarted = true;
    return Reflect.apply(spawn, this, [command, args, ...options]);
  };
  for (const method of ["exec", "execFile", "execSync", "execFileSync", "spawnSync", "fork"]) {
    child[method] = () => refuse("other-child");
  }
  syncBuiltinESMExports();
  return {
    ownServer(server) {
      assert.equal(admittedServer, undefined);
      admittedServer = server;
    },
    denied: () => denied,
    deniedByOperation: () => ({ ...deniedByOperation }),
  };
}
