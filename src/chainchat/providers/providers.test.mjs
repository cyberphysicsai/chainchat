import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

const source = new URL('./', import.meta.url).href
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(source) && specifier.startsWith('./') && specifier.endsWith('.js')) {
      return next(specifier.replace(/\.js$/, '.ts'), context)
    }
    return next(specifier, context)
  },
})
const { generate } = await import('./index.ts')
const key = 'fixture-key-kept-only-in-memory'
const tools = [{
  name: 'project_read',
  description: 'Read one project file',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
}]
const messages = [{ role: 'system', content: 'Your exact skill instructions.' }, { role: 'user', content: 'Read the test file.' }]
const nativeCall = { id: 'call-1', name: 'project_read', arguments: { path: 'hello.txt' } }
const ran = (reply) => [
  ...messages,
  { role: 'assistant', content: reply.text, toolCalls: reply.toolCalls, continuation: reply.continuation },
  { role: 'tool', name: nativeCall.name, toolCallId: nativeCall.id, content: '{"result":"hello"}' },
]
const cfg = (kind = 'openai', baseUrl = 'https://api.deepseek.com') => ({
  kind, baseUrl, apiKey: key, model: 'example-model',
})
const chat = (text = 'Finished.') => ({ choices: [{ message: { content: text }, finish_reason: 'stop' }] })
const recorder = (...replies) => {
  const requests = []
  const fetch = async (url, request) => {
    const body = JSON.parse(request.body)
    requests.push({ url, ...request, body })
    assert.ok(!request.body.includes(key), 'Key must stay out of the model conversation')
    const payload = replies[requests.length - 1]
    return payload instanceof Response ? payload : Response.json(payload)
  }
  return { requests, fetch }
}

test('DeepSeek Chat Completions passes the exact system prompt and loops project tools', async () => {
  const mock = recorder({
    choices: [{ message: { content: null, tool_calls: [{
      id: nativeCall.id, type: 'function',
      function: { name: nativeCall.name, arguments: JSON.stringify(nativeCall.arguments) },
    }] }, finish_reason: 'tool_calls' }],
  }, chat())
  const reply = await generate(cfg(), messages, { tools, fetch: mock.fetch })
  assert.deepEqual(reply.toolCalls, [nativeCall])
  const result = await generate(cfg(), ran(reply), { tools, fetch: mock.fetch })
  assert.equal(result.text, 'Finished.')
  const first = mock.requests[0], second = mock.requests[1]
  assert.equal(first.url, 'https://api.deepseek.com/chat/completions')
  assert.equal(first.headers.Authorization, 'Bearer ' + key)
  assert.equal(first.mode, 'cors')
  assert.equal(first.credentials, 'omit')
  assert.equal(first.redirect, 'error')
  assert.equal(first.referrerPolicy, 'no-referrer')
  assert.deepEqual(first.body.messages, messages)
  assert.equal(first.body.thinking.type, 'disabled')
  assert.deepEqual(first.body.tools[0].function.parameters, tools[0].inputSchema)
  assert.equal(second.body.messages[2].tool_calls[0].id, nativeCall.id)
  assert.equal(second.body.messages[3].tool_call_id, nativeCall.id)
})

test('OpenAI Responses returns matching tool outputs and replays encrypted reasoning in-memory', async () => {
  const reasoning = { type: 'reasoning', id: 'rs-1', summary: [], encrypted_content: 'opaque-ciphertext' }
  const call = { type: 'function_call', id: 'fc-1', call_id: nativeCall.id, name: nativeCall.name,
    arguments: JSON.stringify(nativeCall.arguments), status: 'completed' }
  const mock = recorder({ status: 'completed', output: [reasoning, call] }, {
    status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done' }] }],
  })
  const config = cfg('responses', 'https://api.openai.com/v1/responses')
  const result = await generate(config, messages, { tools, fetch: mock.fetch })
  assert.deepEqual(result.toolCalls, [nativeCall])
  assert.equal((await generate(config, ran(result), { tools, fetch: mock.fetch })).text, 'Done')
  assert.equal(mock.requests[0].url, 'https://api.openai.com/v1/responses')
  assert.deepEqual(mock.requests[0].body.include, ['reasoning.encrypted_content'])
  assert.equal(mock.requests[0].body.store, false)
  assert.deepEqual(mock.requests[1].body.input.slice(2), [
    reasoning, call, { type: 'function_call_output', call_id: nativeCall.id, output: '{"result":"hello"}' },
  ])
})

