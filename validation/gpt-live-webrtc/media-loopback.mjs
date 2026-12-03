import assert from "node:assert/strict";

export function onlyLoopbackIce(description) {
  const lines = description.split(/\r?\n/u);
  const candidates = lines.filter((line) => line.startsWith("a=candidate:"));
  assert.ok(candidates.length && candidates.every((line) =>
    /^(?:a=candidate:\S+\s+\d+\s+(?:udp|tcp)\s+\d+\s+(?:127\.0\.0\.1|::1)\s+\d+\s+typ host)(?:\s|$)/iu.test(line)));
  assert.ok(lines.filter((line) => /^c=|^a=rtcp:\d+\s/u.test(line)).every((line) =>
    / IN IP[46] (?:127\.0\.0\.1|::1|0\.0\.0\.0|::)$/u.test(line.replace(/^c=/u, " "))));
}

// Retain only candidates on the owned host loopback. Neither browser peer uses STUN/TURN.
export async function peerProgram(expectedOrigin) {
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
