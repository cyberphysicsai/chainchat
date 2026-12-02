import type { Agent } from './storage.js'

export function goalCanAdvance(previous: Agent, current: Agent) {
  const goal = current.goal
  if (!goal || goal.status !== 'active' || !goal.report || goal.report === previous.goal?.report) return false
  if (current.chain.height <= previous.chain.height) return false
  if (current.audit && current.audit.deep > (previous.audit?.deep ?? -1)) return true
  const latest = current.messages.at(-1)
  return Boolean(latest && !previous.messages
    .slice(-8).some(({ role, text }) => role === 'assistant' && text.trim() === latest.text.trim()))
}
