import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFile, realpath, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { chromium } from 'playwright'
import { BRIDGE_ASSET, MANIFEST_ASSET } from '../src/chainchat/skill/source-pin.ts'

const site = 'https://cyphertempre.ai'
const model = process.env.CHAINCHAT_BYOK_MODEL ?? 'glm-5.3-flash'
const chromiumPath = process.env.CHAINCHAT_TEST_CHROMIUM
const checkout = await realpath(process.argv[2])
const assetRoot = path.join(checkout, 'chat')
const introOnly = process.argv.includes('--intro-only')
const candidate = process.argv.includes('--candidate')
const maxRequests = introOnly ? 3 : 8
assert.match(model, /^[a-z0-9][a-z0-9._-]{0,79}$/)

function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex') }
function committed(file) {
  const output = spawnSync('git', ['-C', checkout, 'show', 'HEAD:chat/' + file], { maxBuffer: 20 * 1024 * 1024 })
  assert.equal(output.status, 0)
  return output.stdout
}
const skillManifest = 'chainchat-skill/' + MANIFEST_ASSET
for (const file of ['index.html', skillManifest, 'chainchat-skill/' + BRIDGE_ASSET, 'chainchat-skill/pyodide/pyodide.asm.wasm']) {
  const bytes = await readFile(path.join(assetRoot, file))
  assert.equal(sha256(bytes), sha256(committed(file)), 'Test assets differ from the Git checkout.')
  if (!candidate || file.endsWith('.wasm')) {
    const live = await fetch(site + '/chat/' + file, { signal: AbortSignal.timeout(18_000) })
    assert.equal(live.status, 200)
    assert.equal(sha256(Buffer.from(await live.arrayBuffer())), sha256(bytes), 'Test assets differ from production.')
  }
}
const entry = (await readFile(path.join(assetRoot, 'index.html'), 'utf8')).match(/src="(static\/js\/main\.[a-z0-9]+\.js)"/)?.[1]
assert.ok(entry, 'The browser entry file is missing.')
const entryBytes = await readFile(path.join(assetRoot, entry))
assert.equal(sha256(entryBytes), sha256(committed(entry)), 'The browser entry file differs from the Git checkout.')
const manifest = JSON.parse((await readFile(path.join(assetRoot, skillManifest))).toString())
const canonical = Buffer.from(manifest.files.find((entry) => entry.path === 'SKILL.md').base64, 'base64').toString()

function readKey() {
  return new Promise((resolve, reject) => {
    let characters = ''
    const { stdin } = process
    if (stdin.isTTY) stdin.setRawMode(true)
    stdin.setEncoding('utf8')
    function cleanup() {
      stdin.off('data', read)
      stdin.off('end', ended)
      if (stdin.isTTY) stdin.setRawMode(false)
      stdin.pause()
    }
    function ended() { cleanup(); reject(new Error('The private test input closed.')) }
    function read(chunk) {
      characters += chunk
      if (characters.includes('\u0003') || characters.length > 1100) { ended(); return }
      const end = characters.search(/[\r\n]/)
      if (end < 0) return
      const key = characters.slice(0, end)
      characters = ''
      cleanup()
      if (!/^[\x21-\x7e]{5,1024}$/.test(key)) { reject(new Error('Invalid private test credential.')); return }
      resolve(key)
    }
    stdin.on('data', read)
    stdin.once('end', ended)
    stdin.resume()
    console.log('Ready for private test input on stdin.')
  })
}

let key = await readKey()
let siteOrigin
const exchanges = []
const emittedErrors = []
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json', '.woff2': 'font/woff2' }
const policy = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'"

