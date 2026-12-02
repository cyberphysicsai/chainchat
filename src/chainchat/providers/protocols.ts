import {
  ProviderError,
  type JsonObject,
  type ProviderConfig,
  type ProviderContinuation,
  type ProviderMessage,
  type ProviderReply,
  type ProviderTool,
  type ToolCall,
} from './types.js'

export const isRecord = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const record = (value: unknown): JsonObject => (isRecord(value) ? value : {})
const rows = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const string = (value: unknown): string => (typeof value === 'string' ? value : '')

function continuation(config: ProviderConfig, more: Pick<ProviderContinuation, 'parts' | 'reasoning'>) {
  return { kind: config.kind, baseUrl: config.baseUrl, model: config.model, ...more }
}

function getContinuation(config: ProviderConfig, message: Extract<ProviderMessage, { role: 'assistant' }>) {
  const prior = message.continuation
  return prior?.kind === config.kind &&
    prior.baseUrl === config.baseUrl &&
    prior.model === config.model
    ? prior
    : undefined
}

function parseArguments(value: unknown) {
  let parsed: unknown = value
  if (typeof value === 'string') {
    if (value.length > 1024 * 1024) throw new ProviderError('TOOL')
    try {
      parsed = JSON.parse(value)
    } catch {
      throw new ProviderError('TOOL')
    }
  }
  if (!isRecord(parsed)) throw new ProviderError('TOOL')
  return parsed
}

function call(id: unknown, name: unknown, args: unknown): ToolCall {
  if (typeof id !== 'string' || !id || id.length > 256 ||
      typeof name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
    throw new ProviderError('TOOL')
  }
  return { id, name, arguments: parseArguments(args) }
}

function textResult(value: string): JsonObject {
  try {
    const parsed: unknown = JSON.parse(value)
    if (isRecord(parsed)) return parsed
  } catch {
    // Tool results may be human-readable text rather than JSON.
  }
  return { result: value }
}

function systemText(messages: readonly ProviderMessage[]) {
  return messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n\n')
}

function openAIChatRequest(config: ProviderConfig, messages: readonly ProviderMessage[], tools: readonly ProviderTool[]) {
  const params = tools.length
    ? { tools: tools.map((tool) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
      })) }
    : {}
  const deepSeekDirect = new URL(config.baseUrl).hostname === 'api.deepseek.com'
  return {
    model: config.model,
    stream: false,
    messages: messages.map((message): JsonObject => {
      if (message.role === 'tool') return { role: 'tool', content: message.content, tool_call_id: message.toolCallId }
      if (message.role !== 'assistant') return { role: message.role, content: message.content }
      const saved = getContinuation(config, message)
      return {
        role: 'assistant',
        content: message.content || null,
        ...(message.toolCalls?.length ? { tool_calls: message.toolCalls.map((tool) => ({
          id: tool.id,
          type: 'function',
          function: { name: tool.name, arguments: JSON.stringify(tool.arguments) },
        })) } : {}),
        ...(saved?.reasoning ? { reasoning_content: saved.reasoning } : {}),
      }
    }),
    ...params,
    // DeepSeek requires complete reasoning pass-back with project tools in thinking mode.
    // Direct DeepSeek chat uses its documented non-thinking tool-call mode.
    ...(deepSeekDirect && tools.length ? { thinking: { type: 'disabled' } } : {}),
  }
}

function openAIResponsesRequest(config: ProviderConfig, messages: readonly ProviderMessage[], tools: readonly ProviderTool[]) {
  const input: JsonObject[] = []
  for (const message of messages) {
    if (message.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: message.toolCallId, output: message.content })
      continue
    }
    if (message.role !== 'assistant') {
      input.push({ role: message.role, content: message.content })
      continue
    }
    const saved = getContinuation(config, message)
    if (saved?.parts?.length) {
      input.push(...saved.parts)
      continue
    }
    if (message.content) input.push({ role: 'assistant', content: message.content })
    for (const tool of message.toolCalls ?? []) {
      input.push({ type: 'function_call', call_id: tool.id, name: tool.name, arguments: JSON.stringify(tool.arguments) })
    }
  }
  return {
    model: config.model,
    input,
    stream: false,
    store: false,
    ...(new URL(config.baseUrl).hostname === 'api.openai.com'
      ? { include: ['reasoning.encrypted_content'] }
      : {}),
    ...(tools.length ? { tools: tools.map((tool) => ({
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
      strict: false,
    })) } : {}),
  }
}

