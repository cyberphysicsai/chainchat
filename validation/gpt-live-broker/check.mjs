import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { installLoopbackGuard } from "./loopback-guard.mjs";

// Invoke only inside the disposable hosted Windows Job with a verified release,
// provisioned Playwright Core/Chromium and owned home/TEMP. No Gateway is started.
const [releaseInput, playwrightInput, chromeInput, scratchInput] = process.argv.slice(2);
assert.equal(process.argv.length, 6);
const [release, playwright, chrome, scratch] = await Promise.all(
  [releaseInput, playwrightInput, chromeInput, scratchInput].map((arg) => fs.realpath(arg)),
);
assert.equal(process.platform, "win32");
assert.match(path.basename(scratch), /^cc-gpt-live-broker-[0-9a-f]{32}$/u);
for (const field of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR"]) {
  assert.equal(await fs.realpath(process.env[field]), scratch);
}
assert.equal(await fs.realpath(process.execPath), path.join(release, "node", "node.exe"));
assert.equal(path.basename(playwright), "index.mjs");
assert.equal(path.basename(chrome), "chrome.exe");
const files = {
  "release-manifest.json": "897f25269ecc218ca96d61659971544b1b1a4b9262b4e4dd1b6cbab21000e130",
  "node_modules/openclaw/dist/extensions/openai/realtime-quicksilver-session.js": "2b133ed3cb367b5a0b1ff63f70541f197230d9c23126061603426e08c74b440a",
  "node_modules/openclaw/dist/realtime-quicksilver-session-W74gTjp2.mjs": "fd00fa8d5203dd9cbe8209abd4fb7b2028b7de25fd982440a5d8d75567b5ac79",
  "node_modules/openclaw/dist/extensions/openai/realtime-host.js": "a30686820e351c9b894e6bcfdc7eab5577386f752f7d9e47377c6137b5944d5f",
  "node_modules/openclaw/dist/realtime-host-BYp5zWqX.mjs": "7315c264e57c5132b5931d2daf512f587504be831ffe454c74f60f1a95ec12b8",
  "node_modules/openclaw/dist/realtime-live-api-BKQXaF0s.mjs": "d607143e5576f67865821f6fc3efae62ff035d241eda0bd72e7209e77039f5db",
  "node_modules/openclaw/dist/realtime-quicksilver-delegation-controller-DIt9ytCt.mjs": "9aee46ebe1b96ec1ed9f6bb8440a299f181bc54615774c9503b55145e540a093",
};
for (const [member, expected] of Object.entries(files)) {
  const file = path.join(release, member);
  assert.equal(await fs.realpath(file), file);
  assert.equal(createHash("sha256").update(await fs.readFile(file)).digest("hex"), expected);
}
const runtime = path.join(release, "node_modules", "openclaw");
const extensionDir = path.join(runtime, "dist", "extensions", "openai");
const transportGuard = installLoopbackGuard(chrome);
const { createOpenAIQuicksilverBrowserSessionBroker, OPENAI_QUICKSILVER_OFFER_PATH } =
  await import(pathToFileURL(path.join(extensionDir, "realtime-quicksilver-session.js")).href);
const { openAIRealtimeHost } = await import(pathToFileURL(path.join(extensionDir, "realtime-host.js")).href);
const { chromium } = await import(pathToFileURL(playwright).href);
const { WebSocket, WebSocketServer } = createRequire(path.join(runtime, "package.json"))("ws");

