import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { test } from "node:test";
import { installSteeringReporter, parseSteeringReceipt } from "./receipt.mjs";

const diagnostic = channel("openclaw.talk.native-steering");

test("correlates only process-local operation ordinals and fixed outcomes", () => {
  const first = Object.freeze({});
  const second = Object.freeze({});
  const lines = [];
  const stop = installSteeringReporter((line) => lines.push(line));
  try {
    diagnostic.publish({ observation: first, outcome: "deferred-preparation-started" });
    diagnostic.publish({ observation: second, outcome: "deferred-preparation-started" });
    diagnostic.publish({ observation: first, outcome: "mailbox-accepted" });
    diagnostic.publish({ observation: second, outcome: "deferred-preparation-failed" });
    diagnostic.publish({ observation: first, outcome: "transcript-entry" });
  } finally {
    stop();
  }
  assert.deepEqual(lines.map(parseSteeringReceipt), [
    { attempt: 1, phase: "deferred-preparation-started" },
    { attempt: 2, phase: "deferred-preparation-started" },
    { attempt: 1, phase: "mailbox-accepted" },
    { attempt: 2, phase: "deferred-preparation-failed" },
    { attempt: 1, phase: "transcript-entry" },
  ]);
  assert.equal(diagnostic.hasSubscribers, false);
  assert.equal(parseSteeringReceipt("unrelated output"), undefined);
});

test("rejects added fields, unknown outcome strings and excess combinations", () => {
  const observation = Object.freeze({});
  for (const write of [
    () => diagnostic.publish({ observation, outcome: "unapproved-category" }),
    () => diagnostic.publish({ observation, outcome: "mailbox-accepted", other: "fixture-value" }),
    () => diagnostic.publish({ observation: Object.freeze({ field: "fixture-value" }), outcome: "mailbox-accepted" }),
  ]) {
    const lines = [];
    const stop = installSteeringReporter((line) => lines.push(line));
    try {
      write();
      write();
    } finally {
      stop();
    }
    assert.deepEqual(lines, ["CC_NATIVE_TALK_STEERING INVALID"]);
  }

  const lines = [];
  const stop = installSteeringReporter((line) => lines.push(line));
  try {
    for (let i = 0; i < 50; i++) {
      diagnostic.publish({ observation, outcome: "retained-tool-authority-prepared" });
    }
  } finally {
    stop();
  }
  assert.equal(lines.length, 33);
  assert.deepEqual(parseSteeringReceipt(lines.at(-1)), { invalid: true });
  assert.deepEqual(parseSteeringReceipt("CC_NATIVE_TALK_STEERING 99 mailbox-accepted"), { invalid: true });
});

test("contains a throwing observer sink", () => {
  const stop = installSteeringReporter(() => { throw new Error("fixture sink stopped"); });
  try {
    assert.doesNotThrow(() => diagnostic.publish({
      observation: Object.freeze({}), outcome: "mailbox-accepted",
    }));
  } finally {
    stop();
  }
});

test("records an authority checkpoint as a phase without exposing the underlying error", () => {
  const observation = Object.freeze({});
  const lines = [];
  const stop = installSteeringReporter((line) => lines.push(line));
  try {
    diagnostic.publish({ observation, outcome: "deferred-preparation-started" });
    diagnostic.publish({ observation, outcome: "retained-projection-empty" });
    diagnostic.publish({ observation, outcome: "deferred-preparation-failed" });
    diagnostic.publish({ observation, outcome: "control-error-without-acceptance" });
    diagnostic.publish({ observation, outcome: "operator-assertion-failed: fixture-value" });
  } finally {
    stop();
  }
  assert.deepEqual(lines.map(parseSteeringReceipt), [
    { attempt: 1, phase: "deferred-preparation-started" },
    { attempt: 1, phase: "retained-projection-empty" },
    { attempt: 1, phase: "deferred-preparation-failed" },
    { attempt: 1, phase: "control-error-without-acceptance" },
    { invalid: true },
  ]);
});
