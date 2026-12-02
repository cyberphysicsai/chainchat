import { openDB, type DBSchema } from 'idb'
import type { ProjectSnapshot } from './projects/index.js'
import type { TimechainSnapshot } from './skill/client.js'
import type { AuditProgress } from './skill/types.js'

export type Goal = {
  objective: string
  status: 'active' | 'paused' | 'complete'
  report?: string
}

export type Trace = {
  label: string
  outcome: 'allowed' | 'held' | 'completed'
  detail?: string
  sources?: { url: string; title: string }[]
}

export type ChatMessage = {
  id: string
  role: 'user' | 'assistant'
  text: string
  at: number
  trace?: Trace[]
}

export type Agent = {
  id: string
  name: string
  updated: number
  revision: number
  chain: TimechainSnapshot
  project: ProjectSnapshot
  goal: Goal | null
  messages: ChatMessage[]
  parentId?: string
  origin?: ChatMessage[]
  audit?: AuditProgress | null
}

interface ChainChatDB extends DBSchema {
  agents: { key: string; value: Agent }
}

let database: ReturnType<typeof openDB<ChainChatDB>> | undefined

function connection() {
  if (!database) {
    database = openDB<ChainChatDB>('cypher-tempre-chainchat-web', 1, {
      upgrade(db) { db.createObjectStore('agents', { keyPath: 'id' }) },
      blocking(_current, _next, event) {
        if (event.target instanceof IDBDatabase) event.target.close()
      },
    }).catch((error: unknown) => {
      database = undefined
      throw error
    })
  }
  return database
}

export async function loadAgents() {
  return (await (await connection()).getAll('agents')).sort((a, b) => b.updated - a.updated)
}

export async function saveAgent(agent: Agent, previous: number | null): Promise<Agent> {
  const tx = (await connection()).transaction('agents', 'readwrite')
  const current = await tx.store.get(agent.id)
  if ((current?.revision ?? null) !== previous) {
    await tx.done
    throw new Error('This Timechain changed in another tab. Reload before continuing.')
  }
  const saved = { ...agent, revision: (previous ?? 0) + 1, updated: Date.now() }
  await tx.store.put(saved)
  await tx.done
  return saved
}

export async function deleteAgent(id: string, revision: number) {
  const tx = (await connection()).transaction('agents', 'readwrite')
  if ((await tx.store.get(id))?.revision !== revision) {
    await tx.done
    throw new Error('This Timechain changed in another tab. Reload before deleting it.')
  }
  await tx.store.delete(id)
  await tx.done
}

export async function saveTask(parent: Agent, task: Agent): Promise<[Agent, Agent]> {
  const tx = (await connection()).transaction('agents', 'readwrite')
  if ((await tx.store.get(parent.id))?.revision !== parent.revision) {
    await tx.done
    throw new Error('This Timechain changed in another tab. Reload before starting the goal.')
  }
  const updated = { ...parent, revision: parent.revision + 1 }
  const created = { ...task, revision: 1, updated: Date.now() }
  await tx.store.put(updated)
  await tx.store.add(created)
  await tx.done
  return [updated, created]
}

export function downloadFile(file: Blob, filename: string) {
  const element = document.createElement('a')
  const url = URL.createObjectURL(file)
  element.href = url
  element.download = filename
  element.click()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}
