import type { Agent, Trace } from './storage.js'

export const GOAL_TURN_LIMIT = 3

function passedProjectTest(event: Trace) {
  if (event.label !== 'project_run_tests' || event.outcome !== 'completed' || !event.detail) return false
  try { return (JSON.parse(event.detail) as { ok?: boolean }).ok === true }
  catch { return false }
}

export function goalCanAdvance(previous: Agent, current: Agent) {
  const goal = current.goal
  if (!goal || goal.status !== 'active' || !goal.report || goal.report === previous.goal?.report) return false
  const events = current.messages.at(-1)?.trace ?? []
  return current.project !== previous.project || events.some(passedProjectTest)
}
