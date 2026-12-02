export interface TimechainSnapshot {
  version: 1
  name: string
  height: number
  head: string
  files: Record<string, string>
}

export interface VerifiedTimechain {
  name: string
  height: number
  head: string
}

export interface PreparedTimechain extends VerifiedTimechain {
  skill: string
  context: string
  memory: string
  recalled: number[]
  allowed: boolean
  reason?: string
}

export const POI_DIMENSIONS = [
  'coherence', 'relevance', 'novelty', 'consistency', 'depth', 'covenant',
] as const

export interface PoIReview {
  scores: Record<(typeof POI_DIMENSIONS)[number], number>
  usedRings: number[]
}

export interface PoIRequest {
  input: string
  answer: string
  review: PoIReview
  evidence?: string
  capabilities?: string
  kind?: 'turn' | 'tool' | 'goal'
}

export interface PoIResult {
  verdict: 'SEAL' | 'REVISE' | 'FORCE_UNCERTAINTY' | 'REJECT'
  reason: string
  brightness: number
}

export interface SealedTimechain extends PoIResult {
  snapshot: TimechainSnapshot
}

export interface TaskTimechain {
  parent: TimechainSnapshot
  task: TimechainSnapshot
}

export type AuditCommand =
  | { op: 'start'; objective: string; files: Record<string, string>; omitted: number }
  | { op: 'read'; exclude: number[] }
  | { op: 'record'; index: number; quote: string; finding: string }
  | { op: 'status' }

export interface AuditProgress {
  total: number
  reviewed: number
  deep: number
  complete: boolean
  omitted: number
}

export interface AuditBlock {
  index: number
  path: string
  content: string
  lineStart: number
  lineEnd: number
}

export interface AuditResult {
  progress: AuditProgress | null
  snapshot?: TimechainSnapshot
  block?: AuditBlock | null
}

export type EngineInput =
  | { action: 'init'; name: string }
  | { action: 'task'; snapshot: TimechainSnapshot; name: string; id: string; objective: string }
  | { action: 'audit'; snapshot: TimechainSnapshot; command: AuditCommand }
  | { action: 'verify'; snapshot: TimechainSnapshot }
  | { action: 'prepare'; snapshot: TimechainSnapshot; input: string }
  | { action: 'check' | 'seal'; snapshot: TimechainSnapshot; candidate: PoIRequest }

export type EngineOutput =
  TimechainSnapshot | VerifiedTimechain | PreparedTimechain | PoIResult | SealedTimechain | TaskTimechain | AuditResult

export type EngineReply =
  | { id: number; result: EngineOutput }
  | { id: number; error: string }
