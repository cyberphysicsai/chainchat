import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const reviewPrefix = 'You are an advisor reading this conversation. Tools are disabled;';
export const advicePrefix = 'Advisor: an automatic advisor read this conversation';
export const prompts = Object.freeze({
  active: 'Run the synthetic advisor-active case.',
  late: 'Run the synthetic advisor-late case.',
  unrelated: 'Run the synthetic advisor-neighbor control.',
  consume: 'Run the synthetic advisor-next-turn case.',
  consumed: 'Run the synthetic advisor-consumed control.',
});
const caseNames = Object.keys(prompts);
const text = (value) => typeof value === 'string' ? value
  : Array.isArray(value) ? value.map((part) => part?.text ?? '').join('\n') : '';
const prohibited = new Set(['exec', 'process', 'write', 'edit', 'apply_patch', 'browser']);
// Unowned OpenAI-compatible routes normalize continuation IDs to alphanumeric.
const readCallId = (phase, note) => 'calladvisor' + phase + note;
function boundary(condition, code, shape) {
  if (!condition) throw Object.assign(new Error('The synthetic Advisor wire failed a fixed boundary'), {
    advisorBoundary: code,
    ...(shape ? { advisorReadShape: shape } : {}),
  });
}

function writeCompletion(exchange, fields, terminal) {
  const { response, body } = exchange;
  assert.ok(!exchange.released && !response.destroyed);
  exchange.released = true;
  const frame = { id: 'chatcmpl-' + randomUUID(), created: Math.floor(Date.now() / 1000), model: body.model };
  const message = { role: 'assistant', ...fields };
  const usage = { prompt_tokens: 104, completion_tokens: 14, total_tokens: 118 };
  if (!body.stream) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      ...frame, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: terminal }], usage,
    }));
    return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const chunks = [
    { choices: [{ index: 0, delta: message, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: terminal }], usage },
  ];
  response.end(chunks.map((row) => 'data: ' + JSON.stringify({
    ...frame, object: 'chat.completion.chunk', ...row,
  }) + '\n\n').join('') + 'data: [DONE]\n\n');
}

async function readBoundedRequest(request) {
  const parts = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    assert.ok(size <= 1024 * 1024, 'Loopback inference payload exceeds fixture cap');
    parts.push(chunk);
  }
  return Buffer.concat(parts).toString('utf8');
}

function owningPrompt(messages) {
  for (const message of messages.slice().reverse()) {
    if (message.role !== 'user') continue;
    const body = text(message.content);
    const matched = caseNames.find((name) => body.includes(prompts[name]));
    if (matched) return matched;
  }
}

/**
 * Inert transport until start() is called. The owning runner is responsible
 * for its fresh workspace and a network-denying stock Gateway Job boundary.
 */
