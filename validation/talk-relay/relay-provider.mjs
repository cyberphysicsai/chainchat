import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect } from "node:net";

const authority = "api.openai.com";
const livePath = "/v1/live/sessions";
const liveModel = "gpt-live-1";
const loopback = "127.0.0.1";

async function listen(server) {
  server.listen(0, loopback);
  await once(server, "listening");
  return server.address().port;
}

export async function startRelayProvider({ WebSocketServer, key, cert, credential, voice }) {
  assert.match(credential, /^chainchat-fixture-[a-f0-9]{32}$/u);
  const sockets = new Set();
  const observations = {
    proxyConnects: 0,
    authenticatedUpgrades: 0,
    sessionStarts: 0,
    audio: [],
    commentary: [],
    thinking: [],
    closeRequests: 0,
    providerClosed: false,
    unexpected: 0,
  };

  const track = (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    return socket;
  };
  const deny = (socket) => {
    observations.unexpected++;
    socket.destroy();
  };
  const tls = createHttpsServer({ key, cert, minVersion: "TLSv1.2" }, (request, response) => {
    observations.unexpected++;
    response.writeHead(404).end();
  });
  tls.on("connection", track);
  const ws = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  let provider;
  let audioBytes = 0;
  tls.on("upgrade", (request, socket, head) => {
    if (
      request.socket.remoteAddress !== loopback ||
      request.socket.servername !== authority ||
      request.headers.host !== authority ||
      request.url !== livePath ||
      request.headers.authorization !== "Bearer " + credential ||
      observations.authenticatedUpgrades !== 0
    ) {
      deny(socket);
      return;
    }
    observations.authenticatedUpgrades++;
    ws.handleUpgrade(request, socket, head, (connection) => {
      provider = connection;
      connection.on("close", () => {
        observations.providerClosed = true;
      });
      connection.on("error", () => observations.unexpected++);
      connection.on("message", (data, isBinary) => {
        try {
          assert.equal(isBinary, false);
          const event = JSON.parse(data);
          if (event.type === "session.start") {
            assert.equal(observations.sessionStarts, 0);
            assert.equal(event.session.model, liveModel);
            assert.equal(event.session.audio.output.voice, voice);
            assert.equal(event.session.delegation.type, "client");
            observations.sessionStarts++;
            connection.send(JSON.stringify({ type: "session.started", session: {} }));
            return;
          }
          assert.equal(observations.sessionStarts, 1);
          if (event.type === "session.input_audio.append") {
            assert.equal(typeof event.audio, "string");
            const pcm = Buffer.from(event.audio, "base64");
            assert.equal(pcm.toString("base64"), event.audio);
            assert.ok(pcm.byteLength > 0 && pcm.byteLength % 2 === 0);
            audioBytes += pcm.byteLength;
            assert.ok(audioBytes <= 256 * 1024);
            observations.audio.push(pcm);
          } else if (event.type === "session.commentary.append" || event.type === "session.thinking.append") {
            assert.equal(typeof event.content, "string");
            assert.ok(event.content.length > 0 && event.content.length <= 8192);
            const kind = event.type === "session.commentary.append" ? "commentary" : "thinking";
            assert.ok(observations[kind].length < 32);
            observations[kind].push({ delegationId: event.delegation_id, text: event.content });
          } else if (event.type === "session.close") {
            assert.equal(observations.closeRequests, 0);
            observations.closeRequests++;
            connection.send(JSON.stringify({ type: "session.closed", reason: "close_requested" }));
          } else {
            throw new Error("unexpected voice protocol frame");
          }
        } catch {
          observations.unexpected++;
          connection.close(1008, "unexpected fixture message");
        }
      });
    });
  });

  const proxy = createHttpServer((request, response) => {
    observations.unexpected++;
    response.writeHead(405).end();
  });
  proxy.on("connection", track);
  function close() {
    for (const socket of sockets) socket.destroy();
    ws.close();
    proxy.close();
    tls.close();
  }
  try {
    const tlsPort = await listen(tls);
    proxy.on("connect", (request, client, head) => {
      if (
        client.remoteAddress !== loopback ||
        request.url !== authority + ":443" ||
        request.headers.host !== authority + ":443" ||
        observations.proxyConnects !== 0
      ) {
        deny(client);
        return;
      }
      observations.proxyConnects++;
      const upstream = track(connect(tlsPort, loopback));
      client.once("error", () => upstream.destroy());
      client.once("close", () => upstream.destroy());
      upstream.once("error", () => deny(client));
      upstream.once("close", () => client.destroy());
      upstream.once("connect", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
    });
    const proxyPort = await listen(proxy);
    return {
      proxyUrl: "http://" + loopback + ":" + proxyPort,
      providerPort: tlsPort,
      observations,
      submit(events) {
        assert.ok(provider && provider.readyState === 1 && observations.sessionStarts === 1);
        for (const event of events) provider.send(JSON.stringify(event));
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
