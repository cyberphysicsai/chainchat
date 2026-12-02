import { parseReply, requestBody } from './protocols.js'
import {
  ProviderError,
  type GenerateOptions,
  type ProviderConfig,
  type ProviderErrorCode,
  type ProviderKind,
  type ProviderMessage,
} from './types.js'

export * from './types.js'

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
const MAX_TIMEOUT = 180_000
const PROVIDER_KINDS: readonly ProviderKind[] = ['openai', 'responses', 'anthropic', 'gemini']
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]']

const OPEN_CODE_PATHS: Record<ProviderKind, string> = {
  openai: '/openai/v1',
  responses: '/openai/v1',
  anthropic: '/anthropic/v1',
  gemini: '/google/v1beta',
}
const PROXY_PATH = '/chat/provider.php'
const PROXY_ENDPOINTS: Record<string, string> = {
  'https://opencode.ai/inference/go/openai/v1': 'opencode-go',
  'https://opencode.ai/inference/openai/v1': 'opencode-console',
  'https://api.venice.ai/api/v1': 'venice',
}

let defaultOpenCodeSession: string | undefined

function normalizeConfig(input: ProviderConfig): ProviderConfig {
  let base: URL
  try {
    base = new URL(input.baseUrl.trim())
  } catch {
    throw new ProviderError('CONFIG')
  }
  const model = input.model.trim()
  const apiKey = input.apiKey.trim()
  const loopback = LOOPBACK.includes(base.hostname)
  if (!PROVIDER_KINDS.includes(input.kind) ||
      (base.protocol !== 'https:' && !(loopback && base.protocol === 'http:')) ||
      base.username || base.password || base.search || base.hash ||
      !model || model.length > 180 || /[\x00-\x1f\x7f]/.test(model) ||
      apiKey.length > 1024 || (apiKey ? /[^\x21-\x7e]/.test(apiKey) : !loopback)) {
    throw new ProviderError('CONFIG')
  }
  return { ...input, baseUrl: base.href.replace(/\/+$/, ''), model, apiKey }
}

function resolveEndpoint(config: ProviderConfig) {
  const endpoint = new URL(config.baseUrl)
  const root = endpoint.pathname.replace(/\/+$/, '')
  const isOpenCode = endpoint.origin === 'https://opencode.ai'
  const prefix = isOpenCode && ['/inference', '/inference/go'].includes(root)
    ? root + OPEN_CODE_PATHS[config.kind]
    : root
  const suffix = {
    openai: '/chat/completions',
    responses: '/responses',
    anthropic: '/messages',
    gemini: '/models/' + encodeURIComponent(config.model.replace(/^models\//, '')) + ':generateContent',
  }[config.kind]
  endpoint.pathname = prefix.endsWith(suffix) ? prefix : prefix + suffix
  const upstream = PROXY_ENDPOINTS[endpoint.origin + endpoint.pathname.slice(0, -suffix.length)]
  return { endpoint, upstream, isOpenCode }
}

function configureRequest(config: ProviderConfig, options: GenerateOptions) {
  const { endpoint, upstream, isOpenCode } = resolveEndpoint(config)
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' }
  if (config.useProxy) {
    if (!upstream || !config.apiKey || (config.kind !== 'openai' && config.kind !== 'responses') ||
        (upstream === 'venice' && config.kind !== 'openai')) throw new ProviderError('CONFIG')
    headers['X-ChainChat-Upstream'] = upstream
    headers['X-ChainChat-Protocol'] = config.kind
    headers['X-ChainChat-Key'] = config.apiKey
  } else if (config.apiKey) {
    if (config.kind === 'anthropic' && !isOpenCode) headers['X-Api-Key'] = config.apiKey
    else if (config.kind === 'gemini' && !isOpenCode) headers['X-Goog-Api-Key'] = config.apiKey
    else headers.Authorization = `Bearer ${config.apiKey}`
  }
  if (config.kind === 'anthropic') {
    headers['Anthropic-Version'] = '2023-06-01'
    if (endpoint.origin === 'https://api.anthropic.com') headers['Anthropic-Dangerous-Direct-Browser-Access'] = 'true'
  }
  if (isOpenCode) {
    const sessionId = options.sessionId?.replace(/^ses_/, '')
    const safeId = sessionId && /^[a-zA-Z0-9_-]{1,120}$/.test(sessionId)
      ? sessionId
      : (defaultOpenCodeSession ??= crypto.randomUUID())
    headers['X-OpenCode-Session'] = 'ses_' + safeId
  }
  return { url: config.useProxy ? PROXY_PATH : endpoint.href, headers }
}

function responseError(status: number): ProviderError {
  let code: ProviderErrorCode
  switch (status) {
    case 401: code = 'AUTH'; break
    case 403: code = 'ACCESS'; break
    case 404: code = 'MODEL'; break
    case 402:
    case 429: code = 'LIMIT'; break
    case 400:
    case 405:
    case 422: code = 'REQUEST'; break
    default: code = 'HTTP'
  }
  return new ProviderError(code, status)
}

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body) throw new ProviderError('RESPONSE')
  if (Number(response.headers.get('Content-Length')) > MAX_RESPONSE_BYTES) {
    void response.body.cancel().catch(() => {})
    throw new ProviderError('RESPONSE_LIMIT')
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  let complete = false
  try {
    for (let row = await reader.read(); !row.done; row = await reader.read()) {
      bytes += row.value.byteLength
      if (bytes > MAX_RESPONSE_BYTES) throw new ProviderError('RESPONSE_LIMIT')
      text += decoder.decode(row.value, { stream: true })
    }
    complete = true
    return JSON.parse(text + decoder.decode())
  } finally {
    if (!complete) void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/** Issue one model request. The caller owns the API key, local tools, and reply release. */
export async function generate(
  input: ProviderConfig,
  messages: readonly ProviderMessage[],
  options: GenerateOptions = {},
) {
  if (options.signal?.aborted) throw new ProviderError('ABORTED')
  const config = normalizeConfig(input)
  const tools = options.tools ?? []
  const { url, headers } = configureRequest(config, options)
  const body = JSON.stringify(requestBody(config, messages, tools))
  if (config.apiKey.length >= 12 && body.includes(JSON.stringify(config.apiKey).slice(1, -1))) {
    throw new ProviderError('REQUEST')
  }
  const controller = new AbortController()
  const abort = () => controller.abort()
  options.signal?.addEventListener('abort', abort, { once: true })
  let timedOut = false
  const requestedTimeout = options.timeoutMs ?? 120_000
  const timeout = Number.isFinite(requestedTimeout) ? Math.min(Math.max(requestedTimeout, 1), MAX_TIMEOUT) : 120_000
  const timer = setTimeout(() => {
    timedOut = true
    abort()
  }, timeout)
  let connected = false
  try {
    const response = await (options.fetch ?? globalThis.fetch)(url, {
      method: 'POST',
      headers,
      body,
      signal: controller.signal,
      mode: config.useProxy ? 'same-origin' : 'cors',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    })
    connected = true
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      throw responseError(response.status)
    }
    const decoded = await boundedJson(response)
    if (controller.signal.aborted) throw new ProviderError('ABORTED')
    return parseReply(config, decoded, tools)
  } catch (error) {
    if (controller.signal.aborted) throw new ProviderError(timedOut ? 'TIMEOUT' : 'ABORTED')
    if (error instanceof ProviderError) throw error
    throw new ProviderError(connected ? 'RESPONSE' : 'NETWORK')
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', abort)
  }
}
