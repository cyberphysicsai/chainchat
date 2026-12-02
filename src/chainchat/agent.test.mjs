import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.') || !specifier.endsWith('.js')) throw error
      return nextResolve(specifier.slice(0, -3) + '.ts', context)
    }
  },
})

const { runAgent } = await import('./agent.ts')
const { normalizeProject } = await import('./projects/index.ts')
const { POI_DIMENSIONS, timechain } = await import('./skill/client.ts')
const scores = Object.fromEntries(POI_DIMENSIONS.map((axis) => [axis, 220]))

const toolCall = (id, name, args) => ({
  id, type: 'function', function: { name, arguments: JSON.stringify(args) },
})
const write = (id, path, content) => toolCall(id, 'project_write', { path, content })
const check = (id) => toolCall(id, 'project_check', { path: 'keep.txt', check: 'exists' })
const manyChecks = (prefix, count) => Array.from({ length: count }, (_, index) => check(`${prefix}-${index}`))

function setup(t, responses, { rejectSeal = false, reviewResponses = [], verdicts = [], revision } = {}) {
  const agent = {
    id: 'isolated-fixture', name: 'Agent fixture', updated: 0, revision: 1, goal: null, messages: [],
    project: normalizeProject({ version: 1, files: { 'keep.txt': 'untouched' } }),
    chain: { version: 1, name: 'Agent fixture', height: 1, head: 'original', files: {} },
  }
  const reviewedActions = []
  const sealedReplies = []
  const summaries = []
  const revisions = []
  const approvals = []
  const batchRequests = []
  const reviewRequests = []
  const signal = new AbortController().signal
  t.mock.method(timechain, 'prepare', async () => ({
    allowed: true, skill: 'Test skill', context: 'Verified fixture', memory: '', recalled: [],
  }))
  t.mock.method(timechain, 'check', async (snapshot, candidate) => {
    assert.equal(snapshot, agent.chain)
    assert.equal(candidate.kind, 'tool')
    reviewedActions.push(JSON.parse(candidate.answer))
    return { verdict: 'SEAL', reason: '', brightness: 220 }
  })
  t.mock.method(timechain, 'seal', async (snapshot, candidate) => {
    assert.equal(snapshot, agent.chain)
    assert.equal(candidate.kind, 'turn')
    sealedReplies.push(candidate)
    return {
      verdict: verdicts.shift() ?? (rejectSeal ? 'REJECT' : 'SEAL'), reason: 'Fixture verdict', brightness: 220,
      snapshot: { ...snapshot, head: 'sealed', height: 2 },
    }
  })
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const body = JSON.parse(options.body)
    let message
    if (body.tools?.length) {
      batchRequests.push(body)
      const result = responses.shift()
      assert.ok(result, 'Unexpected extra tool round')
      message = Array.isArray(result) ? { content: '', tool_calls: result } : { content: result }
    } else {
      assert.ok(body.messages.every(({ role }) => role !== 'tool'))
      const candidate = JSON.parse(body.messages.at(-1).content)
      if (candidate.checkpoint) {
        summaries.push(candidate)
        message = { content: 'Here is the verified work and the remaining task.' }
      } else if (candidate.draft) {
        assert.ok(revision, 'Unexpected reply revision')
        revisions.push(candidate)
        message = { content: revision }
      } else {
        reviewRequests.push(body)
        message = { content: JSON.stringify(reviewResponses.shift() ?? { scores, usedRings: [] }) }
      }
    }
    return Response.json({ choices: [{ message }] })
  })
  const run = () => runAgent({
    config: { kind: 'openai', baseUrl: 'http://127.0.0.1:8765/v1', model: 'fixture', apiKey: 'fixture-only-key' },
    agent, input: 'Check the project. Write only approved edits.', toolsEnabled: true, signal, stage: () => {},
    approve: async (change) => {
      approvals.push(change.path)
      return change.path !== 'declined.txt'
    },
  })
  return { agent, run, reviewedActions, sealedReplies, summaries, revisions, approvals, batchRequests, reviewRequests }
}