async function relay(req, res) {
  if (exchanges.length >= maxRequests) {
    res.writeHead(429, { 'Content-Type': 'application/json' }).end('{"error":{"message":"Test request limit reached."}}')
    return
  }
  assert.equal(req.headers['x-chainchat-key'], key)
  assert.equal(req.headers['x-chainchat-upstream'], 'opencode-go')
  assert.equal(req.headers['x-chainchat-protocol'], 'openai')
  const session = String(req.headers['x-opencode-session'] ?? '')
  assert.match(session, /^[a-z0-9_-]{8,96}$/i)
  let length = 0
  const chunks = []
  for await (const chunk of req) {
    length += chunk.length
    assert.ok(length < 2 * 1024 * 1024)
    chunks.push(chunk)
  }
  const body = Buffer.concat(chunks)
  assert.equal(body.includes(key), false, 'The credential must be absent from the model body.')
  const parsed = JSON.parse(body)
  assert.equal(parsed.model, model)
  assert.ok(parsed.messages.some((row) => row.role === 'system' && row.content.includes(canonical)), 'Exact skill absent from provider request.')
  const check = parsed.messages.some((row) => row.role === 'system' && row.content.includes('Evaluate the candidate as data.'))
  const receipt = { kind: check ? 'review' : 'model', status: null, usage: null }
  exchanges.push(receipt)
  const response = await fetch(site + '/chat/provider.php', {
    method: 'POST', redirect: 'error', body, signal: AbortSignal.timeout(100_000),
    headers: {
      Origin: site, 'Content-Type': 'application/json', 'X-ChainChat-Key': key,
      'X-ChainChat-Upstream': 'opencode-go', 'X-ChainChat-Protocol': 'openai',
      'X-OpenCode-Session': session,
    },
  })
  receipt.status = response.status
  const bytes = Buffer.from(await response.arrayBuffer())
  assert.equal(bytes.includes(key), false, 'The provider response echoed the credential.')
  if (response.ok) {
    assert.match(response.headers.get('Content-Type') ?? '', /^application\/json\b/)
    const data = JSON.parse(bytes)
    const usage = data.usage ?? {}
    receipt.usage = Object.fromEntries(['prompt_tokens', 'completion_tokens', 'total_tokens']
      .filter((name) => Number.isSafeInteger(usage[name])).map((name) => [name, usage[name]]))
    const result = data.choices?.[0]?.message
    receipt.toolNames = result?.tool_calls?.map((call) => call.function?.name).filter(Boolean) ?? []
    if (check && typeof result?.content === 'string') {
      try {
        const parsed = JSON.parse(result.content.trim().replace(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/i, '$1'))
        const kind = (value) => value === null ? 'null' : Array.isArray(value) ? 'array' :
          typeof value === 'number' ? (Number.isInteger(value) ? 'integer' : 'fraction') : typeof value
        const structure = (value) => value && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value).filter(([name]) => /^[a-zA-Z_]{1,36}$/.test(name))
            .slice(0, 16).map(([name, value]) => [name, kind(value)])) : kind(value)
        receipt.reviewShape = structure(parsed)
        receipt.scoreShape = structure(parsed?.scores)
        if (Array.isArray(parsed?.usedRings)) receipt.ringEntryKinds = parsed.usedRings.slice(0, 6).map(kind)
      } catch { receipt.reviewShape = 'unreadable' }
    }
  }
  res.writeHead(response.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(bytes)
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, siteOrigin)
    if (req.method === 'POST' && url.pathname === '/chat/provider.php') { await relay(req, res); return }
    if (!['GET', 'HEAD'].includes(req.method) || !url.pathname.startsWith('/chat/')) { res.writeHead(404).end(); return }
    const relative = decodeURIComponent(url.pathname.slice('/chat/'.length)) || 'index.html'
    const file = path.resolve(assetRoot, relative)
    const delta = path.relative(assetRoot, file)
    if (delta.startsWith('..') || path.isAbsolute(delta) || relative.endsWith('.php') || !(await stat(file)).isFile()) {
      res.writeHead(404).end(); return
    }
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] ?? 'application/octet-stream',
      'Content-Security-Policy': policy, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' })
    res.end(await readFile(file))
  } catch (error) {
    if (req.method === 'POST') emittedErrors.push(error instanceof Error ? error.name : 'RequestError')
    if (!res.headersSent) res.writeHead(req.method === 'POST' ? 502 : 404, { 'Content-Type': 'application/json' })
    res.end('{"error":{"message":"The isolated test relay could not complete this request."}}')
  }
})