export function createAdvisorPeer({ selectedModel, defaultModel, key, gatewayKey, notes }) {
  assert.ok(selectedModel && defaultModel && selectedModel !== defaultModel);
  assert.ok(key && gatewayKey && key !== gatewayKey);
  assert.deepEqual(Object.keys(notes).sort(), ['alpha', 'beta', 'gamma']);
  const scratch = realpathSync(process.cwd());
  assert.match(path.basename(scratch), /^cc-advisor-gateway-[0-9a-f]{32}$/u);
  const workspace = path.join(scratch, 'workspace');
  assert.equal(realpathSync(workspace), workspace);
  for (const [name, entry] of Object.entries(notes)) {
    assert.ok(typeof entry.value === 'string' && entry.value.length > 0 && entry.value.length <= 80);
    assert.equal(entry.file, path.join(workspace, name + '.txt'));
    const stat = lstatSync(entry.file);
    assert.ok(stat.isFile() && stat.nlink === 1 && stat.size <= 100);
    assert.equal(realpathSync(entry.file), entry.file);
  }
  const calls = new Map();
  const activeResponses = new Set();
  let fault;
  const peer = createServer(async (request, response) => {
    activeResponses.add(response);
    response.once('close', () => activeResponses.delete(response));
    try {
      if (request.method === 'GET' && request.url === '/v1/models') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ data: [{ id: selectedModel }, { id: defaultModel }] }));
        return;
      }
      boundary(request.method === 'POST' && request.url === '/v1/chat/completions', 'provider-route');
      boundary(request.headers.authorization === 'Bearer ' + key, 'provider-auth');
      const raw = await readBoundedRequest(request);
      boundary(![key, gatewayKey].some((credential) => raw.includes(credential)), 'provider-credential-isolation');
      const body = JSON.parse(raw);
      boundary(body.model === selectedModel, 'session-selected-model');
      boundary(Array.isArray(body.messages), 'provider-transcript-shape');
      const kind = owningPrompt(body.messages);
      boundary(kind, 'unclassified-provider-work');
      const toolResults = body.messages.filter((row) => row.role === 'tool' && typeof row.tool_call_id === 'string');
      const toolCalls = body.messages.filter((row) => row.role === 'assistant' && Array.isArray(row.tool_calls))
        .flatMap((row) => row.tool_calls);
      const reviewed = body.messages.some((row) => row.role === 'user' && text(row.content).includes(reviewPrefix));
      const schemas = body.tools ?? [];
      boundary(Array.isArray(schemas) && schemas.every((tool) => tool?.type === 'function' &&
        typeof tool.function?.name === 'string'), 'unsupported-provider-tool-schema');
      const tools = schemas.map((tool) => tool.function.name);
      boundary(!tools.some((name) => prohibited.has(name.toLowerCase())), 'unexpected-action-schema');
      const observed = body.messages.map((row) => text(row.content)).join('\n');
      const latestInput = text(body.messages.findLast((row) => row.role === 'user' && text(row.content).includes(prompts[kind]))?.content);
      const exchangeKey = kind + '/' + (reviewed ? 'review' : calls.has(kind + '/initial')
        ? calls.has(kind + '/held') ? 'after-steer' : 'held'
        : 'initial');
      boundary(!calls.has(exchangeKey) && calls.size < 10, 'unexpected-provider-call-count');
      if (reviewed) {
        boundary(kind === 'active' || kind === 'late', 'unexpected-review-owner');
        // The stock OpenAI-completions fork preserves the parent's tool definitions
        // for cache affinity and overrides the provider's choice to disable them.
        boundary(body.tool_choice === 'none' || (schemas.length === 0 && body.tool_choice === undefined),
          'fork-provider-tools-not-disabled');
      }
      calls.set(exchangeKey, {
        response, body, kind, reviewed, tools, schemas, observed, latestInput, toolCalls, toolResults, released: false,
      });
    } catch (error) {
      fault ??= error;
      if (!response.headersSent) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end('{"error":{"message":"Synthetic Advisor wire contract rejected the request."}}');
      } else {
        response.destroy();
      }
    }
  });
  return {
    async start() {
      assert.equal(peer.listening, false);
      const ready = once(peer, 'listening');
      peer.listen(0, '127.0.0.1');
      await ready;
      return { port: peer.address().port, baseUrl: 'http://127.0.0.1:' + peer.address().port + '/v1' };
    },
    async waitFor(name, timeoutMs = 45_000) {
      const deadline = performance.now() + timeoutMs;
      while (performance.now() < deadline) {
        if (fault) throw fault;
        if (calls.has(name)) return calls.get(name);
        await delay(80);
      }
      throw new Error('No owned synthetic request for ' + name);
    },
    answer(exchange, value) {
      assert.ok(typeof value === 'string' && value.length <= 180 && !exchange.reviewed);
      writeCompletion(exchange, { content: value }, 'stop');
    },
    correct(exchange, value) {
      assert.ok(exchange.reviewed && typeof value === 'string' && value.length <= 120);
      writeCompletion(exchange, { content: 'CORRECTION\n' + value }, 'stop');
    },
    assertReviewToolProjection(parent, review) {
      boundary(!parent.reviewed && review.reviewed && parent.kind === review.kind, 'unexpected-review-owner');
      if (review.schemas.length > 0) {
        try {
          assert.deepEqual(review.schemas, parent.schemas);
        } catch {
          boundary(false, 'fork-replayed-different-tool-schemas');
        }
      }
      return review.schemas.length === 0 ? 'omitted' : 'replayed-with-tool-choice-none';
    },
    emitReads(exchange, allowed) {
      const phase = allowed.join(',');
      assert.ok((exchange.kind === 'active' || exchange.kind === 'late') && !exchange.reviewed);
      assert.ok(phase === 'alpha,beta' || (phase === 'gamma' && exchange.kind === 'active'));
      const read = exchange.tools.find((name) => name.toLowerCase() === 'read');
      boundary(read, 'workspace-read-not-exposed');
      const tool_calls = allowed.map((entry, index) => ({
        ...(exchange.body.stream ? { index } : {}),
        type: 'function',
        id: readCallId(exchange.kind, entry),
        function: { name: read, arguments: JSON.stringify({ path: notes[entry].file }) },
      }));
      writeCompletion(exchange, { content: null, tool_calls }, 'tool_calls');
    },
    assertReadsObserved(exchange, phase, expected) {
      for (const note of expected) {
        const id = readCallId(phase, note);
        const canary = notes[note].value;
        const calls = exchange.toolCalls.filter((call) => call?.id === id);
        const results = exchange.toolResults.filter((row) => row.tool_call_id === id);
        const name = calls[0]?.function?.name;
        const matchedRead = calls.length === 1 && typeof name === 'string' && name.toLowerCase() === 'read';
        const matchedCanary = results.length === 1 && text(results[0].content).includes(canary);
        if (!matchedRead || !matchedCanary) {
          boundary(false, exchange.reviewed ? 'review-read-result-missing' : 'parent-read-result-missing', {
            phase, note,
            toolCallCount: Math.min(exchange.toolCalls.length, 16),
            toolResultCount: Math.min(exchange.toolResults.length, 16),
            matchingCalls: Math.min(calls.length, 16),
            matchingResults: Math.min(results.length, 16),
            matchedRead, matchedCanary,
            canaryInOtherToolResult: exchange.toolResults.some((row) =>
              row.tool_call_id !== id && text(row.content).includes(canary)),
            canaryInTranscript: exchange.observed.includes(canary),
          });
        }
      }
    },
    assertSettled(expected) {
      if (fault) throw fault;
      assert.deepEqual([...calls.keys()].sort(), [...expected].sort(), 'Unexpected synthetic model call sequence');
      assert.ok([...calls.values()].every((call) => call.released), 'Unreleased synthetic stream');
    },
    async close() {
      for (const response of activeResponses) response.destroy();
      if (peer.listening) await new Promise((resolve) => {
        peer.close(resolve);
        peer.closeAllConnections();
      });
    },
  };
}
