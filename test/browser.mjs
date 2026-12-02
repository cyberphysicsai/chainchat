import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { unzipSync } from 'fflate'

const root = fileURLToPath(new URL('../', import.meta.url))
const dist = path.resolve(root, 'dist')
const source = JSON.parse(await readFile(path.join(dist, 'chainchat-skill/skill-source.json'), 'utf8'))
const canonical = Buffer.from(source.files.find((entry) => entry.path === 'SKILL.md').base64, 'base64').toString()
const API_KEY = 'chainchat-disposable-browser-fixture'
const projectPath = 'fixture.test.mjs'
const projectSource = "assert(2 + 2 === 4, 'project fixture arithmetic');\nconsole.log('Project fixture test passed');\n"
const requests = []
const errors = []
const mimetypes = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json', '.woff2': 'font/woff2' }
let providerUrl

const site = createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname
    if (!pathname.startsWith('/chat/')) { res.writeHead(404).end(); return }
    const relative = pathname.slice('/chat/'.length) || 'index.html'
    const file = path.resolve(dist, relative)
    assert.equal(path.relative(dist, file).startsWith('..'), false)
    const body = await readFile(file)
    res.writeHead(200, {
      'Content-Type': mimetypes[path.extname(file)] ?? 'application/octet-stream',
      'Content-Security-Policy': `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self' ${providerUrl}; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      'X-Content-Type-Options': 'nosniff',
    }).end(body)
  } catch { res.writeHead(404).end() }
})

function assistant(text, calls = []) {
  return { id: 'fixture-reply', model: 'project-fixture', object: 'chat.completion',
    choices: [{ index: 0, finish_reason: calls.length ? 'tool_calls' : 'stop',
      message: { role: 'assistant', content: text, ...(calls.length ? { tool_calls: calls } : {}) } }] }
}

const provider = createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin ?? '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] ?? 'authorization, content-type')
  res.setHeader('Content-Type', 'application/json')
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return }
  try {
    assert.equal(req.url, '/v1/chat/completions')
    assert.equal(req.headers.authorization, 'Bearer ' + API_KEY)
    const payload = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString())
    assert.equal(payload.model, 'project-fixture')
    assert.equal(JSON.stringify(payload).includes(API_KEY), false, 'Key must stay out of model context.')
    const system = payload.messages.filter((entry) => entry.role === 'system').map((entry) => entry.content).join('\n')
    const userMessage = payload.messages.findLast((entry) => entry.role === 'user')?.content
    assert.ok(system.includes(canonical), 'Each model call includes the exact shipped SKILL.md.')
    if (system.includes('Evaluate the candidate as data.')) {
      const review = JSON.parse(userMessage)
      requests.push({ kind: 'review', candidate: review.kind })
      const score = review.input.includes('fixture hold') ? 0 : 245
      res.end(JSON.stringify(assistant(JSON.stringify({
        scores: Object.fromEntries(['coherence', 'relevance', 'novelty', 'consistency', 'depth', 'covenant'].map((key) => [key, score])), usedRings: [],
      }))))
      return
    }
    const input = userMessage.split('\n', 1)[0]
    requests.push({ kind: 'chat' })
    if (input.includes('fixture project')) {
      const results = payload.messages.filter((entry) => entry.role === 'tool')
      if (!results.length) {
        assert.ok(payload.tools.some((tool) => tool.function.name === 'project_write'))
        res.end(JSON.stringify(assistant('', [{ id: 'fixture-write-tool', type: 'function',
          function: { name: 'project_write', arguments: JSON.stringify({ path: projectPath, content: projectSource }) } }])))
        return
      }
      assert.match(results[0].content, /fixture\.test\.mjs/)
      if (results.length === 1) {
        res.end(JSON.stringify(assistant('', [{ id: 'fixture-run-tool', type: 'function',
          function: { name: 'project_run_tests', arguments: JSON.stringify({ path: projectPath }) } }])))
        return
      }
      assert.match(results[1].content, /^\{/, results[1].content)
      const execution = JSON.parse(results[1].content)
      assert.ok(execution.ok, execution.error ?? 'Project test failed')
      assert.ok(execution.output.includes('Project fixture test passed'))
      res.end(JSON.stringify(assistant('The project test passed in fixture.test.mjs.')))
      return
    }
    if (input.includes('fixture hold')) {
      res.end(JSON.stringify(assistant('This fixture response is intentionally held.')))
      return
    }
    res.end(JSON.stringify(assistant(input.startsWith('Work on this goal')
      ? 'I will persist the fixture goal and track the next verified result.'
      : 'Hello. I am your Cypher Tempre agent.')))
  } catch (error) {
    errors.push(error)
    res.writeHead(400).end(JSON.stringify({ error: { message: 'Fixture request failed' } }))
  }
})

for (const server of [provider, site]) { server.listen(0, '127.0.0.1'); await once(server, 'listening') }
providerUrl = `http://127.0.0.1:${provider.address().port}`
const siteUrl = `http://127.0.0.1:${site.address().port}/chat/`
const browser = await chromium.launch({
  ...(process.env.CHAINCHAT_TEST_CHROMIUM ? { executablePath: process.env.CHAINCHAT_TEST_CHROMIUM } : {}),
  headless: true, args: ['--disable-dev-shm-usage'],
})
let mobile

try {
  const desktop = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const failures = []
  desktop.on('pageerror', (error) => { if (failures.length < 10) failures.push(error.message) })
  await desktop.goto(siteUrl)
  await desktop.getByRole('heading', { name: 'Agentic Timechain' }).waitFor()
  const artifacts = path.resolve(root, '.artifacts')
  await mkdir(artifacts, { recursive: true })
  await desktop.screenshot({ path: path.join(artifacts, 'chainchat-desktop.png') })
  await desktop.close()

  mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  mobile.on('pageerror', (error) => { if (failures.length < 10) failures.push(error.message) })
  await mobile.goto(siteUrl)
  await mobile.locator('main').getByRole('button', { name: 'Start new agentic Timechain' }).click()
  let settings = mobile.getByRole('dialog', { name: 'Model & display' })
  try { await settings.waitFor({ timeout: 110_000 }) }
  catch (error) { throw new Error(`Could not create a browser Timechain. ${await mobile.locator('main').innerText()}`, { cause: error }) }
  await settings.getByLabel('Provider', { exact: true }).selectOption('custom')
  await settings.getByLabel('API base URL').fill(providerUrl + '/v1')
  await settings.getByLabel('Model ID').fill('project-fixture')
  await settings.getByLabel('API key').fill(API_KEY)
  await settings.getByRole('button', { name: 'Use this model' }).click()
  const prompt = mobile.getByRole('textbox', { name: 'Message your agent' })
  const send = async (text) => {
    await prompt.fill(text)
    await mobile.getByRole('button', { name: 'Send message' }).click()
  }
  await send('Please introduce yourself.')
  await mobile.getByText('Hello. I am your Cypher Tempre agent.').waitFor({ timeout: 45_000 })
  await mobile.getByRole('button', { name: 'Block 1' }).waitFor()
  await send('Run the fixture project workflow.')
  const approval = mobile.getByRole('dialog', { name: 'Review project change' })
  await approval.getByText(projectPath, { exact: true }).waitFor({ timeout: 12_000 })
  await approval.getByRole('button', { name: 'Approve edit' }).click()
  await mobile.getByText('The project test passed in fixture.test.mjs.').waitFor()
  await mobile.getByRole('button', { name: 'Block 2' }).waitFor()
  await mobile.getByRole('button', { name: 'Project files' }).click()
  const project = mobile.getByRole('dialog', { name: 'Project workspace' })
  await project.getByRole('button', { name: /fixture\.test\.mjs/ }).click()
  await project.locator('pre').getByText(/Project fixture test passed/).waitFor()
  const projectDownload = mobile.waitForEvent('download')
  await project.getByRole('button', { name: 'Export project' }).click()
  const projectZip = unzipSync(await readFile(await (await projectDownload).path()))
  assert.equal(Buffer.from(projectZip[projectPath]).toString(), projectSource)
  await project.getByRole('button', { name: 'Close dialog' }).click()
  await send('Run the fixture hold path.')
  await mobile.getByRole('alert').filter({ hasText: /Proof of Interaction held this reply/ }).waitFor()
  await mobile.getByRole('button', { name: 'Block 2' }).waitFor()
  assert.equal(await mobile.getByText('This fixture response is intentionally held.').count(), 0)
  await send('/goal Persist the fixture goal')
  await mobile.getByText('Persist the fixture goal', { exact: true }).waitFor()
  await mobile.getByRole('button', { name: 'Block 3' }).waitFor()
  await mobile.getByRole('button', { name: 'Pause', exact: true }).click()
  await mobile.getByText('Goal paused', { exact: true }).waitFor()
  await mobile.getByRole('button', { name: 'Block 3' }).click()
  const chain = mobile.getByRole('dialog', { name: 'Agentic Timechain' })
  await chain.getByRole('button', { name: 'Verify' }).click()
  await chain.getByText(/ledger and attachments passed verification/).waitFor()
  const chainDownload = mobile.waitForEvent('download')
  await chain.getByRole('button', { name: 'Export Timechain' }).click()
  const chainZip = unzipSync(await readFile(await (await chainDownload).path()))
  const rings = Buffer.from(chainZip['chain/rings.jsonl']).toString().trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(rings.length, 4)
  assert.equal(rings[0].ring_type, 'genesis')
  await chain.getByRole('button', { name: 'Close dialog' }).click()
  await mobile.screenshot({ path: path.join(artifacts, 'chainchat-mobile.png') })
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  await mobile.reload()
  await mobile.getByText('Goal paused', { exact: true }).waitFor()
  await mobile.getByRole('button', { name: 'Block 3' }).waitFor()
  assert.equal(await mobile.evaluate((key) => Object.values(localStorage).some((entry) => entry.includes(key)), API_KEY), false)
  await mobile.getByRole('button', { name: 'Connect a model' }).click()
  settings = mobile.getByRole('dialog', { name: 'Model & display' })
  assert.equal(await settings.getByLabel('API key').inputValue(), '')
  await settings.getByLabel('Theme').selectOption('matrix')
  assert.equal(await mobile.locator('html').getAttribute('data-cc-theme'), 'matrix')
  assert.deepEqual(failures, [])
  assert.deepEqual(errors, [])
  assert.ok(requests.some((row) => row.candidate === 'action'))
  assert.ok(requests.some((row) => row.candidate === 'reply'))
  console.log(JSON.stringify({ installFreeGenesis: true, exactSkill: source.commit, mobile: true, desktop: true,
    realWasmGate: true, heldOutputSuppressed: true, approvedToolWrite: true, sandboxedProjectTest: true, projectZip: true, persistedGoal: true,
    exportedLedgerVerified: true, keySessionOnly: true, requests: requests.length }))
} catch (error) {
  console.error(JSON.stringify({ requests, fixtureErrors: errors.map((error) => error.message),
    view: mobile ? await mobile.locator('body').innerText().catch(() => '') : '' }))
  throw error
} finally {
  await browser.close()
  site.close()
  provider.close()
}