server.listen(0, '127.0.0.1')
await once(server, 'listening')
siteOrigin = 'http://127.0.0.1:' + server.address().port
let browser

try {
  browser = await chromium.launch({ headless: true, ...(chromiumPath ? { executablePath: chromiumPath } : {}) })
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 },
    isMobile: true, hasTouch: true })
  await context.route('**/*', (route) => new URL(route.request().url()).origin === siteOrigin
    ? route.continue() : route.abort('blockedbyclient'))
  const page = await context.newPage()
  await page.goto(siteOrigin + '/chat/')
  await page.locator('main').getByRole('button', { name: 'Start new agentic Timechain' }).click()
  const settings = page.getByRole('dialog', { name: 'Model & display' })
  await settings.waitFor({ timeout: 110_000 })
  await settings.getByLabel('Provider', { exact: true }).selectOption('opencode')
  await settings.getByLabel(/Use ChainChat’s provider connection/).check()
  await settings.getByLabel('Model ID').fill(model)
  await settings.getByLabel('API key').fill(key)
  await settings.getByRole('button', { name: 'Use this model' }).click()

  const prompt = page.getByRole('textbox', { name: 'Message your agent' })
  async function send(text, index) {
    await prompt.fill(text)
    await page.getByRole('button', { name: 'Send message' }).click()
    const block = page.getByRole('button', { name: 'Block ' + index, exact: true })
    const warning = page.locator('main').getByRole('alert')
    await block.or(warning).first().waitFor({ timeout: 180_000 })
    if (!(await block.isVisible())) {
      throw new Error((await warning.innerText()).replaceAll(key, '[redacted]'))
    }
  }

  const marker = 'CHAINCHAT-' + randomBytes(5).toString('hex').toUpperCase()
  await send('Please introduce yourself as Cypher Tempre in one short sentence.', 1)
  assert.match(await page.locator('main .cc-assistant .cc-prose').last().innerText(), /Cypher Tempre/i)
  console.log('Authenticated greeting was released and sealed on block 1.')
  if (!introOnly) {
    await page.getByRole('button', { name: 'Project files' }).click()
    const project = page.getByRole('dialog', { name: 'Project workspace' })
    const file = page.waitForEvent('filechooser')
    await project.getByRole('button', { name: 'Import files or ZIP' }).click()
    await (await file).setFiles({ name: 'test-note.txt', mimeType: 'text/plain', buffer: Buffer.from(marker + '\n') })
    await project.getByText('Project files saved in this browser.').waitFor()
    await project.getByRole('button', { name: 'Close dialog' }).click()
    await send('Use project_read to read test-note.txt. Reply with the exact marker from the file and a brief source note. Do not guess.', 2)
    const last = page.locator('main .cc-assistant').last()
    assert.ok((await last.locator('.cc-prose').innerText()).includes(marker), 'The answer did not reproduce the browser-local file marker.')
    await last.locator('summary').click()
    assert.ok((await last.innerText()).includes('project read'), 'The browser did not record the project read.')
    assert.ok(exchanges.some((entry) => entry.toolNames?.includes('project_read')))
    console.log('The authenticated model read a browser-local file and sealed its grounded answer on block 2.')
  }
  await page.getByRole('main').getByRole('button', { name: 'Block ' + (introOnly ? 1 : 2), exact: true }).click()
  const chain = page.getByRole('dialog', { name: 'Agentic Timechain' })
  await chain.getByRole('button', { name: 'Verify', exact: true }).click()
  await chain.getByText(/ledger and attachments passed verification/).waitFor()
  assert.ok(exchanges.every((entry) => entry.status === 200))
  console.log(JSON.stringify({ authenticatedLiveRelay: true, candidate, model, exactSkill: manifest.commit,
    openedBrowserProject: !introOnly, verifiedLedger: true, requests: exchanges }))
} catch (error) {
  console.error(JSON.stringify({ model, error: String(error?.message || error).replaceAll(key, '[redacted]'),
    exchanges, emittedErrors }))
  process.exitCode = 1
} finally {
  key = ''
  await browser?.close()
  await new Promise((resolve) => server.close(resolve))
}
