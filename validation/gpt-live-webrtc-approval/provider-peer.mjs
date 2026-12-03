import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer as createHttpsServer } from "node:https";
import { pathToFileURL } from "node:url";
import { onlyLoopbackIce, peerProgram } from "./media-loopback.mjs";

const logicalHost = "api.openai.com";
const livePath = "/v1/live/sessions";
export const brokerOfferPath = "/plugins/openai/realtime/calls";

export async function createLiveProvider({ key, cert, WebSocketServer, credential, voiceModel }) {
  const callId = "cc_live_" + randomUUID().replaceAll("-", "");
  const attachPath = livePath + "/" + callId + "/attach";
  const hangupPath = livePath + "/" + callId + "/hangup";
  const ws = new WebSocketServer({ noServer: true, maxPayload: 8192 });
  const facts = { create: 0, attach: 0, hangup: 0, refused: 0 };
  const frames = [];
  let answer, sideband, failure;
  const refuse = () => { facts.refused++; failure ??= new Error("Live provider boundary rejected a request"); };
  const requestOwned = (req) => req.socket.remoteAddress === "127.0.0.1" &&
    req.socket.servername === logicalHost && req.headers.host === logicalHost &&
    req.headers.authorization === "Bearer " + credential;
  const post = async (req, res) => {
    assert.ok(requestOwned(req) && req.method === "POST");
    if (req.url === hangupPath) {
      assert.equal(++facts.hangup, 1);
      assert.equal(facts.create, 1);
      return res.writeHead(204).end();
    }
    assert.equal(req.url, livePath);
    assert.equal(++facts.create, 1);
    assert.equal(req.headers["content-type"], "application/json");
    const chunks = [];
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      assert.ok(bytes < 65_536);
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assert.equal(body.session.model, voiceModel);
    assert.equal(body.session.delegation.type, "client");
    assert.equal(body.transport.type, "webrtc");
    assert.match(body.transport.sdp, /(?:^|\r\n)m=audio /u);
    assert.doesNotMatch(body.transport.sdp, /(?:^|\r\n)m=application /u);
    onlyLoopbackIce(body.transport.sdp);
    assert.equal(typeof answer, "function");
    const sdp = await answer(body.transport.sdp);
    onlyLoopbackIce(sdp);
    return res.writeHead(201, { "content-type": "application/json" })
      .end(JSON.stringify({ session: { id: callId }, transport: { type: "webrtc", sdp } }));
  };
  const server = createHttpsServer({ key, cert, minVersion: "TLSv1.2" }, (req, res) => {
    void post(req, res).catch(() => {
      refuse();
      if (!res.headersSent) res.writeHead(403);
      res.end();
    });
  });
  server.on("tlsClientError", () => refuse());
  server.on("upgrade", (req, socket, head) => {
    try {
      assert.ok(requestOwned(req));
      assert.equal(req.method, "GET");
      assert.equal(req.url, attachPath);
      assert.equal(facts.create, 1);
      assert.equal(++facts.attach, 1);
      ws.handleUpgrade(req, socket, head, (client) => {
        sideband = client;
        client.on("error", refuse);
        client.on("message", (data, binary) => {
          try {
            assert.equal(binary, false);
            assert.ok(frames.length < 24);
            const frame = JSON.parse(data.toString("utf8"));
            frames.push(frame);
            if (frame.type === "session.close") {
              client.send(JSON.stringify({ type: "session.closed", reason: "close_requested" }));
            }
          } catch {
            refuse();
          }
        });
      });
    } catch {
      refuse();
      socket.destroy();
    }
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  return {
    port: server.address().port,
    bindPeer(makeAnswer) { assert.equal(answer, undefined); answer = makeAnswer; },
    facts,
    frames,
    failure: () => failure,
    spokenTask(text, id, start) {
      assert.ok(sideband?.readyState === 1 && !failure);
      sideband.send(JSON.stringify({ type: "session.input_transcript.delta", delta: text, start_ms: start, end_ms: start + 100 }));
      sideband.send(JSON.stringify({ type: "session.delegation.created", offset_ms: start + 100,
        delegation: { id, type: "delegation", target: "client" } }));
    },
    retired: () => sideband?.readyState === 3,
    async close() {
      sideband?.terminate();
      ws.close();
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}

export async function launchMediaPeers({ playwright, chromium, gatewayOrigin, peerOrigin }) {
  const { chromium: engine } = await import(pathToFileURL(playwright).href);
  const browserEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(?:SystemRoot|WINDIR|COMSPEC|PATH|TEMP|TMP|TMPDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|CI)$/iu.test(name)));
  const browser = await engine.launch({ executablePath: chromium, headless: true, env: browserEnv, args: [
    "--disable-background-networking", "--disable-component-update", "--disable-quic",
    "--proxy-server=" + peerOrigin, "--no-first-run",
    "--disable-features=MediaRouter,WebRtcHideLocalIpsWithMdns", "--allow-loopback-in-peer-connection",
    "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required",
  ] });
  try {
    const context = await browser.newContext({ serviceWorkers: "block" });
    let blockedDocument = 0;
    const allowed = new Set([
      "GET " + gatewayOrigin + "/readyz", "GET " + peerOrigin + "/fixture-voice-peer",
      "GET " + gatewayOrigin + "/favicon.ico", "GET " + peerOrigin + "/favicon.ico",
      "POST " + gatewayOrigin + brokerOfferPath,
    ]);
    await context.route("**/*", async (route) => {
      const request = route.request();
      if (allowed.has(request.method() + " " + request.url())) await route.continue();
      else { blockedDocument++; await route.abort(); }
    });
    const caller = await context.newPage();
    const callee = await context.newPage();
    await Promise.all([
      context.grantPermissions(["microphone"], { origin: gatewayOrigin }),
      context.grantPermissions(["microphone"], { origin: peerOrigin }),
    ]);
    const pages = await Promise.all([
      caller.goto(gatewayOrigin + "/readyz"),
      callee.goto(peerOrigin + "/fixture-voice-peer"),
    ]);
    assert.ok(pages.every((response) => response?.status() === 200));
    assert.deepEqual(await Promise.all([
      caller.evaluate(peerProgram, gatewayOrigin), callee.evaluate(peerProgram, peerOrigin),
    ]), [true, true]);
    return {
      async answer(sdp) {
        return callee.evaluate(async (offer) => {
          const peer = window.fixturePeer;
          await peer.setRemoteDescription({ type: "offer", sdp: offer });
          await peer.setLocalDescription(await peer.createAnswer());
          await window.fixtureAudio.resume();
          return window.fixtureGather();
        }, sdp);
      },
      async connect(voice) {
        assert.equal(voice.offerUrl, brokerOfferPath);
        const sdp = await caller.evaluate(async () => {
          await window.fixturePeer.setLocalDescription(await window.fixturePeer.createOffer());
          await window.fixtureAudio.resume();
          return window.fixtureGather();
        });
        onlyLoopbackIce(sdp);
        const status = await caller.evaluate(async ({ offer, token, path }) => {
          const post = () => fetch(path, { method: "POST", redirect: "error", body: offer,
            headers: { "content-type": "application/sdp", authorization: "Bearer " + token },
            signal: AbortSignal.timeout(20_000) });
          const first = await post();
          if (first.status !== 200) return [first.status];
          await window.fixturePeer.setRemoteDescription({ type: "answer", sdp: await first.text() });
          const replay = await post();
          return [first.status, replay.status];
        }, { offer: sdp, token: voice.clientSecret, path: voice.offerUrl });
        assert.deepEqual(status, [200, 401]);
      },
      inboundLoops: async () => (await Promise.all([caller, callee].map((page) =>
        page.evaluate(() => window.fixtureReceivedOnLoopback())))).every(Boolean),
      blockedDocument: () => blockedDocument,
      close: () => browser.close(),
    };
  } catch {
    await browser.close();
    throw new Error("Owned Chromium media peers could not be prepared");
  }
}
