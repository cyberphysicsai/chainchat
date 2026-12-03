import assert from "node:assert/strict";
import dgram from "node:dgram";
import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";

const raw = process.env.CC_TALK_FIXTURE_PORTS;
assert.match(raw ?? "", /^\d{1,5},\d{1,5}$/u);
const ports = raw.split(",").map(Number);
assert.ok(ports.every((port) => port >= 1024 && port <= 65535) && ports[0] !== ports[1]);

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function restrictedConnect(...incoming) {
  const args = Array.isArray(incoming[0]) ? incoming[0] : incoming;
  const [first, second] = args;
  const options = typeof first === "number" ? { port: first, host: second } : first;
  if (
    !options || typeof options !== "object" || options.path ||
    options.host !== "127.0.0.1" || !ports.includes(Number(options.port))
  ) {
    throw new Error("Fixture rejected an unexpected outbound Node socket");
  }
  return Reflect.apply(connect, this, incoming);
};

function denyResolution() {
  throw new Error("Fixture rejected an unexpected Node DNS operation");
}
for (const owner of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
  for (const name of [
    "lookup", "lookupService", "resolve", "resolve4", "resolve6", "resolveAny", "resolveCaa",
    "resolveCname", "resolveMx", "resolveNaptr", "resolveNs", "resolvePtr", "resolveSoa", "resolveSrv",
    "resolveTlsa", "resolveTxt", "reverse",
  ]) {
    if (typeof owner[name] === "function") owner[name] = denyResolution;
  }
}
dgram.createSocket = function restrictDatagrams() {
  throw new Error("Fixture rejected an unexpected Node datagram socket");
};
syncBuiltinESMExports();