const model = "gpt-live-1";
const localCallId = "cc_fixture_browser_live_call";
const publicBase = "https://api.openai.com/v1/live/sessions";
const publicAttach = "wss://api.openai.com/v1/live/sessions/" + localCallId + "/attach";
const credential = "cc-fixture-only-" + randomUUID();
const firstSpeech = "Read the first disposable example.";
const latestSpeech = "Use the second disposable example instead.";
const obsoleteResult = "The old synthetic result must stay suppressed.";
const finalResult = "The latest synthetic result is ready.";
const voices = [];
const providerTrace = [];
const replies = [];
const intercepted = { offer: 0, ws: 0, blockedBrowser: 0, deniedProvider: 0, deniedCallee: 0 };
let browser, peerPage, sideband, broker, origin, fixtureFailure;
const proxyDenials = {
  startup: { connect: 0, absoluteTarget: 0 },
  active: { connect: 0, absoluteTarget: 0 },
};
let browserOriginVerified = false;
const countProxyDenials = ({ connect, absoluteTarget }) => connect + absoluteTarget;
const countAllProxyDenials = () => countProxyDenials(proxyDenials.startup) + countProxyDenials(proxyDenials.active);
const recordProxyDenial = (kind) => { proxyDenials[browserOriginVerified ? "active" : "startup"][kind]++; };
let iceOffer;
let offerResult;
let servedBrowserPages = 0;
let mountedBrowserPages = 0;
let readyFakeMediaPeers = 0;
let stage = "open-owned-loopback";

function boundedFailure(error) {
  fixtureFailure ??= error;
}

function sendSideband(value) {
  assert.ok(sideband?.readyState === WebSocket.OPEN);
  sideband.send(JSON.stringify(value));
}

async function waitFor(predicate, label) {
  const started = performance.now();
  while (performance.now() - started < 9_000) {
    if (fixtureFailure) throw new Error("The owned transport failed");
    const value = await predicate();
    if (value) return value;
    await delay(30);
  }
  throw new Error(label);
}

function onlyLoopbackIce(description) {
  const lines = description.split(/\r?\n/u);
  const candidates = lines.filter((line) => line.startsWith("a=candidate:"));
  assert.ok(candidates.length && candidates.every((line) =>
    /^(?:a=candidate:\S+\s+\d+\s+(?:udp|tcp)\s+\d+\s+(?:127\.0\.0\.1|::1)\s+\d+\s+typ host)(?:\s|$)/iu.test(line)));
  assert.ok(lines.filter((line) => /^c=|^a=rtcp:\d+\s/u.test(line)).every((line) =>
    / IN IP[46] (?:127\.0\.0\.1|::1|0\.0\.0\.0|::)$/u.test(line.replace(/^c=/u, " "))));
}

// Retain only candidates on the owned host loopback. Neither browser peer uses STUN/TURN.
async function peerProgram(expectedOrigin) {
  if (location.origin !== expectedOrigin || !isSecureContext ||
      (await navigator.permissions.query({ name: "microphone" })).state !== "granted") return false;
  // Chromium requires media permission for loopback ICE. The owning spawn guard
  // requires Chromium's fake device, and permission is for this one origin only.
  const capture = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
  window.addEventListener("pagehide", () => capture.getTracks().forEach((track) => track.stop()), { once: true });
  const tracks = capture.getTracks();
  if (tracks.length !== 1 || tracks[0].kind !== "audio" || tracks[0].readyState !== "live") return false;
  window.fixturePeer = new RTCPeerConnection({ iceServers: [] });
  window.fixtureAudio = new AudioContext();
  const stream = window.fixtureAudio.createMediaStreamDestination();
  const oscillator = window.fixtureAudio.createOscillator();
  oscillator.connect(stream);
  oscillator.start();
  window.fixtureLocal = stream.stream;
  for (const track of window.fixtureLocal.getAudioTracks()) {
    window.fixturePeer.addTrack(track, window.fixtureLocal);
  }
  window.fixturePeer.ontrack = ({ streams }) => {
    const output = document.createElement("audio");
    output.muted = true;
    output.srcObject = streams[0];
    document.body.append(output);
    void output.play();
  };
  window.fixtureGather = async () => {
    const peer = window.fixturePeer;
    if (peer.iceGatheringState !== "complete") {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(reject, 7_000);
        peer.addEventListener("icegatheringstatechange", () => {
          if (peer.iceGatheringState === "complete") {
            clearTimeout(timer);
            resolve();
          }
        });
      });
    }
    const lines = peer.localDescription.sdp.split("\r\n");
    const isLoopback = (line) => / (?:127\.0\.0\.1|::1) \d+ typ host(?: |$)/u.test(line);
    const candidates = lines.filter((line) => line.startsWith("a=candidate:"));
    window.fixtureIceCandidateCounts = {
      loopback: candidates.filter(isLoopback).length,
      total: candidates.length,
    };
    return lines.filter((line) => !line.startsWith("a=candidate:") || isLoopback(line))
      .map((line) => line.startsWith("c=") ? "c=IN IP4 0.0.0.0"
        : /^a=rtcp:\d+ IN IP[46] /u.test(line) ? line.replace(/ IN IP[46] \S+$/u, " IN IP4 0.0.0.0") : line)
      .join("\r\n");
  };
  window.fixtureReceivedOnLoopback = async () => {
    const stats = await window.fixturePeer.getStats();
    const rows = [...stats.values()];
    const transport = rows.find((item) => item.type === "transport" && item.selectedCandidatePairId);
    const pair = stats.get(transport?.selectedCandidatePairId);
    const local = stats.get(pair?.localCandidateId);
    const remote = stats.get(pair?.remoteCandidateId);
    const literalHost = (candidate) => candidate?.candidateType === "host" &&
      (candidate.address === "127.0.0.1" || candidate.address === "::1");
    const received = rows.find((item) => item.type === "inbound-rtp" && item.kind === "audio");
    return literalHost(local) && literalHost(remote) && (received?.packetsReceived ?? 0) > 0;
  };
  return true;
}

