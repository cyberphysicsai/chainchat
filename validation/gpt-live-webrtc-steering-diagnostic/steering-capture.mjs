import { parseSteeringReceipt } from "./receipt.mjs";

/** Capture only the Gateway's bounded markers for this single spoken supersession. */
export function createSteeringCapture() {
  let armed = false;
  let beforeStimulus = 0;
  let invalid = false;
  const phases = [];
  return {
    receive(line, gatewayStderr) {
      const observation = parseSteeringReceipt(line);
      if (!observation) return false;
      if (!armed) beforeStimulus = Math.min(33, beforeStimulus + 1);
      if (!gatewayStderr || observation.invalid || observation.attempt !== 1) {
        invalid = true;
      } else if (armed && phases.length < 32) {
        phases.push(observation.phase);
      } else if (armed) {
        invalid = true;
      }
      return true;
    },
    armAfterOwnerControl() {
      if (armed || beforeStimulus !== 0 || invalid) return false;
      armed = true;
      return true;
    },
    snapshot() {
      return {
        ownerControlSilent: armed && beforeStimulus === 0,
        stimulusArmed: armed,
        beforeStimulus,
        invalid,
        phases: [...phases],
      };
    },
  };
}