test('Anthropic sends explicit browser headers and groups tool results by assistant message', async () => {
  const signed = { type: 'thinking', thinking: 'opaque note', signature: 'provider-signature' }
  const first = { type: 'tool_use', id: nativeCall.id, name: nativeCall.name, input: nativeCall.arguments }
  const second = { type: 'tool_use', id: 'call-2', name: nativeCall.name, input: nativeCall.arguments }
  const mock = recorder(
    { content: [signed, first, second], stop_reason: 'tool_use' },
    { content: [{ type: 'text', text: 'Done' }], stop_reason: 'end_turn' },
  )
  const config = cfg('anthropic', 'https://api.anthropic.com/v1')
  const reply = await generate(config, messages, { tools, fetch: mock.fetch })
  assert.equal(reply.toolCalls.length, 2)
  assert.equal((await generate(config, [...ran(reply), {
    role: 'tool', name: nativeCall.name, toolCallId: 'call-2', content: 'second result',
  }], { tools, fetch: mock.fetch })).text, 'Done')
  assert.equal(mock.requests[0].url, 'https://api.anthropic.com/v1/messages')
  assert.equal(mock.requests[0].headers['X-Api-Key'], key)
  assert.equal(mock.requests[0].headers['Anthropic-Dangerous-Direct-Browser-Access'], 'true')
  assert.equal(mock.requests[0].body.system, messages[0].content)
  assert.deepEqual(mock.requests[1].body.messages[1].content, [signed, first, second])
  assert.deepEqual(mock.requests[1].body.messages[2].content.map((part) => part.tool_use_id), ['call-1', 'call-2'])
})

