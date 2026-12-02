import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { SKILL_COMMIT, SKILL_DIGEST, SKILL_FILE_COUNT, SKILL_TREE, SKILL_VERSION } from './source-pin.ts'

test('bundled browser Python verifies and seals the canonical Timechain', async () => {
  const assets = new URL('./assets/', import.meta.url)
  const digest = (data) => createHash('sha256').update(data).digest('hex')
  const raw = await readFile(new URL('skill-source.json', assets))
  assert.equal(digest(raw), SKILL_DIGEST)
  const manifest = JSON.parse(raw)
  assert.equal(manifest.commit, SKILL_COMMIT)
  assert.equal(manifest.tree, SKILL_TREE)
  assert.equal(manifest.version, SKILL_VERSION)
  assert.equal(manifest.files.length, SKILL_FILE_COUNT)
  const distribution = new URL('pyodide/', assets)
  const pins = JSON.parse(await readFile(new URL('integrity.json', distribution), 'utf8'))
  for (const [file, expected] of Object.entries(pins.files)) {
    assert.equal(digest(await readFile(new URL(file, distribution))), expected)
  }
  const { loadPyodide } = await import(new URL('pyodide.mjs', distribution))
  const runtime = await loadPyodide({ indexURL: fileURLToPath(distribution), stdout() {}, stderr() {} })
  for (const row of manifest.files) {
    const decoded = Buffer.from(row.base64, 'base64')
    assert.equal(digest(decoded), row.sha256)
    assert.doesNotMatch(decoded.toString(), /qualia/i, row.path)
    const path = '/chainchat-skill/' + row.path
    runtime.FS.mkdirTree(path.slice(0, path.lastIndexOf('/')))
    runtime.FS.writeFile(path, decoded)
  }
  runtime.runPython(await readFile(new URL('bridge.py', assets), 'utf8'))
  const handle = runtime.globals.get('chainchat_handle')
  try {
    const invoke = (args) => JSON.parse(handle(JSON.stringify(args)))
    const call = (args) => {
      const { result, error } = invoke(args)
      assert.ok(!error, error)
      return result
    }
    const snapshot = call({ action: 'init', name: 'Fixture agent' })
    assert.equal(snapshot.height, 0)
    assert.equal(call({ action: 'verify', snapshot }).head, snapshot.head)
    const other = call({ action: 'init', name: 'Independent agent' })
    assert.notEqual(other.head, snapshot.head)

    const input = 'Please help me plan my Amber Koala project.'
    const prepared = call({ action: 'prepare', snapshot, input })
    assert.equal(prepared.allowed, true)
    const original = manifest.files.find((file) => file.path === 'SKILL.md')
    assert.equal(prepared.skill, Buffer.from(original.base64, 'base64').toString())
    assert.equal(JSON.parse(prepared.memory).genesis.covenant.length, 9)
    assert.match(prepared.context, /separate user-role data envelope/)
    const candidate = {
      input,
      answer: 'I can help plan the Amber Koala project. We can start by reviewing a small example.',
      review: {
        scores: { coherence: 220, relevance: 220, novelty: 215, consistency: 220, depth: 190, covenant: 240 },
        usedRings: [],
      },
    }
    assert.equal(call({ action: 'check', snapshot, candidate }).verdict, 'SEAL')
    assert.equal(call({ action: 'verify', snapshot }).height, 0)
    const sealed = call({ action: 'seal', snapshot, candidate })
    assert.equal(sealed.verdict, 'SEAL')
    assert.equal(sealed.snapshot.height, 1)
    assert.notEqual(sealed.snapshot.head, snapshot.head)
    assert.equal(call({ action: 'verify', snapshot: sealed.snapshot }).height, 1)
    const retrieved = call({ action: 'prepare', snapshot: sealed.snapshot, input })
    assert.ok(retrieved.recalled.includes(1))
    assert.match(retrieved.memory, /Amber Koala/)
    assert.doesNotMatch(retrieved.context, /Amber Koala/)

    const taskId = 'b2b152d9-3d3d-477f-bfe2-8983d81f8dc0'
    const objective = 'Review the imported workspace files.'
    const linked = call({ action: 'task', snapshot, name: 'Review workspace', id: taskId, objective })
    assert.equal(linked.parent.height, 1)
    assert.equal(linked.task.height, 0)
    assert.notEqual(linked.task.head, snapshot.head)
    assert.equal(call({ action: 'verify', snapshot: linked.parent }).head, linked.parent.head)
    assert.equal(call({ action: 'verify', snapshot: linked.task }).head, linked.task.head)
    const ledger = (state) => Buffer.from(state.files['chain/rings.jsonl'], 'base64').toString()
      .trim().split('\n').map((line) => JSON.parse(line))
    const parentLink = ledger(linked.parent).at(-1)
    assert.equal(parentLink.ring_type, 'task_link')
    assert.equal(parentLink.payload.status, 'attached')
    assert.equal(parentLink.payload.task_head_hash, linked.task.head)

    const audit = (state, command) => call({ action: 'audit', snapshot: state, command })
    const auditError = (state, command) => invoke({ action: 'audit', snapshot: state, command }).error
    assert.equal(audit(linked.task, { op: 'status' }).progress, null)
    assert.match(auditError(linked.task, { op: 'start', objective, files: { '../escape.txt': 'text' }, omitted: 0 }),
      /source path/)
    const firstQuote = 'function verifyQuota(quota) { return quota >= 0 }'
    const secondQuote = 'function loadIdentity() { return "fixture" }'
    const started = audit(linked.task, {
      op: 'start', objective, omitted: 1,
      files: { 'a.js': firstQuote + '\napi_token = synthetic-fixture-key\n', 'nested/b.js': secondQuote, 'blank.txt': ' \n' },
    })
    assert.deepEqual(started.progress, { total: 2, reviewed: 0, deep: 0, complete: false, omitted: 2 })
    assert.equal(ledger(started.snapshot).filter((ring) => ring.ring_type === 'continuum').length, 2)
    assert.match(auditError(started.snapshot, { op: 'start', objective, files: {}, omitted: 0 }), /already has an audit/)

    const { block: first } = audit(started.snapshot, { op: 'read', exclude: [] })
    const { block: second } = audit(started.snapshot, { op: 'read', exclude: [first.index] })
    assert.equal(first.path, 'a.js')
    assert.equal(second.path, 'nested/b.js')
    assert.equal(first.lineStart, 1)
    assert.equal(first.lineEnd, 2)
    assert.match(first.content, /\[REDACTED_SECRET\]/)
    assert.doesNotMatch(first.content, /synthetic-fixture-key/)
    const firstFinding = 'At line 1, verifyQuota compares the input against zero. This boundary permits zero and positive quotas while it rejects negative values before the caller can store them.'
    const secondFinding = 'At line 1, loadIdentity returns the fixture string as a constant, so the caller receives the same identity across repeated lookups regardless of workspace contents.'
    const firstCommand = { op: 'record', index: first.index, quote: firstQuote, finding: firstFinding }
    assert.match(auditError(started.snapshot, { ...firstCommand, quote: 'invented exact quote' }), /exact text/)
    assert.match(auditError(started.snapshot, { ...firstCommand, finding: 'Looks fine.' }), /substantive finding/)
    const half = audit(started.snapshot, firstCommand)
    assert.deepEqual(half.progress, { total: 2, reviewed: 1, deep: 1, complete: false, omitted: 2 })
    assert.match(auditError(half.snapshot, firstCommand), /unfinished audit block/)
    assert.equal(audit(half.snapshot, { op: 'read', exclude: [] }).block.index, second.index)

    const reviewed = audit(half.snapshot, { op: 'record', index: second.index, quote: secondQuote, finding: secondFinding })
    assert.deepEqual(reviewed.progress, { total: 2, reviewed: 2, deep: 2, complete: true, omitted: 2 })
    assert.deepEqual(audit(reviewed.snapshot, { op: 'status' }).progress, reviewed.progress)
    assert.equal(audit(reviewed.snapshot, { op: 'read', exclude: [] }).block, null)
    assert.match(ledger(reviewed.snapshot).at(-1).payload.data.finding, /Exact quote: function loadIdentity/)
    assert.equal(call({ action: 'verify', snapshot: reviewed.snapshot }).head, reviewed.snapshot.head)

    const rejected = structuredClone(candidate)
    rejected.review.scores.covenant = 0
    const held = call({ action: 'seal', snapshot, candidate: rejected })
    assert.equal(held.verdict, 'REJECT')
    assert.deepEqual(held.snapshot, snapshot)
    const invalidCitations = structuredClone(candidate)
    invalidCitations.review.usedRings = [99]
    assert.match(invoke({ action: 'check', snapshot, candidate: invalidCitations }).error, /verified recall/)
    const tampered = structuredClone(snapshot)
    tampered.files['registry/modalities.json'] = Buffer.from('[]').toString('base64')
    assert.match(invoke({ action: 'prepare', snapshot: tampered, input }).error, /integrity|registry/i)
    tampered.files['chain/../../chainchat-skill/PoI.py'] = Buffer.alloc(0).toString('base64')
    assert.match(invoke({ action: 'verify', snapshot: tampered }).error, /invalid file path/)
    assert.equal(call({ action: 'verify', snapshot }).height, 0)
  } finally {
    handle.destroy()
  }
})
