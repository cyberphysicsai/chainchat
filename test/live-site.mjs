import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { BRIDGE_ASSET, MANIFEST_ASSET } from '../src/chainchat/skill/source-pin.ts'

const origin = 'https://cyphertempre.ai/'
const [candidate, mode, ...other] = process.argv.slice(2)
assert.ok(candidate && other.length === 0 && (!mode || mode === '--http-only'),
  'Usage: node test/live-site.mjs <deployment Git checkout> [--http-only]')
const checkout = await realpath(candidate)
const commit = execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
assert.match(commit, /^[a-f0-9]{40}$/)
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const expected = (file) => execFileSync('git', ['-C', checkout, 'show', `${commit}:${file}`], {
  maxBuffer: 32 * 1024 * 1024,
})

function get(route, options = {}) {
  return fetch(new URL(route, origin), {
    ...options, redirect: 'manual', credentials: 'omit', signal: AbortSignal.timeout(30_000),
  })
}

function noStore(response) {
  assert.match(response.headers.get('cache-control') ?? '', /\bno-store\b/i)
}

async function asset(route, path, mime) {
  const response = await get(route)
  assert.equal(response.status, 200, route)
  if (mime) assert.match(response.headers.get('content-type') ?? '', mime, route)
  assert.equal(hash(Buffer.from(await response.arrayBuffer())), hash(expected(path)), route)
  return response.headers
}

async function probeRelay(status, options) {
  const response = await get('/chat/provider.php', options)
  assert.equal(response.status, status)
  noStore(response)
  assert.match(response.headers.get('content-type') ?? '', /^application\/json\b/)
  assert.equal(typeof (await response.json()).error.message, 'string')
}

const root = await get('/')
assert.equal(root.status, 302)
assert.equal(new URL(root.headers.get('location'), origin).href, new URL('/chat/', origin).href)
const [pageHeaders, relay, archived] = await Promise.all([
  asset('/chat/', 'chat/index.html', /^text\/html\b/),
  get('/api/retired-provider-check'),
  Promise.all([
    asset('/legacy.html', 'legacy.html', /^text\/html\b/),
    asset('/native.html', 'native.html', /^text\/html\b/),
    asset('/audit/', 'audit/index.html', /^text\/html\b/),
  ]),
  asset('/chat/chainchat-skill/' + MANIFEST_ASSET, 'chat/chainchat-skill/' + MANIFEST_ASSET, /^application\/json\b/),
  asset('/chat/chainchat-skill/' + BRIDGE_ASSET, 'chat/chainchat-skill/' + BRIDGE_ASSET),
  asset('/chat/chainchat-skill/pyodide/pyodide.asm.wasm', 'chat/chainchat-skill/pyodide/pyodide.asm.wasm', /^application\/wasm\b/),
])
noStore({ headers: pageHeaders })
for (const headers of archived) noStore({ headers })
const csp = pageHeaders.get('content-security-policy') ?? ''
assert.match(csp, /(?:^|;)\s*script-src\s+'self'\s+'wasm-unsafe-eval'\s*(?:;|$)/)
assert.match(csp, /(?:^|;)\s*worker-src\s+'self'\s*(?:;|$)/)
assert.match(csp, /(?:^|;)\s*frame-ancestors\s+'none'\s*(?:;|$)/)
assert.equal(pageHeaders.get('x-content-type-options'), 'nosniff')
assert.equal(relay.status, 410)

const headers = { 'content-type': 'application/json', 'x-chainchat-upstream': 'opencode-go', 'x-chainchat-protocol': 'openai' }
const body = JSON.stringify({ model: 'fixture', messages: [{ role: 'user', content: 'credential-free deployment verification' }] })
await Promise.all([
  probeRelay(405, {}),
  probeRelay(403, { method: 'POST', body, headers: { ...headers, origin: 'https://chainchat-fixture.invalid' } }),
  probeRelay(401, { method: 'POST', body, headers: { ...headers, origin: origin.slice(0, -1) } }),
  probeRelay(400, { method: 'POST', body, headers: { ...headers, origin: origin.slice(0, -1), 'x-chainchat-upstream': 'invalid-route' } }),
])
console.log(JSON.stringify({ commit, liveRootRedirect: true, csp: true, wasmMimeAndHash: true, skillManifestHash: true,
  legacyRoutesExact: true, oldRelayRetired: true, providerEndpointRejections: [405, 403, 401, 400], noStore: true }))

if (mode !== '--http-only') {
  process.env.CHAINCHAT_TEST_DEPLOYMENT = origin
  process.env.CHAINCHAT_TEST_ASSET_ROOT = join(checkout, 'chat')
  await import('./browser.mjs')
}
