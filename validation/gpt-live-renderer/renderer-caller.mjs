import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { peerProgram, onlyLoopbackIce } from "../gpt-live-webrtc/media-loopback.mjs";

const offerPath = "/plugins/openai/realtime/calls";
const expectedIndexHash = "300abf8f402e1ac70f2f6631b651ccecab241d11e5cb24dc1739a8533f4e230f";
const expectedEntry = "assets/index-BzOFdHQ6.js";
const expectedEntryHash = "6d6872c44674dc1b48e64ea3be687317b7b996e0767ae40ca287f17ab81ac29a";
const observedConnectionPath = "/assets/control-ui-connection-CP6wkzWt.js";
const observedConnectionHash = "73d921ef7390f51b6f1ffb2f5c352e4f0475781d6fdfece58c57b692a3376f4b";
const trackedMethods = new Set([
  "talk.catalog", "talk.config", "talk.client.create", "talk.client.steer", "talk.client.close",
  "talk.session.create", "talk.session.appendAudio", "chat.send", "agent",
]);

function hash(data) {
  return createHash("sha256").update(data).digest("hex");
}

async function until(read, label, timeout = 24_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) return result;
    await delay(80);
  }
  throw new Error("Timed out at " + label);
}

// Read the original renderer before launch. The browser runs these exact files from the actual Gateway.
async function attestRenderer(release, manifest, origin) {
  const installedUi = path.join(release, "control-ui");
  assert.equal(await fs.realpath(installedUi), installedUi);
  const indexFile = path.join(installedUi, "index.html");
  assert.equal(await fs.realpath(indexFile), indexFile);
  const index = await fs.readFile(indexFile);
  assert.equal(hash(index), expectedIndexHash);
  assert.equal(manifest.files["control-ui/index.html"], expectedIndexHash);
  const entry = /<script[^>]+src="\.*\/(assets\/[^"/]+\.js)"/u.exec(index.toString("utf8"))?.[1];
  assert.equal(entry, expectedEntry);
  const entryFile = path.join(installedUi, entry);
  assert.equal(await fs.realpath(entryFile), entryFile);
  const bytes = await fs.readFile(entryFile);
  assert.equal(hash(bytes), expectedEntryHash);
  assert.equal(manifest.files["control-ui/" + entry], expectedEntryHash);
  const served = await fetch(origin + "/" + entry, { redirect: "error", signal: AbortSignal.timeout(4_000) });
  assert.equal(served.status, 200);
  assert.equal(hash(Buffer.from(await served.arrayBuffer())), hash(bytes));
  return { entryUrl: origin + "/" + entry, entryHash: hash(bytes) };
}

