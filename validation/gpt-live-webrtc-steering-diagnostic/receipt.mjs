import { channel } from "node:diagnostics_channel";

const phases = new Set([
  "deferred-preparation-started",
  "retained-tool-authority-prepared",
  "hidden-recorder-created",
  "deferred-preparation-ready",
  "deferred-preparation-failed",
  "authority-projection-failed",
  "mailbox-declined",
  "mailbox-accepted",
  "mailbox-refused",
  "mailbox-acceptance-unknown",
  "transcript-entry",
  "transcript-no-entry",
  "transcript-failed",
  "target-signal-aborted",
  "target-not-current",
  "target-current-check-threw",
  "operator-assertion-failed",
  "retained-owner-not-current",
  "retained-registration-unavailable",
  "retained-overlay-read-failed",
  "retained-overlay-preparation-failed",
  "retained-projection-threw",
  "retained-projection-empty",
  "retained-registration-changed",
  "control-error-without-acceptance",
  "control-error-after-refusal",
  "control-error-after-acceptance",
]);

const prefix = "CC_NATIVE_TALK_STEERING";
const invalid = prefix + " INVALID";
const marker = /^CC_NATIVE_TALK_STEERING ([1-4]) ([a-z-]{1,40})$/u;

export function parseSteeringReceipt(line) {
  if (!line.startsWith(prefix + " ")) return undefined;
  const match = marker.exec(line);
  if (!match || !phases.has(match[2])) return { invalid: true };
  return { attempt: Number(match[1]), phase: match[2] };
}

export function installSteeringReporter(write) {
  const observations = new WeakMap();
  let count = 0;
  let emitted = 0;
  let failed = false;
  function report(record) {
    if (failed) return;
    try {
      const observation = record?.observation;
      const outcome = record?.outcome;
      if (Reflect.ownKeys(record).length !== 2 || !observation ||
          typeof observation !== "object" || !Object.isFrozen(observation) ||
          Reflect.ownKeys(observation).length !== 0 || !phases.has(outcome)) {
        throw new Error("Unexpected observation field");
      }
      let sequence = observations.get(observation);
      if (!sequence) {
        sequence = ++count;
        observations.set(observation, sequence);
      }
      if (sequence > 4 || ++emitted > 32) throw new Error("Observation limit exceeded");
      write(prefix + " " + sequence + " " + outcome);
    } catch {
      failed = true;
      try {
        write(invalid);
      } catch {
        // A receipt writer must never interrupt a Gateway effect.
      }
    }
  }
  const diagnostic = channel("openclaw.talk.native-steering");
  diagnostic.subscribe(report);
  return () => diagnostic.unsubscribe(report);
}
