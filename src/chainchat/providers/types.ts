export type ProviderKind = 'openai' | 'responses' | 'anthropic' | 'gemini'
export type JsonObject = Record<string, unknown>

export interface ProviderConfig {
  kind: ProviderKind
  baseUrl: string
  model: string
  apiKey: string
  useProxy?: boolean
}

export interface ToolCall {
  id: string
  name: string
  arguments: JsonObject
}

export interface ProviderTool {
  name: string
  description: string
  inputSchema: JsonObject
}

/** Native continuation is opaque to callers. Keep it in the current agent run. */
export interface ProviderContinuation {
  kind: ProviderKind
  baseUrl: string
  model: string
  parts?: JsonObject[]
  reasoning?: string
}

export type ProviderMessage =
  | { role: 'system' | 'user'; content: string }
  | {
      role: 'assistant'
      content: string
      toolCalls?: readonly ToolCall[]
      continuation?: ProviderContinuation
    }
  | { role: 'tool'; toolCallId: string; name: string; content: string }

export interface ProviderReply {
  text: string
  toolCalls: ToolCall[]
  finishReason: string
  continuation?: ProviderContinuation
}

export interface GenerateOptions {
  tools?: readonly ProviderTool[]
  signal?: AbortSignal
  sessionId?: string
  timeoutMs?: number
  fetch?: typeof globalThis.fetch
}

const errorMessages = {
  CONFIG: 'Enter a valid provider URL, model ID, and API key.',
  ABORTED: 'Generation stopped.',
  TIMEOUT: 'The model connection timed out. Try again.',
  NETWORK: 'The browser could not reach this provider. Check the API URL and whether the endpoint allows requests from this site.',
  AUTH: 'The provider rejected this API key. Check the key and its permissions.',
  ACCESS: 'The provider denied access. Check the model and your plan or key scope.',
  MODEL: 'The API path or model is unavailable. Check the provider URL and exact model ID.',
  LIMIT: 'The provider has a rate or usage limit. Check your balance or wait and retry.',
  REQUEST: 'The provider rejected the request. Check the endpoint, model, and its tool support.',
  HTTP: 'The provider could not complete the request. Try again.',
  RESPONSE: 'The provider returned an incomplete or unreadable response.',
  RESPONSE_LIMIT: 'The provider response exceeded the memory limit.',
  TOOL: 'The model returned an invalid tool request. Try again.',
} as const

export type ProviderErrorCode = keyof typeof errorMessages

export class ProviderError extends Error {
  readonly code: ProviderErrorCode
  readonly status?: number

  constructor(code: ProviderErrorCode, status?: number) {
    super(errorMessages[code])
    this.name = 'ProviderError'
    this.code = code
    this.status = status
  }
}