export async function prepareStockRenderer({
  playwright, chromium, gatewayOrigin, peerOrigin, gatewayToken, owner, session, seedTranscript, voiceModel, release, manifest,
}) {
  const render = await attestRenderer(release, manifest, gatewayOrigin);
  const { chromium: engine } = await import(pathToFileURL(playwright).href);
  const browserEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(?:SystemRoot|WINDIR|COMSPEC|PATH|TEMP|TMP|TMPDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|CI)$/iu.test(name)));
  const browser = await engine.launch({ executablePath: chromium, headless: true, env: browserEnv, args: [
    "--disable-background-networking", "--disable-component-update", "--disable-quic",
    "--proxy-server=" + peerOrigin, "--no-first-run",
    "--disable-features=MediaRouter,WebRtcHideLocalIpsWithMdns", "--allow-loopback-in-peer-connection",
    "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required", "--mute-audio",
  ] });
  const bootstrapEvidence = {
    exactEntryLoaded: false, signedBrowserHello: false, connectionModuleRequests: 0,
    connectionModuleStatus: null, connectionModuleMime: "unseen", connectionModuleRequestFailed: false,
    exactConnectionModuleLoaded: false,
    browserModuleLoadError: false, browserModuleMimeError: false,
  };
  const rtcEvidence = {
    stage: "before-start", offerStatus: null, offerType: "unseen", offerFailed: false,
    acceptedVoiceCreate: false, stopVisible: false, remoteChannelOpen: false,
    calleeAnswer: "unseen", offerIncludedCandidates: false, rtp: null,
    boundNativeStart: false, trustedExactStart: false, freshScopedCreate: false,
  };
  try {
    const context = await browser.newContext({ serviceWorkers: "block", locale: "en-US", viewport: { width: 1440, height: 900 } });
    let blocked = 0;
    const endpoint = gatewayOrigin.replace(/^http/u, "ws");
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const allowed = (url.origin === gatewayOrigin &&
        (request.method() === "GET" || (request.method() === "POST" && url.pathname === offerPath && !url.search))) ||
        (url.origin === peerOrigin && request.method() === "GET" && ["/fixture-voice-peer", "/favicon.ico"].includes(url.pathname));
      if (allowed) await route.continue();
      else { blocked++; await route.abort(); }
    });
    await context.routeWebSocket((url) => url.origin !== endpoint, (socket) => {
      blocked++;
      return socket.close();
    });
    await Promise.all([
      context.grantPermissions(["microphone"], { origin: gatewayOrigin }),
      context.grantPermissions(["microphone"], { origin: peerOrigin }),
    ]);
    await context.addInitScript((expectedOrigin) => {
      if (location.origin !== expectedOrigin) return;
      const capture = navigator.mediaDevices?.getUserMedia.bind(navigator.mediaDevices);
      if (!capture || !window.RTCPeerConnection) return;
      const facts = window.ownedRendererMedia = {
        peers: [], tracks: [], trustedGestures: [], channel: null, applyAnswer: "unseen",
      };
      window.RTCPeerConnection = class extends window.RTCPeerConnection {
        constructor(...args) {
          super(...args);
          facts.peers.push(this);
        }
        createDataChannel(...args) {
          const channel = super.createDataChannel(...args);
          if (args[0] === "oai-events") facts.channel = channel;
          return channel;
        }
        async setRemoteDescription(...args) {
          facts.applyAnswer = "called";
          try {
            const result = await super.setRemoteDescription(...args);
            facts.applyAnswer = "resolved";
            return result;
          } catch (error) {
            facts.applyAnswer = ["OperationError", "InvalidStateError", "TypeError"].includes(error?.name)
              ? error.name : "rejected";
            throw error;
          }
        }
      };
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        const stream = await capture(constraints);
        facts.tracks.push(...stream.getAudioTracks());
        return stream;
      };
      document.addEventListener("click", (event) => {
        const button = event.composedPath().find((element) => element instanceof HTMLButtonElement);
        const name = button?.getAttribute("aria-label");
        if (event.isTrusted && ["Tap to talk", "Stop voice input"].includes(name)) {
          facts.trustedGestures.push(name);
        }
      }, { capture: true });
    }, gatewayOrigin);

    const callee = await context.newPage();
    const calleeDocument = await callee.goto(peerOrigin + "/fixture-voice-peer");
    assert.equal(calleeDocument?.status(), 200);
    assert.equal(await callee.evaluate(peerProgram, peerOrigin), true);
    await callee.evaluate(() => {
      window.ownedProviderData = { channel: undefined, messageCount: 0 };
      window.fixturePeer.addEventListener("datachannel", ({ channel }) => {
        const owned = window.ownedProviderData;
        if (owned.channel || channel.label !== "oai-events") throw new Error("Unexpected provider data channel");
        owned.channel = channel;
        channel.addEventListener("message", () => {
          if (++owned.messageCount > 40) channel.close();
        });
      });
    });

    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    let pageErrors = 0;
    let calleeErrors = 0;
    callee.on("pageerror", () => { calleeErrors++; });
    let servedExactRenderer = false;
    let signedBrowser;
    let offerRequest;
    let offerCount = 0;
    let scopedVoiceCreateRequests = 0;
    const calls = [];
    page.on("pageerror", () => { pageErrors++; });
    const isObservedConnection = (target) => target === gatewayOrigin + observedConnectionPath;
    page.on("request", (request) => {
      if (isObservedConnection(request.url())) bootstrapEvidence.connectionModuleRequests++;
    });
    page.on("requestfailed", (request) => {
      if (isObservedConnection(request.url())) bootstrapEvidence.connectionModuleRequestFailed = true;
      if (request.url() === gatewayOrigin + offerPath && request.method() === "POST") rtcEvidence.offerFailed = true;
    });
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      const detail = message.text();
      bootstrapEvidence.browserModuleLoadError ||= /Failed to load module script|Error loading dynamically imported module/u.test(detail);
      bootstrapEvidence.browserModuleMimeError ||= /MIME type|MIME checking/u.test(detail);
    });
    page.on("response", (response) => {
      if (response.ok() && response.url() === render.entryUrl) {
        void response.body().then((bytes) => {
          servedExactRenderer ||= hash(bytes) === render.entryHash;
          bootstrapEvidence.exactEntryLoaded ||= servedExactRenderer;
        }, () => undefined);
      }
      if (isObservedConnection(response.url())) {
        const type = response.headers()["content-type"]?.split(";", 1)[0];
        bootstrapEvidence.connectionModuleStatus = response.status();
        bootstrapEvidence.connectionModuleMime = type === "text/html" ? "html"
          : ["text/javascript", "application/javascript"].includes(type) ? "javascript"
            : type ? "other" : "absent";
        if (response.ok()) void response.body().then((bytes) => {
          bootstrapEvidence.exactConnectionModuleLoaded ||= hash(bytes) === observedConnectionHash;
        }, () => undefined);
      }
      if (response.url() !== gatewayOrigin + offerPath || response.request().method() !== "POST") return;
      offerCount++;
      if (offerCount === 1) {
        rtcEvidence.offerStatus = response.status();
        const type = response.headers()["content-type"]?.split(";", 1)[0];
        rtcEvidence.offerType = type === "application/sdp" ? "sdp" : type ? "other" : "absent";
      }
      if (response.status() !== 200 || offerRequest) return;
      const request = response.request();
      const sdp = request.postData();
      void request.headerValue("authorization").then((authorization) => {
        if (typeof sdp === "string" && authorization?.startsWith("Bearer ")) offerRequest = { sdp, authorization };
      }, () => undefined);
    });
    page.on("websocket", (socket) => {
      const awaiting = new Map();
      const parse = (payload) => { try { return JSON.parse(String(payload)); } catch { return null; } };
      socket.on("framesent", ({ payload }) => {
        const frame = parse(payload);
        if (frame?.type !== "req") return;
        if (frame.method === "connect" && new URL(socket.url()).origin === endpoint) {
          const input = frame.params;
          const id = input?.device?.id;
          const admitted = input?.client?.id === "openclaw-control-ui" && input.client.mode === "webchat" &&
            typeof id === "string" && /^[a-f0-9]{64}$/u.test(id) && typeof input.device.signature === "string" &&
            input.device.signature.length > 0;
          awaiting.set(frame.id, { method: frame.method, admitted, id, tokenMatches: input?.auth?.token === gatewayToken });
        } else if (trackedMethods.has(frame.method) && awaiting.size < 80) {
          if (frame.method === "talk.client.create" && frame.params?.sessionKey === session.key) {
            scopedVoiceCreateRequests++;
          }
          awaiting.set(frame.id, { method: frame.method, params: frame.params });
        }
      });
      socket.on("framereceived", ({ payload }) => {
        const frame = parse(payload);
        if (frame?.type !== "res") return;
        const call = awaiting.get(frame.id);
        if (!call) return;
        awaiting.delete(frame.id);
        if (call.method === "connect") {
          if (frame.ok && call.admitted && call.tokenMatches && frame.payload?.type === "hello-ok" &&
              frame.payload.auth?.role === "operator" && frame.payload.auth.scopes?.includes("operator.read") &&
              typeof frame.payload.auth.deviceToken === "string" && frame.payload.auth.deviceToken.length > 0) {
            signedBrowser = call.id;
            bootstrapEvidence.signedBrowserHello = true;
          }
          return;
        }
        if (calls.length < 160) calls.push({ ...call, ok: frame.ok, result: frame.payload });
      });
    });

    const initialDevices = await owner("device.pair.list", {});
    const browserEntry = new URL("/", gatewayOrigin);
    browserEntry.hash = new URLSearchParams({ token: gatewayToken }).toString();
    await page.goto(browserEntry.href);
    await until(() => signedBrowser && servedExactRenderer, "signed installed browser bootstrap");
    console.log(JSON.stringify({ installedRendererBootstrap: true, ...bootstrapEvidence }));
    await page.waitForFunction(() => !new URLSearchParams(location.hash.slice(1)).has("token"));
    const { paired, pending } = await owner("device.pair.list", {});
    assert.deepEqual(pending, []);
    assert.ok(!initialDevices.paired.some(({ deviceId }) => deviceId === signedBrowser));
    const admitted = paired.find(({ deviceId }) => deviceId === signedBrowser);
    assert.ok(admitted?.connected && admitted.clientId === "openclaw-control-ui" && admitted.clientMode === "webchat");
    assert.match(session.key, /^agent:[a-z0-9-]+:dashboard:[a-z0-9-]+$/u);
    const sidebarLink = page.locator(".sidebar-session-content")
      .locator('[data-session-key="' + session.key + '"] .sidebar-recent-session__link');
    const target = new URL(await sidebarLink.getAttribute("href"), gatewayOrigin);
    assert.equal(target.origin, gatewayOrigin);
    assert.ok(target.pathname.startsWith("/chat/"));
    await sidebarLink.click();
    await page.locator(".chat-thread-inner:visible").getByText(seedTranscript, { exact: true }).waitFor();

    const waitCall = (method, matches = () => true) =>
      until(() => calls.find((call) => call.method === method && call.ok && matches(call)), method);
    const started = page.getByRole("button", { name: "Start voice input", exact: true });
    const stopped = page.getByRole("button", { name: "Stop voice input", exact: true });
    let voiceSessionId;
    async function logRtcEvidence() {
      const [caller, provider] = await Promise.allSettled([page, callee].map((target) => target.evaluate(() => {
        const media = window.ownedRendererMedia;
        const peer = media?.peers.at(-1) ?? window.fixturePeer;
        const dataChannel = media?.channel ?? window.ownedProviderData?.channel;
        return {
          state: peer?.connectionState ?? "unseen", ice: peer?.iceConnectionState ?? "unseen",
          gathering: peer?.iceGatheringState ?? "unseen", sctp: peer?.sctp?.state ?? "unseen",
          signaling: peer?.signalingState ?? "unseen", dataChannel: dataChannel?.readyState ?? "unseen",
          remoteAnswer: peer?.remoteDescription?.type === "answer", localAnswer: peer?.localDescription?.type === "answer",
          applyAnswer: media?.applyAnswer ?? "unseen",
        };
      })));
      const value = (result) => result.status === "fulfilled" ? result.value : { state: "unavailable" };
      console.log(JSON.stringify({ installedRendererRtc: true, ...rtcEvidence,
        offerCount, stopCurrentlyVisible: await stopped.isVisible().catch(() => false),
        blocked, pageErrors, calleeErrors, caller: value(caller), provider: value(provider) }));
    }
    return {
      async answer(sdp) {
        rtcEvidence.calleeAnswer = "validating-offer";
        const lines = sdp.split(/\r?\n/u);
        const media = lines.filter((line) => line.startsWith("m="));
        assert.equal(media.length, 2);
        assert.match(media[0], /^m=audio /u);
        assert.match(media[1], /^m=application .*webrtc-datachannel$/u);
        const offerCandidates = lines.filter((line) => line.startsWith("a=candidate:"));
        rtcEvidence.offerIncludedCandidates = offerCandidates.length > 0;
        for (const candidate of offerCandidates) {
          assert.match(candidate, / (?:127\.0\.0\.1|::1) \d+ typ host(?: |$)/u);
        }
        for (const address of lines.filter((line) => /^c=|^a=rtcp:\d+\s/u.test(line))) {
          assert.match(address.replace(/^c=/u, " "), / IN IP[46] (?:127\.0\.0\.1|::1|0\.0\.0\.0|::)$/u);
        }
        rtcEvidence.calleeAnswer = "applying-offer-and-gathering";
        const answer = await callee.evaluate(async (offer) => {
          const peer = window.fixturePeer;
          await peer.setRemoteDescription({ type: "offer", sdp: offer });
          await peer.setLocalDescription(await peer.createAnswer());
          await window.fixtureAudio.resume();
          return window.fixtureGather();
        }, sdp);
        rtcEvidence.calleeAnswer = "checking-loopback-answer";
        onlyLoopbackIce(answer);
        assert.match(answer, /^m=application [1-9]\d* .*webrtc-datachannel$/mu);
        rtcEvidence.calleeAnswer = "validated";
        return answer;
      },
      async start() {
        try {
          rtcEvidence.stage = "wait-for-catalog";
          await started.waitFor();
          await started.hover();
          await waitCall("talk.catalog", ({ result }) => result?.realtime?.ready &&
            result.realtime.activeProvider === "openai");
          await page.keyboard.press("Escape");
          rtcEvidence.stage = "request-voice";
          assert.equal(scopedVoiceCreateRequests, 0);
          // Bind directly to the same native button the trusted browser pointer will press.
          // The document observer cannot attest the Start control after UI state changes.
          const target = await started.elementHandle();
          try {
            rtcEvidence.boundNativeStart = await target.evaluate((button) => {
              const facts = window.ownedRendererMedia;
              if (!(button instanceof HTMLButtonElement) ||
                  button.getAttribute("aria-label") !== "Start voice input" || button.disabled || !facts) return false;
              button.addEventListener("pointerdown", (event) => {
                if (event.isTrusted && event.isPrimary && event.button === 0 && event.currentTarget === button &&
                    event.composedPath().includes(button)) facts.trustedGestures.push("Start voice input");
              }, { capture: true, once: true });
              return true;
            });
            assert.equal(rtcEvidence.boundNativeStart, true);
            await target.click();
          } finally {
            await target.dispose();
          }
          rtcEvidence.trustedExactStart = await page.evaluate(() => window.ownedRendererMedia?.trustedGestures
            .filter((name) => name === "Start voice input").length === 1);
          assert.equal(rtcEvidence.trustedExactStart, true);
          const tap = page.getByRole("button", { name: "Tap to talk", exact: true });
          if (await tap.isVisible() && await tap.isEnabled()) await tap.click();
          const admittedVoice = await waitCall("talk.client.create", ({ params }) => params.sessionKey === session.key);
          rtcEvidence.freshScopedCreate = scopedVoiceCreateRequests === 1;
          assert.equal(rtcEvidence.freshScopedCreate, true);
          const { params, result } = admittedVoice;
          assert.ok(params.capabilities?.includes("voice-transcript") && params.capabilities.includes("voice-selection"));
          assert.ok(!params.capabilities.includes("gateway-control-v1"));
          assert.equal(result.transport, "webrtc");
          assert.equal(result.provider, "openai");
          assert.equal(result.model, voiceModel);
          assert.equal(result.offerUrl, offerPath);
          assert.equal(result.clientControl, undefined);
          assert.ok(result.voiceSessionId && result.clientSecret);
          rtcEvidence.acceptedVoiceCreate = true;
          voiceSessionId = result.voiceSessionId;
          rtcEvidence.stage = "find-native-stop";
          await stopped.waitFor();
          rtcEvidence.stopVisible = true;
          rtcEvidence.stage = "wait-for-peer-data-channel";
          await until(() => callee.evaluate(() => window.ownedProviderData.channel?.readyState === "open"), "actual oai-events data channel");
          rtcEvidence.remoteChannelOpen = true;
          rtcEvidence.stage = "prove-original-offer-and-denied-replay";
          assert.equal(offerCount, 1);
          const browserOffer = await until(() => offerRequest, "original native offer receipt");
          assert.equal(browserOffer.authorization, "Bearer " + result.clientSecret);
          const replay = await page.evaluate(async ({ sdp, authorization, offerPath }) => {
            const response = await fetch(offerPath, { method: "POST", redirect: "error", body: sdp,
              headers: { "content-type": "application/sdp", authorization }, signal: AbortSignal.timeout(12_000) });
            await response.body?.cancel();
            return response.status;
          }, { ...browserOffer, offerPath });
          assert.equal(replay, 401);
          assert.equal(offerCount, 2);
          offerRequest = undefined;
          rtcEvidence.stage = "verify-selected-loopback-rtp";
          await until(async () => {
            rtcEvidence.rtp = await readSelectedAudioStats(page, callee);
            return rtcEvidence.rtp.verified;
          }, "literal loopback RTP in both directions");
          rtcEvidence.stage = "passed";
        } finally {
          await logRtcEvidence().catch(() => console.log(JSON.stringify({ installedRendererRtcIncomplete: true,
            ...rtcEvidence })));
        }
      },
      async steer(text) {
        await callee.evaluate((value) => {
          const id = "owned-control-response";
          const channel = window.ownedProviderData.channel;
          if (channel?.readyState !== "open") throw new Error("The owned data channel is unavailable");
          channel.send(JSON.stringify({ type: "response.created", response: { id, status: "in_progress" } }));
          channel.send(JSON.stringify({ type: "response.done", response: { id, status: "completed", output: [
            { id: "owned-control-item", type: "function_call", status: "completed", call_id: "owned-control-call",
              name: "openclaw_agent_control", arguments: JSON.stringify({ text: value, mode: "steer" }) },
          ] } }));
        }, text);
        return (await waitCall("talk.client.steer", ({ params }) => params.sessionKey === session.key &&
          params.mode === "steer" && params.text === text)).result;
      },
      async stop() {
        const stopEvidence = { stage: "find-native-control", visible: false, enabled: false, clickResolved: false,
          signedScopedSuccess: false, local: null };
        const readLocal = () => page.evaluate(() => {
          const facts = window.ownedRendererMedia;
          const tracks = facts?.tracks ?? [];
          const peers = facts?.peers ?? [];
          return {
            audioTracks: Math.min(tracks.length, 8), allAudioEnded: tracks.length > 0 && tracks.every((t) => t.readyState === "ended"),
            peers: Math.min(peers.length, 8), peerClosed: peers.length === 1 && peers[0].connectionState === "closed",
            channelClosed: facts?.channel?.readyState === "closed",
            trustedStart: facts?.trustedGestures.includes("Start voice input") === true,
            trustedStop: facts?.trustedGestures.includes("Stop voice input") === true,
          };
        });
        try {
          await stopped.waitFor({ timeout: 8_000 });
          stopEvidence.visible = await stopped.isVisible();
          stopEvidence.enabled = await stopped.isEnabled();
          stopEvidence.stage = "click-native-control";
          await stopped.click({ timeout: 8_000 });
          stopEvidence.clickResolved = true;
          stopEvidence.stage = "wait-for-signed-scoped-ack";
          await waitCall("talk.client.close", (call) => matchesScopedVoiceClose(call, session.key, voiceSessionId));
          stopEvidence.signedScopedSuccess = true;
          stopEvidence.stage = "wait-for-local-media-release";
          await until(async () => {
            stopEvidence.local = await readLocal();
            return isClosedRendererMedia(stopEvidence.local);
          }, "individual local voice controls and media released", 10_000);
          assert.ok(!calls.some(({ method }) => ["talk.session.create", "talk.session.appendAudio", "chat.send", "agent"].includes(method)));
          assert.equal(blocked + pageErrors + calleeErrors, 0);
          stopEvidence.stage = "passed";
        } finally {
          stopEvidence.local = await readLocal().catch(() => stopEvidence.local);
          console.log(JSON.stringify({ installedRendererStop: true, ...stopEvidence, blocked, pageErrors, calleeErrors }));
        }
      },
      close: () => browser.close(),
    };
  } catch {
    console.log(JSON.stringify({ installedRendererBootstrap: false, ...bootstrapEvidence }));
    await browser.close();
    throw new Error("Installed browser renderer did not establish guarded state");
  }
}