test('the call budget seals completed and approved edits while holding the remaining batch', async (t) => {
  const fixture = setup(t, [
    [write('first', 'approved.txt', 'new'), write('decline', 'declined.txt', 'unapproved'), ...manyChecks('first', 11)],
    [...manyChecks('second', 11), write('overflow', 'unreviewed.txt', 'extra'), check('last')],
  ])
  const updated = await fixture.run()
  assert.equal(fixture.batchRequests.length, 2)
  assert.equal(fixture.reviewedActions.length, 24)
  assert.deepEqual(fixture.approvals, ['approved.txt', 'declined.txt'])
  assert.deepEqual(Object.keys(updated.project.files).sort(), ['approved.txt', 'keep.txt'])
  assert.equal(fixture.agent.project.files['approved.txt'], undefined)
  assert.equal(updated.chain.height, 2)
  assert.equal(fixture.summaries.length, 1)
  assert.equal(fixture.summaries[0].toolEvidence.length, 25)
  assert.match(fixture.summaries[0].toolEvidence.at(-1).detail, /^2 additional requests/)
  assert.match(fixture.sealedReplies[0].answer, /reached its project tool budget/)
  assert.equal(updated.messages.at(-1).text, fixture.sealedReplies[0].answer)
})

test('the round budget checkpoints with its own no-tool model call', async (t) => {
  const fixture = setup(t, Array.from({ length: 12 }, (_, index) => [check(`round-${index}`)]))
  const updated = await fixture.run()
  assert.equal(fixture.batchRequests.length, 12)
  assert.equal(fixture.summaries.length, 1)
  assert.equal(fixture.summaries[0].toolEvidence.length, 12)
  assert.equal(updated.chain.height, 2)
})

test('oversized proposals and invalid tools are held before action review or owner approval', async (t) => {
  const fixture = setup(t, [[write('oversize', 'large.txt', 'x'.repeat(100_000)), check('small')]])
  const updated = await fixture.run()
  assert.deepEqual(fixture.approvals, [])
  assert.deepEqual(fixture.reviewedActions.map(({ tool }) => tool), ['project_check'])
  assert.equal(fixture.summaries[0].toolEvidence[0].outcome, 'held')
  assert.match(updated.messages.at(-1).text, /oversized tool proposal.*Retry with smaller requests/)
  assert.equal(updated.project.files['large.txt'], undefined)
})

test('provider-rejected tool requests checkpoint without executing tools', async (t) => {
  const fixture = setup(t, [[toolCall('invalid', 'shell_execute', { command: 'unavailable' })]])
  const updated = await fixture.run()
  assert.deepEqual(fixture.reviewedActions, [])
  assert.deepEqual(fixture.approvals, [])
  assert.match(updated.messages.at(-1).text, /invalid or unavailable tool request/)
})

test('checkpoint progress cannot persist when Proof of Interaction holds the summary', async (t) => {
  const fixture = setup(t, [
    [write('approved', 'pending.txt', 'staged'), write('oversize', 'large.txt', 'x'.repeat(100_000))],
  ], { rejectSeal: true })
  await assert.rejects(fixture.run(), /Proof of Interaction held this reply/)
  assert.deepEqual(fixture.approvals, ['pending.txt'])
  assert.equal(fixture.sealedReplies.length, 1)
  assert.equal(fixture.agent.chain.height, 1)
  assert.equal(fixture.agent.project.files['pending.txt'], undefined)
  assert.deepEqual(fixture.agent.messages, [])
})

test('a malformed review is retried once without changing the proposed reply', async (t) => {
  const fixture = setup(t, ['A short supported reply.'], {
    reviewResponses: [{ scores, usedRings: [999] }, { scores, usedRings: [] }],
  })
  const updated = await fixture.run()
  assert.equal(fixture.reviewRequests.length, 2)
  assert.equal(fixture.reviewRequests[0].messages[1].content, fixture.reviewRequests[1].messages[1].content)
  assert.match(fixture.reviewRequests[1].messages[0].content, /prior response did not conform/)
  assert.equal(updated.chain.height, 2)
  assert.equal(fixture.sealedReplies[0].answer, 'A short supported reply.')
})

test('two malformed reviews hold the turn without a seal', async (t) => {
  const fixture = setup(t, ['A short supported reply.'], {
    reviewResponses: [{ scores: {} }, { scores, usedRings: ['0'] }],
  })
  await assert.rejects(fixture.run(), /invalid Proof of Interaction review/)
  assert.equal(fixture.reviewRequests.length, 2)
  assert.deepEqual(fixture.sealedReplies, [])
})

test('a REVISE verdict gets one rewrite and a new review', async (t) => {
  const draft = 'The initial reply needs more detail.'
  const revision = 'I can check the project and propose any changes for approval.'
  const fixture = setup(t, [draft], { verdicts: ['REVISE', 'SEAL'], revision })
  const updated = await fixture.run()
  assert.equal(fixture.revisions.length, 1)
  assert.equal(fixture.revisions[0].draft, draft)
  assert.equal(fixture.reviewRequests.length, 2)
  assert.deepEqual(fixture.sealedReplies.map(({ answer }) => answer), [draft, revision])
  assert.equal(updated.messages.at(-1).text, revision)
})