test('Gemini passes thought signatures and stable function IDs through the tool roundtrip', async () => {
  const call = { functionCall: { id: nativeCall.id, name: nativeCall.name, args: nativeCall.arguments }, thoughtSignature: 'opaque' }
  const mock = recorder(
    { candidates: [{ content: { parts: [call] }, finishReason: 'STOP' }] },
    { candidates: [{ content: { parts: [{ text: 'Private thought', thought: true }, { text: 'Done' }] } }] },
  )
  const config = cfg('gemini', 'https://generativelanguage.googleapis.com/v1beta/')
  const reply = await generate(config, messages, { tools, fetch: mock.fetch })
  assert.deepEqual(reply.toolCalls, [nativeCall])
  assert.equal((await generate(config, ran(reply), { tools, fetch: mock.fetch })).text, 'Done')
  assert.equal(mock.requests[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/example-model:generateContent')
  assert.equal(mock.requests[0].headers['X-Goog-Api-Key'], key)
  assert.equal(mock.requests[0].body.systemInstruction.parts[0].text, messages[0].content)
  assert.deepEqual(mock.requests[0].body.tools[0].functionDeclarations[0].parametersJsonSchema, tools[0].inputSchema)
  assert.deepEqual(mock.requests[1].body.contents[1].parts, [call])
  assert.deepEqual(mock.requests[1].body.contents[2].parts, [
    { functionResponse: { id: nativeCall.id, name: nativeCall.name, response: { result: 'hello' } } },
  ])
})

test('OpenCode routes the bare Go base and sends a stable session ID', async () => {
  const mock = recorder(chat(), chat())
  const config = cfg('openai', 'https://opencode.ai/inference/go')
  await generate(config, messages, { sessionId: 'agent-1', fetch: mock.fetch })
  await generate(config, messages, { sessionId: 'agent-1', fetch: mock.fetch })
  assert.equal(mock.requests[0].url, 'https://opencode.ai/inference/go/openai/v1/chat/completions')
  assert.deepEqual(mock.requests.map((request) => request.headers['X-OpenCode-Session']), ['ses_agent-1', 'ses_agent-1'])
})

test('explicit relay opt-in sends a fixed route ID and rejects arbitrary endpoints', async () => {
  const mock = recorder(chat())
  await generate({
    ...cfg('openai', 'https://opencode.ai/inference/go/openai/v1'), useProxy: true,
  }, messages, { sessionId: 'agent-1', fetch: mock.fetch })
  assert.equal(mock.requests[0].url, '/chat/provider.php')
  assert.equal(mock.requests[0].mode, 'same-origin')
  assert.equal(mock.requests[0].headers['X-ChainChat-Upstream'], 'opencode-go')
  assert.equal(mock.requests[0].headers['X-ChainChat-Protocol'], 'openai')
  assert.equal(mock.requests[0].headers['X-ChainChat-Key'], key)
  assert.equal(mock.requests[0].headers.Authorization, undefined)
  const blocked = [
    cfg('openai', 'https://127.0.0.1/opencode.ai/inference/go/openai/v1'),
    cfg('openai', 'https://opencode.ai:444/inference/go/openai/v1'),
    cfg('openai', 'https://opencode.ai/inference/go/openai/v1/user'),
    cfg('responses', 'https://api.venice.ai/api/v1'),
  ]
  for (const config of blocked) {
    await assert.rejects(generate({ ...config, useProxy: true }, messages, { fetch: mock.fetch }), { code: 'CONFIG' })
  }
  assert.equal(mock.requests.length, 1)
})

test('CORS, provider HTTP, malformed JSON and accidental key echoes surface fixed errors', async () => {
  await assert.rejects(generate(cfg(), messages, {
    fetch: async () => { throw new Error('request diagnostic: ' + key) },
  }), (error) => error.code === 'NETWORK' && !error.message.includes(key))
  const http = recorder(new Response('upstream diagnostic: ' + key, { status: 401 }))
  await assert.rejects(generate(cfg(), messages, { fetch: http.fetch }),
    (error) => error.code === 'AUTH' && error.status === 401 && !error.message.includes(key))
  const malformed = recorder(new Response('not json'))
  await assert.rejects(generate(cfg(), messages, { fetch: malformed.fetch }), { code: 'RESPONSE' })
  const echo = recorder(chat(key))
  await assert.rejects(generate(cfg(), messages, { fetch: echo.fetch }), { code: 'RESPONSE' })
  await assert.rejects(generate(cfg(), [{ role: 'user', content: key }], { fetch: http.fetch }), { code: 'REQUEST' })
  assert.equal(http.requests.length, 1)
})

test('invalid and unadvertised tool calls are blocked before execution', async () => {
  const invalid = recorder({
    choices: [{ message: { tool_calls: [{ id: '1', function: { name: 'project_read', arguments: '[1,2]' } }] } }],
  })
  await assert.rejects(generate(cfg(), messages, { tools, fetch: invalid.fetch }), { code: 'TOOL' })
  const extra = recorder({
    choices: [{ message: { tool_calls: [{ id: '1', function: { name: 'project_delete_all', arguments: '{}' } }] } }],
  })
  await assert.rejects(generate(cfg(), messages, { tools, fetch: extra.fetch }), { code: 'TOOL' })
})

test('user cancellation and provider timeout abort their in-flight request', async () => {
  const mockFetch = async (_url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
  })
  const controller = new AbortController()
  const request = generate(cfg(), messages, { signal: controller.signal, fetch: mockFetch })
  controller.abort()
  await assert.rejects(request, { code: 'ABORTED' })
  await assert.rejects(generate(cfg(), messages, { timeoutMs: 5, fetch: mockFetch }), { code: 'TIMEOUT' })
})

test('a chunked upstream response is cancelled at the browser memory ceiling', async () => {
  const chunk = new Uint8Array(1024 * 1024)
  let cancelled = false
  const body = new ReadableStream({
    pull(controller) { controller.enqueue(chunk) },
    cancel() { cancelled = true },
  })
  const mock = recorder(new Response(body))
  await assert.rejects(generate(cfg(), messages, { fetch: mock.fetch }), { code: 'RESPONSE_LIMIT' })
  assert.equal(cancelled, true)
})

test('only explicit loopback permits development HTTP or an empty key', async () => {
  const mock = recorder(chat())
  await assert.rejects(generate(cfg('openai', 'http://api.example.com/v1'), messages, { fetch: mock.fetch }), { code: 'CONFIG' })
  await assert.rejects(generate(cfg('openai', 'https://a:b@api.example.com/v1'), messages, { fetch: mock.fetch }), { code: 'CONFIG' })
  await assert.rejects(generate(cfg('openai', 'https://api.example.com/v1?token=secret'), messages, { fetch: mock.fetch }), { code: 'CONFIG' })
  await generate({ ...cfg('openai', 'http://127.0.0.1:8201/v1'), apiKey: '' }, messages, { fetch: mock.fetch })
  assert.equal(mock.requests[0].url, 'http://127.0.0.1:8201/v1/chat/completions')
  assert.equal(mock.requests[0].headers.Authorization, undefined)
})