export function matchesScopedVoiceClose(call, sessionKey, voiceSessionId) {
  return typeof sessionKey === "string" && sessionKey.length > 0 &&
    typeof voiceSessionId === "string" && voiceSessionId.length > 0 &&
    call.method === "talk.client.close" && call.ok === true && call.result?.ok === true &&
    call.params?.sessionKey === sessionKey && call.params?.voiceSessionId === voiceSessionId;
}

export function isClosedRendererMedia(facts) {
  return Boolean(facts && facts.audioTracks > 0 && facts.allAudioEnded === true &&
    facts.peers === 1 && facts.peerClosed === true && facts.channelClosed === true &&
    facts.trustedStart === true && facts.trustedStop === true);
}

async function readSelectedAudioStats(page, callee) {
  const [caller, provider] = await Promise.all([page, callee].map((target) => target.evaluate(async () => {
    const peer = window.ownedRendererMedia?.peers[0] ?? window.fixturePeer;
    if (!peer) return { inbound: [], outbound: [], transports: [], sending: [], receiving: [] };
    const stats = await peer.getStats();
    const rows = [...stats.values()];
    const candidate = (row) => ({
      kind: ["host", "prflx", "srflx", "relay"].includes(row?.candidateType) ? row.candidateType : "unseen",
      address: ["127.0.0.1", "::1"].includes(row?.address) ? "literal-loopback"
        : typeof row?.address !== "string" || !row.address ? "unseen"
          : row.address.endsWith(".local") ? "masked-mdns" : "other",
    });
    const counters = (number) => Number.isFinite(number) && number >= 0 ? Math.min(number, 1_000_000) : 0;
    const pair = (transport) => {
      const selected = stats.get(transport?.selectedCandidatePairId);
      return { local: candidate(stats.get(selected?.localCandidateId)), remote: candidate(stats.get(selected?.remoteCandidateId)) };
    };
    const fingerprint = (id) => {
      const value = stats.get(id);
      return value?.type === "certificate" && value.fingerprintAlgorithm === "sha-256" &&
        /^(?:[\da-f]{2}:){31}[\da-f]{2}$/iu.test(value.fingerprint) ? value.fingerprint.toUpperCase() : null;
    };
    const rtp = (kind, field) => rows.filter((row) => row.type === kind && row.kind === "audio").slice(0, 4)
      .map((row) => {
        const transport = stats.get(row.transportId);
        return { packets: counters(row[field]), ...pair(transport),
          ssrc: Number.isInteger(row.ssrc) && row.ssrc > 0 && row.ssrc <= 0xffffffff ? row.ssrc : null,
          localFingerprint: fingerprint(transport?.localCertificateId),
          remoteFingerprint: fingerprint(transport?.remoteCertificateId) };
      });
    const tracks = (entries) => entries.filter(({ track }) => track?.kind === "audio").slice(0, 4)
      .map(({ track }) => ({ live: track.readyState === "live", enabled: track.enabled, muted: track.muted }));
    return {
      inbound: rtp("inbound-rtp", "packetsReceived"), outbound: rtp("outbound-rtp", "packetsSent"),
      transports: rows.filter(({ type }) => type === "transport").slice(0, 4).map(pair),
      sending: tracks(peer.getSenders()), receiving: tracks(peer.getReceivers()),
    };
  })));
  return describeAudioCustody(caller, provider);
}

