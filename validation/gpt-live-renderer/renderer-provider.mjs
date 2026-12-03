import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer as createHttpsServer } from "node:https";
import { onlyLoopbackIce } from "../gpt-live-webrtc/media-loopback.mjs";

const logicalHost = "api.openai.com";
const livePath = "/v1/live/sessions";

export async function createRendererProvider({ key, cert, WebSocketServer, credential, voiceModel }) {
  const callId = "cc_live_" + randomUUID().replaceAll("-", "");
  const attachPath = livePath + "/" + callId + "/attach";
  const hangupPath = livePath + "/" + callId + "/hangup";
  const ws = new WebSocketServer({ noServer: true, maxPayload: 8192 });
  const facts = { create: 0, attach: 0, hangup: 0, refused: 0 };
  const retirement = { closeRequests: 0, ackWritten: false, socketClosed: false, normalClosure: false };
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
    assert.match(body.transport.sdp, /^m=application .*webrtc-datachannel$/mu);
    // Chromium may send its original offer before local ICE gathering completes.
    // The renderer peer checks any advertised candidates and later the actual selected pair.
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
        client.on("close", (code) => {
          retirement.socketClosed = true;
          retirement.normalClosure = code === 1000;
        });
        client.on("message", (data, binary) => {
          try {
            assert.equal(binary, false);
            assert.ok(frames.length < 24);
            const frame = JSON.parse(data.toString("utf8"));
            frames.push(frame);
            if (frame.type === "session.close") {
              assert.equal(++retirement.closeRequests, 1);
              client.send(JSON.stringify({ type: "session.closed", reason: "close_requested" }), (error) => {
                if (error) refuse();
                else retirement.ackWritten = true;
              });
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
    retirement: () => ({ ...retirement, httpHangup: facts.hangup }),
    failure: () => failure,
    spokenTask(text, id, start) {
      assert.ok(sideband?.readyState === 1 && !failure);
      sideband.send(JSON.stringify({ type: "session.input_transcript.delta", delta: text, start_ms: start, end_ms: start + 100 }));
      sideband.send(JSON.stringify({ type: "session.delegation.created", offset_ms: start + 100,
        delegation: { id, type: "delegation", target: "client" } }));
    },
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

export function isConfirmedProviderRetirement(receipt) {
  return receipt?.closeRequests === 1 && receipt.ackWritten === true &&
    receipt.socketClosed === true && receipt.normalClosure === true && [0, 1].includes(receipt.httpHangup);
}
