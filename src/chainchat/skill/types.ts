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

export type EngineInput =
  | { action: 'init'; name: string }
  | { action: 'verify'; snapshot: TimechainSnapshot }
  | { action: 'prepare'; snapshot: TimechainSnapshot; input: string }
  | { action: 'check' | 'seal'; snapshot: TimechainSnapshot; candidate: PoIRequest }

export type EngineOutput =
  TimechainSnapshot | VerifiedTimechain | PreparedTimechain | PoIResult | SealedTimechain

export type EngineReply =
  | { id: number; result: EngineOutput }
  | { id: number; error: string }