// The caller's original SDP omits candidates. Chromium can redact the callee's learned
// peer-reflexive address, even when both authenticated peers are on literal loopback.
export function describeAudioCustody(caller, provider) {
  const literal = ({ kind, address }) => ["host", "prflx"].includes(kind) && address === "literal-loopback";
  const concealed = ({ kind, address }) => kind === "prflx" && address === "unseen";
  const locateFlow = (source, destination) => {
    for (const left of source) {
      for (const right of destination) {
        if (left.packets > 0 && right.packets > 0 && left.ssrc !== null && left.ssrc === right.ssrc &&
            left.localFingerprint && left.remoteFingerprint && left.localFingerprint !== left.remoteFingerprint &&
            left.localFingerprint === right.remoteFingerprint && left.remoteFingerprint === right.localFingerprint) {
          return { left, right };
        }
      }
    }
    return null;
  };
  const toProvider = locateFlow(caller.outbound, provider.inbound);
  const toCaller = locateFlow(provider.outbound, caller.inbound);
  const onlyExpectedAudioStreams = [caller.inbound, caller.outbound, provider.inbound, provider.outbound]
    .every((streams) => streams.length === 1);
  const sameAssociation = Boolean(toProvider && toCaller &&
    toProvider.left.localFingerprint === toCaller.right.localFingerprint &&
    toProvider.left.remoteFingerprint === toCaller.right.remoteFingerprint);
  const callerLiteral = Boolean(toProvider && toCaller &&
    [toProvider.left, toCaller.right].every(({ local, remote }) => literal(local) && literal(remote)));
  const providerLocalLiteral = Boolean(toProvider && toCaller &&
    [toProvider.right, toCaller.left].every(({ local }) => literal(local)));
  const providerRemote = [toProvider?.right.remote, toCaller?.left.remote];
  const providerRemoteProven = providerRemote.every((item) => item && (literal(item) || concealed(item)));
  const safeReport = ({ inbound, outbound, transports, sending, receiving }) => ({
    inbound: inbound.map(({ packets, local, remote }) => ({ packets, local, remote })),
    outbound: outbound.map(({ packets, local, remote }) => ({ packets, local, remote })),
    transports, sending, receiving,
  });
  return {
    caller: safeReport(caller), provider: safeReport(provider),
    outboundMatchesProviderInbound: Boolean(toProvider), providerOutboundMatchesInbound: Boolean(toCaller),
    reciprocalDtls: sameAssociation, onlyExpectedAudioStreams, callerLiteral, providerLocalLiteral, providerRemoteProven,
    providerWithheldPeerReflexive: providerRemote.some((item) => item && concealed(item)),
    verified: sameAssociation && onlyExpectedAudioStreams && callerLiteral && providerLocalLiteral && providerRemoteProven,
  };
}
