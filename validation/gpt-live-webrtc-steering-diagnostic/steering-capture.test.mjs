import assert from "node:assert/strict";
import { test } from "node:test";
import { createSteeringCapture } from "./steering-capture.mjs";

const marker = (phase, attempt = 1) => `CC_NATIVE_TALK_STEERING ${attempt} ${phase}`;

test("only retains the one Gateway stderr observation after the owner fence", () => {
  const capture = createSteeringCapture();
  assert.equal(capture.receive("unrelated local output", true), false);
  assert.equal(capture.armAfterOwnerControl(), true);
  assert.equal(capture.armAfterOwnerControl(), false);
  for (const phase of ["deferred-preparation-started", "mailbox-refused"]) {
    assert.equal(capture.receive(marker(phase), true), true);
  }
  assert.deepEqual(capture.snapshot(), {
    ownerControlSilent: true, stimulusArmed: true, beforeStimulus: 0, invalid: false,
    phases: ["deferred-preparation-started", "mailbox-refused"],
  });
  capture.snapshot().phases.length = 0;
  assert.equal(capture.snapshot().phases.length, 2);
});

test("rejects any marker before the ordinary owner's fence", () => {
  const capture = createSteeringCapture();
  capture.receive(marker("mailbox-accepted"), true);
  assert.equal(capture.armAfterOwnerControl(), false);
  assert.deepEqual(capture.snapshot(), {
    ownerControlSilent: false, stimulusArmed: false, beforeStimulus: 1, invalid: false, phases: [],
  });
});

test("flags malformed, alternate-owner and wrong-pipe records without retaining them", () => {
  for (const [line, gatewayStderr] of [
    [marker("mailbox-accepted", 2), true],
    [marker("mailbox-accepted"), false],
    ["CC_NATIVE_TALK_STEERING INVALID", true],
    [marker("mailbox-accepted private-synthetic-value"), true],
  ]) {
    const capture = createSteeringCapture();
    assert.equal(capture.armAfterOwnerControl(), true);
    assert.equal(capture.receive(line, gatewayStderr), true);
    assert.equal(capture.snapshot().invalid, true);
    assert.deepEqual(capture.snapshot().phases, []);
  }
});

test("does not retain more than 32 allowed phases", () => {
  const capture = createSteeringCapture();
  capture.armAfterOwnerControl();
  for (let index = 0; index < 33; index++) {
    capture.receive(marker("retained-tool-authority-prepared"), true);
  }
  assert.equal(capture.snapshot().phases.length, 32);
  assert.equal(capture.snapshot().invalid, true);
});
