// Prompt text from the ChainChat Native ability bar. Each shortcut submits a normal chat turn.
export const abilities = [
  {
    label: "Recall",
    prompt:
      "Use Proof of Interaction’s recall ladder for the current task. Retrieve the relevant Timechain evidence, cite the rings that support your answer, and state any gaps.",
  },
  {
    label: "Fork",
    prompt:
      "Use Proof of Interaction’s Chronosynaptic perspective forking for the current task. Compare the strongest perspectives, resolve disagreements against evidence, and return one supported conclusion.",
  },
  {
    label: "Continuum",
    prompt:
      "Use the Proof of Interaction Continuum workflow to organize the current task into resumable steps. Check for existing progress before starting and ask me for any needed scope or sources.",
  },
  {
    label: "Faculties",
    prompt:
      "Choose and apply the relevant equipped faculties from Proof of Interaction to the current task. Report which faculties produced useful results and what evidence they added.",
  },
  {
    label: "Verify",
    prompt:
      "Run Proof of Interaction’s read-only verification for the current agent’s Timechain. Report the result and verified head. If verification fails, explain what you observed and leave repair to a separate request.",
  },
  {
    label: "Covenant",
    prompt:
      "Use the Proof of Interaction covenant to review the current task and proposed response. Explain any material grounding or covenant concern and how to address it.",
  },
  {
    label: "Replay",
    prompt:
      "Use the Proof of Interaction router for the current request. Replay a grounded prior answer only when the current evidence and circumstances support it. Reassess any stale or missing evidence.",
  },
  {
    label: "Learning",
    prompt:
      "Use Proof of Interaction’s learning workflow to identify what this session has demonstrated. Retain evidence-backed lessons through the skill and report what you learned.",
  },
  {
    label: "Dream",
    prompt:
      "Use Proof of Interaction’s documented Dream workflow for this agent’s Timechain. Report the results and any steps held by the skill’s normal checks.",
  },
  {
    label: "Cognition",
    prompt:
      "Inspect the current agent’s Proof of Interaction status. Summarize its Timechain, active faculties, and any limits you can verify from the skill’s status.",
  },
] as const