function anthropicRequest(config: ProviderConfig, messages: readonly ProviderMessage[], tools: readonly ProviderTool[]) {
  const conversation: { role: 'user' | 'assistant'; content: JsonObject[] }[] = []
  const append = (role: 'user' | 'assistant', content: JsonObject[]) => {
    const last = conversation.at(-1)
    if (last?.role === role) last.content.push(...content)
    else conversation.push({ role, content })
  }
  for (const message of messages) {
    if (message.role === 'system') continue
    if (message.role === 'tool') {
      append('user', [{ type: 'tool_result', tool_use_id: message.toolCallId, content: message.content }])
    } else if (message.role === 'assistant') {
      const saved = getContinuation(config, message)
      append('assistant', saved?.parts ? [...saved.parts] : [
        ...(message.content ? [{ type: 'text', text: message.content }] : []),
        ...(message.toolCalls ?? []).map((tool) => ({ type: 'tool_use', id: tool.id, name: tool.name, input: tool.arguments })),
      ])
    } else {
      append('user', [{ type: 'text', text: message.content }])
    }
  }
  return {
    model: config.model,
    max_tokens: 8192,
    stream: false,
    ...(systemText(messages) ? { system: systemText(messages) } : {}),
    messages: conversation,
    ...(tools.length ? { tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema,
    })) } : {}),
  }
}

function geminiRequest(config: ProviderConfig, messages: readonly ProviderMessage[], tools: readonly ProviderTool[]) {
  const contents: { role: 'user' | 'model'; parts: JsonObject[] }[] = []
  const callIds = new Map<string, string>()
  const append = (role: 'user' | 'model', parts: JsonObject[]) => {
    const last = contents.at(-1)
    if (last?.role === role) last.parts.push(...parts)
    else contents.push({ role, parts })
  }
  for (const message of messages) {
    if (message.role === 'system') continue
    if (message.role === 'tool') {
      const id = callIds.get(message.toolCallId)
      append('user', [{ functionResponse: { ...(id ? { id } : {}), name: message.name, response: textResult(message.content) } }])
    } else if (message.role === 'assistant') {
      const saved = getContinuation(config, message)
      const parts: JsonObject[] = saved?.parts ?? [
        ...(message.content ? [{ text: message.content }] : []),
        ...(message.toolCalls ?? []).map((tool) => ({ functionCall: { name: tool.name, args: tool.arguments } })),
      ]
      append('model', [...parts])
      let index = 0
      for (const part of parts) {
        if (!isRecord(part.functionCall)) continue
        const callId = string(part.functionCall.id)
        const mapped = message.toolCalls?.[index]?.id
        if (callId && mapped) callIds.set(mapped, callId)
        index++
      }
    } else {
      append('user', [{ text: message.content }])
    }
  }
  return {
    contents,
    ...(systemText(messages) ? { systemInstruction: { parts: [{ text: systemText(messages) }] } } : {}),
    ...(tools.length ? { tools: [{ functionDeclarations: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parametersJsonSchema: tool.inputSchema,
    })) }] } : {}),
  }
}

export function requestBody(config: ProviderConfig, messages: readonly ProviderMessage[], tools: readonly ProviderTool[]) {
  switch (config.kind) {
    case 'openai': return openAIChatRequest(config, messages, tools)
    case 'responses': return openAIResponsesRequest(config, messages, tools)
    case 'anthropic': return anthropicRequest(config, messages, tools)
    case 'gemini': return geminiRequest(config, messages, tools)
  }
}