const websocketServer = new WebSocketServer({ noServer: true, maxPayload: 8192 });
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.socket.remoteAddress, "127.0.0.1");
    // Chromium routes HTTP via this same port. There is no forwarding socket or CONNECT tunnel.
    if (typeof req.url === "string" && !req.url.startsWith("/")) {
      let target;
      try { target = new URL(req.url); } catch {}
      const browserRoute = target && !target.search && !target.hash &&
        !target.username && !target.password && target.origin === origin &&
        ((req.method === "GET" && ["/caller", "/peer", "/favicon.ico"].includes(target.pathname)) ||
         (req.method === "POST" && target.pathname === OPENAI_QUICKSILVER_OFFER_PATH));
      if (!browserRoute) {
        recordProxyDenial("absoluteTarget");
        return res.writeHead(403).end();
      }
      req.url = target.pathname;
    }
    if (req.method === "GET" && ["/caller", "/peer"].includes(req.url)) {
      servedBrowserPages++;
      return res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end("<!doctype html><meta charset=utf-8><title>Owned WebRTC probe</title><body></body>");
    }
    if (req.method === "GET" && req.url === "/favicon.ico") return res.writeHead(204).end();
    if (req.url === OPENAI_QUICKSILVER_OFFER_PATH) {
      assert.equal(req.method, "POST");
      assert.ok(req.headers.authorization !== "Bearer " + credential);
      intercepted.offer++;
      await broker.handler(req, res);
      return;
    }
    if (req.method === "POST" && req.url === "/fixture/live/sessions") {
      assert.equal(req.headers.authorization, "Bearer " + credential);
      assert.equal(providerTrace.length, 0);
      const input = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        assert.ok(bytes < 65_536);
        input.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(input).toString("utf8"));
      assert.equal(body.session.model, model);
      assert.equal(body.session.delegation.type, "client");
      assert.equal(body.transport.type, "webrtc");
      assert.match(body.transport.sdp, /(?:^|\r\n)m=audio /u);
      assert.doesNotMatch(body.transport.sdp, /(?:^|\r\n)m=application /u);
      onlyLoopbackIce(body.transport.sdp);
      const answer = await peerPage.evaluate(async (sdp) => {
        const peer = window.fixturePeer;
        await peer.setRemoteDescription({ type: "offer", sdp });
        await peer.setLocalDescription(await peer.createAnswer());
        await window.fixtureAudio.resume();
        return window.fixtureGather();
      }, body.transport.sdp);
      onlyLoopbackIce(answer);
      providerTrace.push("allocate");
      return res.writeHead(201, { "content-type": "application/json" })
        .end(JSON.stringify({ session: { id: localCallId }, transport: { type: "webrtc", sdp: answer } }));
    }
    if (req.method === "POST" && req.url === "/fixture/live/sessions/" + localCallId + "/hangup") {
      assert.equal(req.headers.authorization, "Bearer " + credential);
      providerTrace.push("hangup");
      return res.writeHead(204).end();
    }
    intercepted.deniedCallee++;
    res.writeHead(404).end();
  } catch (error) {
    boundedFailure(error);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});

