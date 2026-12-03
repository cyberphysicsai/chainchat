import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

export const keys = {
  visible: 'agent:main:l42-fixture-control',
  trace: 'agent:main:l42-fixture-trace',
  timer: 'agent:main:l42-fixture-timer',
  wake: 'agent:main:l42-fixture-wake',
};
const labels = {
  visible: 'L42 synthetic control', trace: 'L42 synthetic trace',
  timer: 'L42 synthetic timer', wake: 'L42 synthetic wake',
};
const model = 'threads-event-fixture';
const prompt = 'Answer this synthetic wake fixture with the fixed checkpoint.';
const answer = 'L42 synthetic wake checkpoint.';
const seeds = {
  visible: 'L42 synthetic visible transcript seed.',
  timer: 'L42 synthetic timer transcript seed.',
  wake: 'L42 synthetic background transcript seed.',
};
const text = (content) => typeof content === 'string' ? content :
  (content ?? []).filter((item) => item.type === 'text').map((item) => item.text).join('\n');

export function classifyWakeFailure(message) {
  if (typeof message !== 'string') return 'unclassified';
  for (const [kind, pattern] of [
    ['model-auth', /api key|credential|unauthenticated|unauthorized/iu],
    ['model-routing', /selected model is unavailable|unknown model|no (?:suitable )?model|unknown provider|unsupported (?:model|api)/iu],
    ['provider-request', /provider request|400 bad request|configured endpoint/iu],
    ['resource-exhaustion', /out of memory|allocation failed|insufficient resources|not enough memory/iu],
    ['deadline', /timed out|timeout|deadline/iu],
    ['policy', /forbidden|denied by|blocked by|scope required|read.only/iu],
  ]) if (pattern.test(message)) return kind;
  return 'unclassified';
}

export function createWakeObserver() {
  const outcomes = new Map();
  return {
    onEvent(frame) {
      if (frame.event !== 'chat') return;
      const event = frame.payload;
      if (event?.sessionKey !== keys.wake || typeof event.runId !== 'string' ||
          !['final', 'aborted', 'error'].includes(event.state) || outcomes.size >= 8) return;
      outcomes.set(event.runId, { state: event.state,
        failure: event.state === 'error' ? classifyWakeFailure(event.errorMessage) : undefined });
    },
    read(runId) { return outcomes.get(runId) ?? { state: 'not-observed' }; },
  };
}