function chatReply(config: ProviderConfig, payload: JsonObject): ProviderReply {
  const choice = record(rows(payload.choices)[0])
  const message = record(choice.message)
  if (choice.finish_reason === 'content_filter' || choice.finish_reason === 'aborted') throw new ProviderError('RESPONSE')
  const toolCalls = rows(message.tool_calls).map((value) => {
    const tool = record(value)
    const method = record(tool.function)
    return call(tool.id, method.name, method.arguments)
  })
  return {
    text: typeof message.content === 'string' ? message.content : rows(message.content).map((part) => string(record(part).text)).join(''),
    toolCalls,
    finishReason: string(choice.finish_reason) || 'stop',
    ...(string(message.reasoning_content)
      ? { continuation: continuation(config, { reasoning: string(message.reasoning_content) }) }
      : {}),
  }
}

function responsesReply(config: ProviderConfig, payload: JsonObject): ProviderReply {
  if (payload.status === 'failed' || payload.status === 'cancelled') throw new ProviderError('RESPONSE')
  const parts = rows(payload.output).filter(isRecord).filter((part) =>
    ['message', 'function_call', 'reasoning'].includes(string(part.type)),
  )
  return {
    text: parts.filter((part) => part.type === 'message').flatMap((part) => rows(part.content))
      .filter(isRecord).filter((part) => part.type === 'output_text').map((part) => string(part.text)).join(''),
    toolCalls: parts.filter((part) => part.type === 'function_call')
      .map((part) => call(part.call_id, part.name, part.arguments)),
    finishReason: string(record(payload.incomplete_details).reason) || string(payload.status) || 'stop',
    continuation: continuation(config, { parts }),
  }
}

function anthropicReply(config: ProviderConfig, payload: JsonObject): ProviderReply {
  const parts = rows(payload.content).filter(isRecord).filter((part) =>
    ['text', 'tool_use', 'thinking', 'redacted_thinking'].includes(string(part.type)),
  )
  return {
    text: parts.filter((part) => part.type === 'text').map((part) => string(part.text)).join(''),
    toolCalls: parts.filter((part) => part.type === 'tool_use').map((part) => call(part.id, part.name, part.input)),
    finishReason: string(payload.stop_reason) || 'stop',
    continuation: continuation(config, { parts }),
  }
}

function geminiReply(config: ProviderConfig, payload: JsonObject): ProviderReply {
  const candidate = record(rows(payload.candidates)[0])
  const parts = rows(record(candidate.content).parts).filter(isRecord)
    .filter((part) => typeof part.text === 'string' || isRecord(part.functionCall))
  return {
    text: parts.filter((part) => part.thought !== true).map((part) => string(part.text)).join(''),
    toolCalls: parts.filter((part) => isRecord(part.functionCall)).map((part, index) => {
      const method = record(part.functionCall)
      return call(string(method.id) || `gemini-${index}`, method.name, method.args ?? {})
    }),
    finishReason: string(candidate.finishReason) || 'stop',
    continuation: continuation(config, { parts }),
  }
}

export function parseReply(config: ProviderConfig, payload: unknown, tools: readonly ProviderTool[]): ProviderReply {
  if (!isRecord(payload) || payload.error !== undefined) throw new ProviderError('RESPONSE')
  const parsers = { openai: chatReply, responses: responsesReply, anthropic: anthropicReply, gemini: geminiReply }
  const reply = parsers[config.kind](config, payload)
  if (reply.toolCalls.length > 16 ||
      new Set(reply.toolCalls.map((tool) => tool.id)).size !== reply.toolCalls.length ||
      reply.toolCalls.some((call) => !tools.some((tool) => tool.name === call.name))) {
    throw new ProviderError('TOOL')
  }
  if (!reply.text.trim() && !reply.toolCalls.length) throw new ProviderError('RESPONSE')
  // A provider's response must never place the exact configured credential in chat or a tool call.
  if (config.apiKey.length >= 12 && JSON.stringify(reply).includes(JSON.stringify(config.apiKey).slice(1, -1))) {
    throw new ProviderError('RESPONSE')
  }
  return reply
}