server.on("connect", (_req, socket) => {
  recordProxyDenial("connect");
  socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
});

server.on("upgrade", (req, socket, head) => {
  try {
    assert.equal(req.socket.remoteAddress, "127.0.0.1");
    assert.equal(req.url, "/fixture/live/sessions/" + localCallId + "/attach");
    assert.equal(req.headers.authorization, "Bearer " + credential);
    assert.equal(++intercepted.ws, 1);
    websocketServer.handleUpgrade(req, socket, head, (client) => {
      sideband = client;
      providerTrace.push("attach");
      client.on("message", (data, binary) => {
        try {
          assert.equal(binary, false);
          assert.ok(replies.length < 24);
          const frame = JSON.parse(data.toString("utf8"));
          replies.push(frame);
          if (frame.type === "session.close") sendSideband({ type: "session.closed", reason: "close_requested" });
        } catch (error) {
          boundedFailure(error);
        }
      });
      client.on("error", boundedFailure);
    });
  } catch (error) {
    boundedFailure(error);
    socket.destroy();
  }
});

try {
  transportGuard.ownServer(server);
  await once(server.listen(0, "127.0.0.1"), "listening");
  origin = "http://127.0.0.1:" + server.address().port;
  const allowedPaths = new Map([
    [publicBase, "/fixture/live/sessions"],
    [publicBase + "/" + localCallId + "/hangup", "/fixture/live/sessions/" + localCallId + "/hangup"],
  ]);
  broker = createOpenAIQuicksilverBrowserSessionBroker({
    getConfig: () => ({ gateway: { controlUi: { allowedOrigins: [origin] } } }),
    logger: { debug() {}, warn() {} },
    fetchImpl(input, init) {
      const route = allowedPaths.get(input);
      if (!route || init?.method !== "POST" || new Headers(init.headers).get("authorization") !== "Bearer " + credential) {
        intercepted.deniedProvider++;
        throw new Error("Unowned provider API operation");
      }
      return fetch(origin + route, { ...init, redirect: "error" });
    },
    webSocketFactory(input, options) {
      if (input !== publicAttach || new Headers(options?.headers).get("authorization") !== "Bearer " + credential) {
        intercepted.deniedProvider++;
        throw new Error("Unowned provider attach operation");
      }
      return new WebSocket(origin.replace("http:", "ws:") + "/fixture/live/sessions/" + localCallId + "/attach",
        { ...options, followRedirects: false });
    },
  }, openAIRealtimeHost);

  stage = "start-owned-browser-peers";
  browser = await chromium.launch({
    executablePath: chrome, headless: true,
    env: process.env,
    args: ["--disable-background-networking", "--disable-component-update", "--disable-quic",
      "--proxy-server=" + origin, "--proxy-bypass-list=<-loopback>",
      "--no-first-run", "--disable-features=MediaRouter,WebRtcHideLocalIpsWithMdns",
      "--allow-loopback-in-peer-connection", "--use-fake-device-for-media-stream",
      "--autoplay-policy=no-user-gesture-required"],
  });
  const context = await browser.newContext({ serviceWorkers: "block" });
  const ownedPaths = new Set([
    "GET " + origin + "/caller", "GET " + origin + "/peer", "GET " + origin + "/favicon.ico",
    "POST " + origin + OPENAI_QUICKSILVER_OFFER_PATH,
  ]);
  await context.route("**/*", async (route) => {
    const request = route.request();
    const permitted = ownedPaths.has(request.method() + " " + request.url());
    if (permitted) await route.continue();
    else {
      intercepted.blockedBrowser++;
      await route.abort();
    }
  });
  const caller = await context.newPage();
  peerPage = await context.newPage();
  const pages = await Promise.all([
    caller.goto(origin + "/caller", { timeout: 10_000 }),
    peerPage.goto(origin + "/peer", { timeout: 10_000 }),
  ]);
  const titles = await Promise.all([caller.title(), peerPage.title()]);
  mountedBrowserPages = pages.filter((page, index) =>
    page?.status() === 200 && titles[index] === "Owned WebRTC probe").length;
  assert.equal(mountedBrowserPages, 2);
  assert.equal(servedBrowserPages, 2);
  browserOriginVerified = true;
  stage = "permit-fake-microphone-at-owned-browser-origin";
  await context.grantPermissions(["microphone"], { origin });
  const mediaPeers = await Promise.all([caller.evaluate(peerProgram, origin), peerPage.evaluate(peerProgram, origin)]);
  readyFakeMediaPeers = mediaPeers.filter((ready) => ready === true).length;
  assert.equal(readyFakeMediaPeers, 2);

  stage = "stock-browser-session-reservation";
  let settleFirst;
  const firstAccepted = new Promise((resolve) => { settleFirst = resolve; });
  const runAgentConsult = ({ prompt, signal }) => {
    assert.ok(voices.length < 2);
    voices.push({ prompt, signal });
    return voices.length === 1 ? firstAccepted : Promise.resolve({ text: finalResult });
  };
  let nativeControlBound = false;
  const reservation = await broker.broker.createBrowserSession({
    model, voice: "marin", instructions: "Reply briefly in this browser test.", providerConfig: {},
    runAgentConsult, ownerConnId: "owned-browser-fixture", clientControl: { owner: "gateway" },
    gatewayControl: { bindControl() { nativeControlBound = true; } },
  }, { type: "api-key", token: credential });
  assert.equal(reservation.provider, "openai");
  assert.equal(reservation.transport, "webrtc");
  assert.equal(reservation.offerUrl, OPENAI_QUICKSILVER_OFFER_PATH);
  assert.ok(reservation.clientSecret && reservation.clientSecret !== credential);
  stage = "build-browser-loopback-offer";
  const gathered = await caller.evaluate(async () => {
    const peer = window.fixturePeer;
    let phase = "set-local-description";
    try {
      await peer.setLocalDescription(await peer.createOffer());
      phase = "resume-audio";
      await window.fixtureAudio.resume();
      phase = "wait-for-ice";
      const sdp = await window.fixtureGather();
      return { phase: "gathered", counts: window.fixtureIceCandidateCounts, sdp };
    } catch {
      return { phase };
    }
  });
  assert.ok(["set-local-description", "resume-audio", "wait-for-ice", "gathered"].includes(gathered.phase));
  iceOffer = { phase: gathered.phase };
  assert.equal(gathered.phase, "gathered");
  const { loopback, total } = gathered.counts;
  assert.ok(Number.isSafeInteger(loopback) && Number.isSafeInteger(total) && loopback >= 0 && loopback <= total);
  iceOffer = { ...iceOffer, loopback, total };
  stage = "validate-browser-loopback-offer";
  onlyLoopbackIce(gathered.sdp);
  stage = "post-owned-offer-and-verify-replay";
  const posted = await caller.evaluate(async ({ offerPath, token, sdp }) => {
    async function post() {
      return fetch(offerPath, { method: "POST", redirect: "error", body: sdp,
        headers: { "content-type": "application/sdp", authorization: "Bearer " + token },
        signal: AbortSignal.timeout(14_000) });
    }
    let phase = "initial-post";
    try {
      const response = await post();
      if (response.status !== 200) return { phase, status: [response.status] };
      phase = "apply-answer";
      await window.fixturePeer.setRemoteDescription({ type: "answer", sdp: await response.text() });
      phase = "replay-post";
      const replay = await post();
      await replay.body?.cancel();
      return { phase: "complete", status: [response.status, replay.status] };
    } catch (error) {
      return { phase, failed: error?.name === "TimeoutError" ? "timeout" : "transport-or-peer" };
    }
  }, { offerPath: reservation.offerUrl, token: reservation.clientSecret, sdp: gathered.sdp });
  assert.ok(["initial-post", "apply-answer", "replay-post", "complete"].includes(posted.phase));
  assert.ok(posted.failed === undefined || ["timeout", "transport-or-peer"].includes(posted.failed));
  assert.ok(posted.status === undefined || (Array.isArray(posted.status) && posted.status.length <= 2 &&
    posted.status.every((status) => Number.isInteger(status) && status >= 100 && status <= 599)));
  offerResult = { phase: posted.phase, status: posted.status, failed: posted.failed };
  assert.deepEqual(offerResult.status, [200, 401]);
  assert.deepEqual(providerTrace, ["allocate", "attach"]);
  assert.equal(nativeControlBound, true);
  stage = "wait-for-owned-audio-packets";
  await waitFor(async () => (await caller.evaluate(() => window.fixtureReceivedOnLoopback())) &&
    (await peerPage.evaluate(() => window.fixtureReceivedOnLoopback())),
  "Both browser peers must receive audio on selected literal loopback ICE pairs");

  stage = "stock-sideband-replaces-first-spoken-delegation";
  function spokenTask(text, id, start) {
    sendSideband({ type: "session.input_transcript.delta", delta: text, start_ms: start, end_ms: start + 100 });
    sendSideband({ type: "session.delegation.created", offset_ms: start + 100,
      delegation: { id, type: "delegation", target: "client" } });
  }
  spokenTask(firstSpeech, "fixture_first", 0);
  await waitFor(() => voices.length === 1, "The first spoken delegation must reach the consult seam");
  assert.ok(voices[0].prompt.includes(firstSpeech));
  spokenTask(latestSpeech, "fixture_latest", 200);
  await waitFor(() => voices[0].signal.aborted, "The newer spoken task must retire the prior request");
  settleFirst({ text: obsoleteResult });
  await waitFor(() => voices.length === 2 && replies.some((frame) =>
    frame.type === "session.commentary.append" && frame.delegation_id === "fixture_latest" && frame.content === finalResult),
  "The new task must return only its own result to the stock sideband");
  assert.ok(voices[1].prompt.includes(latestSpeech));
  assert.ok(replies.every((frame) => !JSON.stringify(frame).includes(obsoleteResult)));
  assert.equal(replies.filter((frame) => JSON.stringify(frame).includes(finalResult)).length, 1);

  stage = "verify-stock-release-and-boundary-receipts";
  await broker.broker.cancelBrowserSession(reservation);
  assert.deepEqual(broker.getSessionCounts(), { pending: 0, inFlight: 0, active: 0, reservations: 0 });
  assert.equal(intercepted.offer, 2);
  assert.equal(intercepted.ws, 1);
  const startupProxyDenials = countProxyDenials(proxyDenials.startup);
  const transportGuardDenials = transportGuard.denied() + countAllProxyDenials();
  // Browser process traffic may reach the rejecting proxy independently of the
  // owned pages. Both startup and active rejections remain in the receipt.
  // Document traffic must pass the separate exact request boundary above.
  assert.equal(intercepted.deniedCallee + intercepted.deniedProvider + intercepted.blockedBrowser +
    transportGuard.denied(), 0);
  assert.ok(!fixtureFailure);
  console.log(JSON.stringify({
    exactPackagedGptLiveBroker: true, actualBrowserLoopbackAudio: true, offerCredentialReplayDenied: true,
    sidebandSyntheticCalls: voices.length, nativeControlBound, replacementAbortedFirst: true,
    oldResultSuppressed: true, latestResultAppendedOnce: true, stockCloseReleasedAllReservations: true,
    scope: "provider-component-no-gateway", externalService: false, transportGuardDenials,
    exactLoopbackSelectedIcePairs: true, readyFakeMediaPeers, startupProxyDenials, proxyDenials,
    unexpectedDocumentRequests: intercepted.blockedBrowser, brokerTransportDenials: transportGuard.denied(),
  }));
} catch {
  console.error(JSON.stringify({
    checkFailed: true, stage, mountedBrowserPages, servedBrowserPages, readyFakeMediaPeers, iceOffer, offerResult,
    intercepted, providerTrace, consultCount: voices.length,
    transportGuardDenials: transportGuard.denied() + countAllProxyDenials(),
    nodeDenials: transportGuard.deniedByOperation(), proxyDenials,
  }));
  process.exitCode = 1;
} finally {
  await broker?.cleanup().catch(() => { process.exitCode = 1; });
  await browser?.close().catch(() => { process.exitCode = 1; });
  for (const socket of websocketServer.clients) socket.terminate();
  websocketServer.close();
  if (server.listening) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