export async function startModelPeer(gatewayToken) {
  const modelToken = randomUUID();
  let requests = 0;
  let armed = false;
  let rejected;
  let observed = 0;
  let schemas;
  const server = createServer(async (request, response) => {
    observed++;
    let boundary = 'request-origin';
    try {
      assert.equal(request.socket.remoteAddress, '127.0.0.1');
      boundary = 'request-method-and-route';
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/v1/chat/completions');
      boundary = 'request-auth';
      assert.equal(request.headers.authorization, `Bearer ${modelToken}`);
      boundary = 'request-lifetime';
      assert.ok(armed && requests === 0);
      const chunks = [];
      let bytes = 0;
      boundary = 'request-size';
      for await (const chunk of request) {
        bytes += chunk.length;
        assert.ok(bytes <= 524_288);
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      boundary = 'credential-isolation';
      assert.ok(!raw.includes(gatewayToken) && !raw.includes(modelToken));
      boundary = 'request-json';
      const body = JSON.parse(raw);
      boundary = 'request-model';
      assert.equal(body.model, model);
      boundary = 'request-transcript';
      const users = body.messages.filter((entry) => entry.role === 'user');
      assert.ok(users.some((entry) => text(entry.content).includes(prompt)));
      assert.ok(!users.some((entry) => /\/trace/u.test(text(entry.content))));
      boundary = 'tools-not-offered';
      const reserved = ['exec', 'wait', 'tool_search', 'tool_describe', 'dispatch_action', 'openclaw'];
      const names = Array.isArray(body.tools) ? body.tools.map((entry) => entry?.function?.name) : [];
      schemas = { count: Math.min(names.length, 32), reserved: reserved.filter((name) => names.includes(name)),
        unknown: Math.min(names.filter((name) => !reserved.includes(name)).length, 32) };
      assert.deepEqual(body.tools ?? [], []);
      requests++;
      boundary = 'response-emission';
      const frame = { id: 'chatcmpl-' + randomUUID(), model, created: Math.floor(Date.now() / 1000) };
      const usage = { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 };
      if (body.stream !== true) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          ...frame, object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }], usage,
        }));
        return;
      }
      const chunk = { ...frame, object: 'chat.completion.chunk' };
      const frames = [
        { ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content: answer }, finish_reason: null }] },
        { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage },
      ];
      response.writeHead(200, { 'content-type': 'text/event-stream' })
        .end(frames.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n');
    } catch {
      rejected ??= boundary;
      response.writeHead(400, { 'content-type': 'application/json' })
        .end('{"error":{"message":"The owned fixture rejected an unexpected provider request."}}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  return {
    port, modelRef: `threads-fixture/${model}`,
    config: { api: 'openai-completions', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: modelToken,
      request: { allowPrivateNetwork: true },
      models: [{ id: model, name: model, input: ['text'], contextWindow: 65536, maxTokens: 256 }] },
    arm() { assert.equal(requests, 0); assert.equal(rejected, undefined); armed = true; },
    count() { assert.equal(rejected, undefined); return requests; },
    diagnostics() { return { requestsObserved: Math.min(observed, 8), requestsAccepted: requests,
      refusedAt: rejected, schemas }; },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

export async function seedThreads(rpc) {
  const threads = {};
  for (const [name, key] of Object.entries(keys)) {
    const result = await rpc('sessions.create', { key, agentId: 'main', label: labels[name] });
    assert.equal(result.key, key);
    assert.ok(typeof result.sessionId === 'string' && result.sessionId.length > 0);
    threads[name] = { key, sessionId: result.sessionId };
  }
  assert.equal(new Set(Object.values(threads).map(({ sessionId }) => sessionId)).size, 4);
  for (const [name, message] of Object.entries(seeds)) {
    await rpc('chat.inject', { sessionKey: threads[name].key, agentId: 'main', message });
    assert.ok(await assertHistory(rpc, threads[name], message));
  }
  return threads;
}

const readRow = async (rpc, target) => {
  const list = await rpc('sessions.list', { agentId: 'main', archived: 'all', limit: 50 });
  const rows = list.sessions.filter(({ key }) => key === target.key);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sessionId, target.sessionId);
  return rows[0];
};
const assertHistory = async (rpc, target, marker) => {
  const history = await rpc('chat.history', { sessionKey: target.key, limit: 24 });
  assert.equal(history.sessionId, target.sessionId);
  return history.messages.some((row) => row.role === 'assistant' && text(row.content).includes(marker));
};
const patch = (rpc, target, fields) => rpc('sessions.patch', {
  key: target.key, expectedSessionId: target.sessionId, ...fields,
});
const send = async (rpc, target, message) => {
  const idempotencyKey = randomUUID();
  const receipt = await rpc('chat.send', {
    sessionKey: target.key, message, idempotencyKey, deliver: false,
  });
  assert.ok(typeof receipt.runId === 'string' && receipt.runId.length > 0);
  return receipt.runId;
};

export async function verifyThreadEvents({ page, origin, rpc, waitFor, mark, moveStage, peer, threads, calls, wakeObserver }) {
  const { trace, timer, wake, visible } = threads;
  moveStage('admit-directive-only-native-trace');
  for (const [action, message, level, reply] of [
    ['on', '/trace on', 'on', 'Trace enabled. Warning: trace output may contain sensitive information.'],
    ['query', '/trace', 'on', 'Current trace level: on'],
    ['off', '/trace off', 'off', 'Trace disabled.'],
  ]) {
    await send(rpc, trace, message);
    let levelMatched = false;
    let receiptMatched = false;
    try {
      await waitFor(async () => {
        levelMatched = (await readRow(rpc, trace)).traceLevel === level;
        receiptMatched = await assertHistory(rpc, trace, reply);
        return levelMatched && receiptMatched;
      }, 25_000);
    } finally {
      mark('native-trace-directive-step', { action, levelMatched, receiptMatched });
    }
    assert.equal(peer.count(), 0);
    assert.equal((await readRow(rpc, visible)).traceLevel, undefined);
  }
  mark('native-trace-directive-admitted', { onQueryOff: true, separateSessionUnchanged: true, modelRequests: 0 });

  moveStage('load-distinct-chat-and-observe-wall-clock-snooze');
  const sidebar = page.locator('.sidebar-session-content');
  const row = (target) => sidebar.locator(`[data-session-key="${target.key}"]`);
  moveStage('show-seeded-active-sidebar-rows');
  await row(visible).waitFor();
  await row(timer).waitFor();
  const visibleLink = row(visible).locator('.sidebar-recent-session__link');
  const ownedRoute = new URL(await visibleLink.getAttribute('href'), origin);
  assert.equal(ownedRoute.origin, origin);
  assert.ok(ownedRoute.pathname.startsWith('/chat/'));
  moveStage('read-selected-native-chat-transcript');
  await visibleLink.click();
  await page.locator('.chat-thread-inner:visible').getByText(seeds.visible, { exact: true }).waitFor();
  const route = new URL(page.url()).pathname;
  assert.equal(route, ownedRoute.pathname);
  moveStage('observe-wall-clock-snooze');
  const until = Date.now() + 18_000;
  await patch(rpc, timer, { snoozedUntil: until });
  assert.equal((await readRow(rpc, timer)).snoozedUntil, until);
  await row(timer).waitFor({ state: 'detached', timeout: 10_000 });
  assert.ok(Date.now() < until);
  await row(timer).waitFor({ state: 'visible', timeout: 30_000 });
  assert.ok(Date.now() >= until);
  // The stock UI expires the time predicate. The Gateway may still hold the historical timestamp.
  assert.equal((await readRow(rpc, timer)).snoozedUntil, until);
  mark('native-timed-snooze-expired-in-browser', { elapsedWithoutNavigation: true,
    durableSnoozeTimestampRetained: true });

  moveStage('apply-background-snooze-and-read-baseline');
  await patch(rpc, wake, { unread: false, snoozedUntil: Date.now() + 180_000 });
  const baseline = await readRow(rpc, wake);
  assert.equal(baseline.unread, false);
  assert.ok(Number.isFinite(baseline.lastReadAt));
  moveStage('hide-snoozed-background-thread');
  await row(wake).waitFor({ state: 'detached', timeout: 10_000 });
  assert.ok(Date.now() < baseline.snoozedUntil);
  moveStage('admit-background-chat-send');
  peer.arm();
  const wakeRun = await send(rpc, wake, prompt);
  moveStage('wait-for-durable-background-model-reply');
  let replyMatched = false;
  try {
    await waitFor(async () => {
      const outcome = wakeObserver.read(wakeRun);
      if (outcome.state === 'error' || outcome.state === 'aborted') throw new Error('Owned background run failed');
      peer.count();
      replyMatched = await assertHistory(rpc, wake, answer);
      return replyMatched;
    }, 45_000);
  } finally {
    mark('native-background-model-settlement', { replyMatched, ...peer.diagnostics(), terminal: wakeObserver.read(wakeRun) });
  }
  moveStage('wait-for-durable-background-unread');
  let lastObservation;
  let woke;
  try {
    woke = await waitFor(async () => {
      const current = await readRow(rpc, wake);
      lastObservation = {
        stillSnoozed: current.snoozedUntil !== undefined,
        unread: current.unread === true,
        readWatermarkUnchanged: current.lastReadAt === baseline.lastReadAt,
        explicitUnreadMarker: current.markedUnreadAt !== undefined,
        activityPastWatermark: Number.isFinite(current.lastActivityAt) && current.lastActivityAt > baseline.lastReadAt,
      };
      return !lastObservation.stillSnoozed && lastObservation.unread ? current : null;
    }, 25_000);
  } finally {
    mark('native-background-read-projection', { entered: Boolean(lastObservation), ...lastObservation });
  }
  assert.equal(woke.lastReadAt, baseline.lastReadAt);
  assert.equal(woke.markedUnreadAt, undefined);
  assert.equal(peer.count(), 1);
  moveStage('render-woken-unread-sidebar-thread');
  await row(wake).waitFor({ state: 'visible' });
  const unread = row(wake).locator('.session-unread-dot, .session-glyph__badge--unread');
  await unread.first().waitFor({ state: 'visible' });
  assert.equal(new URL(page.url()).pathname, route);
  assert.equal(calls.filter(({ method }) => method === 'chat.send').length, 0);
  mark('native-background-snooze-woke-unread', { realChatSend: true, realLocalModelRequests: 1,
    durableReply: true, derivedUnread: true, visibleSessionUnchanged: true, browserDidNotSend: true });

  moveStage('persist-mark-unread-and-read');
  await patch(rpc, wake, { unread: false });
  await unread.first().waitFor({ state: 'detached' });
  assert.equal((await readRow(rpc, wake)).unread, false);
  await patch(rpc, wake, { unread: true });
  const manual = await readRow(rpc, wake);
  assert.equal(manual.unread, true);
  assert.ok(Number.isFinite(manual.markedUnreadAt));
  await unread.first().waitFor({ state: 'visible' });
  await patch(rpc, wake, { unread: false, expectedMarkedUnreadAt: manual.markedUnreadAt });
  await unread.first().waitFor({ state: 'detached' });
  const read = await readRow(rpc, wake);
  assert.equal(read.unread, false);
  assert.equal(read.markedUnreadAt, undefined);
  assert.ok(read.lastReadAt >= manual.markedUnreadAt);
  assert.equal((await readRow(rpc, visible)).unread, false);
  assert.equal(peer.count(), 1);
  return { until, lastReadAt: read.lastReadAt };
}

export async function verifyAfterRestart(rpc, threads, before) {
  assert.equal((await readRow(rpc, threads.trace)).traceLevel, 'off');
  assert.ok(await assertHistory(rpc, threads.trace, 'Trace disabled.'));
  assert.equal((await readRow(rpc, threads.timer)).snoozedUntil, before.until);
  const wake = await readRow(rpc, threads.wake);
  assert.equal(wake.snoozedUntil, undefined);
  assert.equal(wake.snoozedAt, undefined);
  assert.equal(wake.unread, false);
  assert.equal(wake.markedUnreadAt, undefined);
  assert.equal(wake.lastReadAt, before.lastReadAt);
  assert.ok(await assertHistory(rpc, threads.wake, answer));
  assert.equal((await readRow(rpc, threads.visible)).unread, false);
}
