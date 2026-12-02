import type {
  AuditCommand,
  AuditResult,
  EngineInput,
  EngineOutput,
  EngineReply,
  PoIRequest,
  PoIResult,
  PreparedTimechain,
  SealedTimechain,
  TaskTimechain,
  TimechainSnapshot,
  VerifiedTimechain,
} from './types.js'

export { POI_DIMENSIONS } from './types.js'
export type {
  AuditCommand,
  AuditProgress,
  AuditResult,
  PoIRequest,
  PoIResult,
  PoIReview,
  PreparedTimechain,
  SealedTimechain,
  TimechainSnapshot,
  VerifiedTimechain,
} from './types.js'

interface Pending {
  resolve: (result: EngineOutput) => void
  reject: (error: Error) => void
  activity: ReturnType<typeof setTimeout>
}

let worker: Worker | undefined
let sequence = 0
const pending = new Map<number, Pending>()

function reset(error: Error) {
  worker?.terminate()
  worker = undefined
  for (const task of pending.values()) {
    clearTimeout(task.activity)
    task.reject(error)
  }
  pending.clear()
}

function runtime() {
  if (worker) return worker
  const instance = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
  instance.onmessage = (event: MessageEvent<EngineReply>) => {
    if (worker !== instance) return
    const reply = event.data
    const task = pending.get(reply.id)
    if (!task) return
    pending.delete(reply.id)
    clearTimeout(task.activity)
    if ('error' in reply) task.reject(new Error(reply.error))
    else task.resolve(reply.result)
  }
  instance.onerror = () => {
    if (worker === instance) reset(new Error('The local Proof of Interaction runtime could not start. Reload and try again.'))
  }
  worker = instance
  return worker
}

function call<T extends EngineOutput>(request: EngineInput): Promise<T> {
  return new Promise((resolve, reject) => {
    const id = ++sequence
    const instance = runtime()
    const activity = setTimeout(() => {
      if (worker === instance) reset(new Error('The local Proof of Interaction runtime took too long. Please retry.'))
    }, 120_000)
    pending.set(id, { resolve: (result) => resolve(result as T), reject, activity })
    try {
      const assets = new URL('./chainchat-skill/', document.baseURI).href
      instance.postMessage({ id, assets, request })
    } catch (error) {
      reset(error instanceof Error ? error : new Error('The local runtime could not read this Timechain.'))
    }
  })
}

export const timechain = {
  init(name: string) {
    return call<TimechainSnapshot>({ action: 'init', name })
  },
  createTask(snapshot: TimechainSnapshot, name: string, id: string, objective: string) {
    return call<TaskTimechain>({ action: 'task', snapshot, name, id, objective })
  },
  audit(snapshot: TimechainSnapshot, command: AuditCommand) {
    return call<AuditResult>({ action: 'audit', snapshot, command })
  },
  verify(snapshot: TimechainSnapshot) {
    return call<VerifiedTimechain>({ action: 'verify', snapshot })
  },
  prepare(snapshot: TimechainSnapshot, input: string) {
    return call<PreparedTimechain>({ action: 'prepare', snapshot, input })
  },
  check(snapshot: TimechainSnapshot, candidate: PoIRequest) {
    return call<PoIResult>({ action: 'check', snapshot, candidate })
  },
  seal(snapshot: TimechainSnapshot, candidate: PoIRequest) {
    return call<SealedTimechain>({ action: 'seal', snapshot, candidate })
  },
}
