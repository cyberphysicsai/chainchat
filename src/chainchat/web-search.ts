import type { ProviderTool } from './providers/index.js'

type SearchSource = {
  url: string
  title: string
  excerpts: string[]
  publishedAt?: string
  indexedAt?: string
}

export const webSearchTool: ProviderTool = {
  name: 'web_search',
  description: 'Search publicly indexed web pages for current facts. The reply contains source URLs and bounded excerpts to use as evidence. Use public search terms and cite the source URLs.',
  inputSchema: {
    type: 'object',
    properties: { query: { type: 'string', minLength: 1, maxLength: 400 } },
    required: ['query'],
    additionalProperties: false,
  },
}

const maxResponseBytes = 64 * 1024

export function validSearchKey(value: string) {
  return /^[\x21-\x7e]{5,1024}$/.test(value)
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function safeSource(value: unknown): SearchSource | null {
  if (!record(value) || typeof value.url !== 'string' || typeof value.title !== 'string'
    || !Array.isArray(value.excerpts) || value.url.length > 2048) {
    return null
  }
  let url: URL
  try { url = new URL(value.url) }
  catch { return null }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || !url.hostname) {
    return null
  }
  const excerpts = value.excerpts.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
    .slice(0, 3).map((item) => item.trim().slice(0, 1000))
  if (!excerpts.length) return null
  return {
    url: url.href, title: value.title.trim().slice(0, 200), excerpts,
    ...(typeof value.publishedAt === 'string' ? { publishedAt: value.publishedAt.slice(0, 40) } : {}),
    ...(typeof value.indexedAt === 'string' ? { indexedAt: value.indexedAt.slice(0, 40) } : {}),
  }
}

async function readPayload(response: Response): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('The web search service returned no data.')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let length = 0
  let body = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > maxResponseBytes) throw new Error('The response exceeded the web search limit.')
      body += decoder.decode(value, { stream: true })
    }
    return JSON.parse(body + decoder.decode()) as unknown
  } catch {
    await reader.cancel().catch(() => {})
    throw new Error('The web search service returned an unreadable response.')
  } finally {
    reader.releaseLock()
  }
}

export async function searchWeb(key: string, query: unknown, signal: AbortSignal) {
  if (!validSearchKey(key)) throw new Error('Enter a valid Brave Search key in model settings.')
  const term = typeof query === 'string' ? query.trim() : ''
  if (!term || Array.from(term).length > 400 || /[\x00-\x1f\x7f]/.test(term) || term.includes(key)) {
    throw new Error('Enter a public web search query of 400 characters or fewer.')
  }

  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(20_000)])
  let response: Response
  try {
    response = await fetch('/chat/web-search.php', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-ChainChat-Search-Key': key },
      body: JSON.stringify({ query: term }),
      mode: 'same-origin',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: requestSignal,
    })
  } catch {
    signal.throwIfAborted()
    if (requestSignal.aborted) throw new Error('The web search timed out. Try again.')
    throw new Error('Could not reach the web search service.')
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {})
    if (response.status === 401 || response.status === 403) {
      throw new Error('Web search access was denied. Check the Brave Search key and plan.')
    }
    if (response.status === 429) throw new Error('Brave Search reached its rate or usage limit.')
    throw new Error('Web search is unavailable. Try again.')
  }
  const payload = await readPayload(response)
  signal.throwIfAborted()
  if (!record(payload) || !Array.isArray(payload.sources)) {
    throw new Error('The web search service returned an unreadable response.')
  }
  const sources = new Map<string, SearchSource>()
  for (const item of payload.sources.slice(0, 12)) {
    const source = safeSource(item)
    if (source && !sources.has(source.url)) sources.set(source.url, source)
    if (sources.size === 4) break
  }
  return { query: term, searchedAt: new Date().toISOString(), sources: [...sources.values()] }
}
