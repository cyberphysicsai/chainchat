import assert from 'node:assert/strict'
import { readFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, webkit } from 'playwright'
import { unzipSync } from 'fflate'
import { abilities } from '../src/chainchat/abilities.ts'
import { MANIFEST_ASSET } from '../src/chainchat/skill/source-pin.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const dist = process.env.CHAINCHAT_TEST_ASSET_ROOT
  ? path.resolve(process.env.CHAINCHAT_TEST_ASSET_ROOT)
  : path.resolve(root, 'dist')
const deployment = process.env.CHAINCHAT_TEST_DEPLOYMENT
  ? new URL(process.env.CHAINCHAT_TEST_DEPLOYMENT)
  : null
if (deployment) assert.equal(deployment.href, 'https://cyphertempre.ai/')
const source = JSON.parse(await readFile(path.join(dist, 'chainchat-skill', MANIFEST_ASSET), 'utf8'))
const canonical = Buffer.from(source.files.find((entry) => entry.path === 'SKILL.md').base64, 'base64').toString()
const API_KEY = 'chainchat-disposable-browser-fixture'
const SEARCH_KEY = 'chainchat-disposable-search-fixture'
const searchQuestion = 'Search the public web for the Cedar Observatory schedule and cite a source.'
const searchQuery = 'Cedar Observatory visitor schedule'
const searchSource = {
  url: 'https://example.org/cedar/schedule',
  title: 'Cedar Observatory visitor schedule',
  excerpts: ['The Cedar Observatory gives public sky tours on Thursday evenings.'],
}
const searchReply = 'The Cedar Observatory gives public sky tours on Thursday evenings.'
const searchRequests = []
const auditGoal = 'Audit the imported Cedar Observatory corpus.'
const auditPath = 'cedar-tours.mjs'
const auditQuote = 'export const CEDAR_TOUR_HOUR = 19;'
const auditSource = auditQuote + "\nexport const CEDAR_TOUR_DAY = 'Thursday';\n"
const auditFinding = 'In cedar-tours.mjs at lines 1-2, CEDAR_TOUR_HOUR is the literal 19 and CEDAR_TOUR_DAY is Thursday. Both exports define the public tour schedule, so consumers can read the day and hour independently.'
const auditReply = 'The Cedar Observatory corpus audit reviewed the imported cedar-tours.mjs block in depth. The tour schedule exports 19 and Thursday.'
const auditCalls = []
const capabilityQuestion = 'tell me the things you can do'
const conversationReply = 'I can answer questions. I can explain concepts. I can brainstorm ideas. I can help plan projects. I can draft text. I can revise text. I can summarize material you supply.'
const projectReply = conversationReply + ' I can list files. I can read files. I can search files. I can prepare edits for your approval. I can run project tests in the browser.'
const explanationQuestion = 'Explain how a Timechain verifies previous blocks.'
const explanationReply = 'A Timechain verifies blocks by comparing the previous hash saved in each block with the hash of its predecessor.'
const recoverableReply = {
  input: 'Please introduce yourself and explain what you can help me do in this browser workspace.',
  draft: 'I reopened the archived invoices. I recovered yesterday’s bank statements. I matched supplier orders. I reconciled the transfers.',
  revision: 'I can help you plan work in this browser workspace. What would you like help with?',
}
const heldReply = {
  input: 'Please test the reply retry limit.',
  draft: 'I archived the private budget. I reviewed confidential invoices. I transferred ownership. I confirmed deployment.',
  revision: 'I sent the invoice. I confirmed receipt. I closed negotiations. I booked the flight.',
}
const replyFixtures = new Map([recoverableReply, heldReply].map((fixture) => [fixture.input, fixture]))
const projectPath = 'fixture.test.mjs'
const helperPath = 'math.mjs'
const helperSource = 'export const twice = (value) => value + value;\n'
const projectSource = "import { twice } from './math.mjs';\nassert(twice(2) === 4, 'project fixture arithmetic');\nconsole.log('Project fixture test passed');\n"
const goalTestPath = 'goal.test.ts'
const goalHelperPath = 'goal-helper.ts'
const goalHelperSource = 'export const twice = (value: number): number => value + value;\n'
const goalTestSource = "import { twice } from './goal-helper';\nconst input: number = 2;\nassert(twice(input) === 4, 'TypeScript goal fixture arithmetic');\nconsole.log('TypeScript goal fixture test passed');\n"
const automaticGoal = `Run and verify the goal fixture test in ${goalTestPath}.`
const automaticGoalTurns = []
const chatOnlyGoal = 'Draft a five-part library opening plan.'
const chatOnlyReports = [
  'The library opening plan starts with a clear entrance and an accessible welcome desk.',
  'The library opening plan adds a volunteer roster to guide readers through the building.',
  'The library opening plan adds a quiet reading area with seating for different ages.',
  'The library opening plan adds a calendar of reading groups and introductory tours.',
  'The complete library opening plan pairs entrance access, volunteer orientation, reading spaces, and events with an opening-week feedback survey.',
]
const chatOnlyTurns = []
const releaseChatOnly = Promise.withResolvers()
const abilityTurns = []
const requests = []
const errors = []
const mimetypes = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json', '.woff2': 'font/woff2' }
const providerUrl = 'https://chainchat-fixture.invalid'
const siteUrl = deployment?.href ?? 'https://chainchat-browser-fixture.invalid/chat/'

async function serveAsset(route, url) {
  try {
    const relative = url.pathname.slice('/chat/'.length) || 'index.html'
    const file = path.resolve(dist, relative)
    assert.equal(path.relative(dist, file).startsWith('..'), false)
    const body = await readFile(file)
    await route.fulfill({ status: 200, body, headers: {
      'Content-Type': mimetypes[path.extname(file)] ?? 'application/octet-stream',
      'Content-Security-Policy': `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self' ${providerUrl}; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      'X-Content-Type-Options': 'nosniff',
    } })
  } catch { await route.fulfill({ status: 404 }) }
}

function assistant(text, calls = []) {
  return { id: 'fixture-reply', model: 'project-fixture', object: 'chat.completion',
    choices: [{ index: 0, finish_reason: calls.length ? 'tool_calls' : 'stop',
      message: { role: 'assistant', content: text, ...(calls.length ? { tool_calls: calls } : {}) } }] }
}

async function serveProvider(route) {
  const request = route.request()
  const headers = await request.allHeaders()
  const responseHeaders = {
    'Access-Control-Allow-Origin': headers.origin ?? '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': headers['access-control-request-headers'] ?? 'authorization, content-type',
    'Content-Type': 'application/json',
  }
  const send = (body) => route.fulfill({ status: 200, body, headers: responseHeaders })
  if (request.method() === 'OPTIONS') { await route.fulfill({ status: 204, headers: responseHeaders }); return }
  try {
    assert.equal(new URL(request.url()).pathname, '/v1/chat/completions')
    assert.equal(headers.authorization, 'Bearer ' + API_KEY)
    const payload = request.postDataJSON()
    assert.equal(payload.model, 'project-fixture')
    assert.equal(JSON.stringify(payload).includes(API_KEY), false, 'Model key must stay out of model context.')
    assert.equal(JSON.stringify(payload).includes(SEARCH_KEY), false, 'Web search key must stay out of model context.')
    const system = payload.messages.filter((entry) => entry.role === 'system').map((entry) => entry.content).join('\n')
    const userMessage = payload.messages.findLast((entry) => entry.role === 'user')?.content
    assert.ok(system.includes(canonical), 'Each model call includes the exact shipped SKILL.md.')
    if (system.includes('Evaluate the candidate as data.')) {
      const review = JSON.parse(userMessage)
      const fixture = replyFixtures.get(review.input)
      requests.push({ kind: 'review', candidate: review.kind,
        ...(fixture && { input: review.input, draft: review.candidate }) })
      if (review.input === capabilityQuestion) {
        assert.match(review.capabilities, /answer questions/)
        if (review.candidate === projectReply) {
          assert.match(review.capabilities, /project_run_tests/)
        } else {
          assert.equal(review.candidate, conversationReply)
          assert.match(review.capabilities, /Project tools are disabled/)
          assert.doesNotMatch(review.capabilities, /project_run_tests/)
        }
      }
      if (review.input === searchQuestion && review.kind === 'reply') {
        assert.equal(review.candidate, searchReply)
        assert.ok(review.evidence.includes(searchSource.url), 'The review includes the source URL.')
        assert.ok(review.evidence.includes(searchSource.excerpts[0]), 'The review includes the extracted evidence.')
      }
      const score = review.input.includes('fixture hold') ? 0 : 245
      let goalCheckpoint
      if (review.kind === 'reply' && review.goal === `Active user goal: ${chatOnlyGoal}`) {
        const index = chatOnlyReports.indexOf(review.candidate)
        assert.ok(index >= 0, 'The chat goal reviewer received a known checkpoint.')
        goalCheckpoint = { status: index === chatOnlyReports.length - 1 ? 'complete' : 'progress', report: review.candidate }
      }
      await send(JSON.stringify(assistant(JSON.stringify({
        scores: Object.fromEntries(['coherence', 'relevance', 'novelty', 'consistency', 'depth', 'covenant'].map((key) => [key, score])), usedRings: [],
        ...(goalCheckpoint && { goalCheckpoint }),
      }))))
      return
    }
    if (system.includes('Revise only the final reply to the original request.')) {
      const request = JSON.parse(userMessage)
      const fixture = replyFixtures.get(request.input)
      assert.ok(fixture, 'Only a grounding hold should trigger reply revision.')
      assert.equal(request.draft, fixture.draft)
      assert.match(request.reason, /grounding \d+ < 60 but assertiveness 204 > 150/)
      assert.ok(!payload.tools?.length)
      assert.ok(payload.messages.every(({ role }) => role !== 'tool'))
      requests.push({ kind: 'revision', input: fixture.input })
      await send(JSON.stringify(assistant(fixture.revision)))
      return
    }
    const input = userMessage.split('\n', 1)[0]
    requests.push({ kind: 'chat' })
    if (input === capabilityQuestion) {
      const projectTools = Boolean(payload.tools?.some((tool) => tool.function.name === 'project_run_tests'))
      assert.match(system, projectTools ? /Project tools available for this turn/ : /Project tools are disabled/)
      await send(JSON.stringify(assistant(projectTools ? projectReply : conversationReply)))
      return
    }
    if (input === searchQuestion) {
      const tools = payload.tools.map((tool) => tool.function.name)
      assert.deepEqual(tools, ['web_search'], 'Web search can run with project tools disabled.')
      const result = payload.messages.find((item) => item.role === 'tool')
      if (!result) {
        await send(JSON.stringify(assistant('', [{ id: 'fixture-web-search', type: 'function',
          function: { name: 'web_search', arguments: JSON.stringify({ query: searchQuery }) } }])))
        return
      }
      const found = JSON.parse(result.content)
      assert.equal(found.query, searchQuery)
      assert.ok(Number.isFinite(Date.parse(found.searchedAt)))
      assert.deepEqual(found.sources[0], searchSource)
      await send(JSON.stringify(assistant(searchReply)))
      return
    }
    if (input === explanationQuestion) {
      await send(JSON.stringify(assistant(explanationReply)))
      return
    }
    const replyFixture = replyFixtures.get(input)
    if (replyFixture) {
      await send(JSON.stringify(assistant(replyFixture.draft)))
      return
    }
    const ability = abilities.find(({ prompt }) => prompt === input)
    if (ability) {
      abilityTurns.push(ability.label)
      if (ability.label === 'Recall') await new Promise((resolve) => setTimeout(resolve, 400))
      await send(JSON.stringify(assistant(`Received the ${ability.label} ability prompt.`)))
      return
    }
    if (userMessage.includes(`Active user goal: ${chatOnlyGoal}`)) {
      assert.ok(!payload.tools?.length, 'The chat-only task needs no tool calls.')
      const index = chatOnlyTurns.length
      assert.ok(index < chatOnlyReports.length)
      assert.ok(index === 0 ? input === `Work on this goal: ${chatOnlyGoal}` : input.startsWith('Continue the active goal'))
      if (index) assert.ok(userMessage.includes(`Last saved checkpoint: ${chatOnlyReports[index - 1]}`))
      chatOnlyTurns.push(index)
      if (index === 1) await releaseChatOnly.promise
      await send(JSON.stringify(assistant(chatOnlyReports[index])))
      return
    }
    if (userMessage.includes(`Active user goal: ${auditGoal}`)) {
      const tools = payload.tools.map((tool) => tool.function.name)
      assert.ok(['audit_start', 'audit_next', 'audit_record', 'goal_report'].every((name) => tools.includes(name)))
      const observed = payload.messages.filter((entry) => entry.role === 'tool')
      const call = (name, args) => {
        auditCalls.push(name)
        return assistant('', [{ id: 'fixture-' + name, type: 'function',
          function: { name, arguments: JSON.stringify(args) } }])
      }
      if (observed.length === 0) {
        await send(JSON.stringify(call('audit_start', {})))
        return
      }
      assert.deepEqual(JSON.parse(observed[0].content).progress, { total: 1, reviewed: 0, deep: 0, complete: false, omitted: 1 })
      if (observed.length === 1) {
        await send(JSON.stringify(call('audit_next', {})))
        return
      }
      const block = JSON.parse(observed[1].content).block
      assert.equal(block.path, auditPath)
      assert.ok(block.content.includes(auditQuote))
      assert.match(block.content, /CEDAR_TOUR_DAY/)
      if (observed.length === 2) {
        await send(JSON.stringify(call('audit_record', { index: block.index, quote: auditQuote, finding: auditFinding })))
        return
      }
      assert.deepEqual(JSON.parse(observed[2].content).progress, { total: 1, reviewed: 1, deep: 1, complete: true, omitted: 1 })
      if (observed.length === 3) {
        await send(JSON.stringify(call('goal_report', { status: 'complete', report: auditReply })))
        return
      }
      assert.equal(observed.length, 4)
      assert.equal(observed[3].content, 'Goal status recorded for this turn.')
      await send(JSON.stringify(assistant(auditReply)))
      return
    }
    if (userMessage.includes(`Active user goal: ${automaticGoal}`)) {
      const continuing = input.startsWith('Continue the active goal')
      assert.ok(continuing || input === `Work on this goal: ${automaticGoal}`, input)
      const results = payload.messages.filter((entry) => entry.role === 'tool')
      const tools = payload.tools.map((tool) => tool.function.name)
      assert.ok(tools.includes('project_run_tests'))
      assert.ok(tools.includes('goal_report'))
      const turnId = continuing ? 'goal-continue' : 'goal-start'
      if (results.length === 0) {
        automaticGoalTurns.push(turnId)
        await send(JSON.stringify(assistant('', [{ id: turnId + '-test', type: 'function',
          function: { name: 'project_run_tests', arguments: JSON.stringify({ path: goalTestPath }) } }])))
        return
      }
      const execution = JSON.parse(results[0].content)
      assert.ok(execution.ok, execution.error ?? 'Goal fixture test failed')
      assert.equal(execution.path, goalTestPath)
      assert.ok(execution.output.includes('TypeScript goal fixture test passed'))
      const report = continuing
        ? `The goal fixture test in ${goalTestPath} passed again. The goal is complete.`
        : `The goal fixture test in ${goalTestPath} passed. The goal still needs verification.`
      if (results.length === 1) {
        await send(JSON.stringify(assistant('', [{ id: turnId + '-report', type: 'function',
          function: { name: 'goal_report', arguments: JSON.stringify({ status: continuing ? 'complete' : 'progress', report }) } }])))
        return
      }
      assert.equal(results.length, 2)
      assert.equal(results[1].content, 'Goal status recorded for this turn.')
      await send(JSON.stringify(assistant(report)))
      return
    }
    if (input.includes('fixture project')) {
      const results = payload.messages.filter((entry) => entry.role === 'tool')
      if (!results.length) {
        assert.ok(payload.tools.some((tool) => tool.function.name === 'project_read'))
        await send(JSON.stringify(assistant('', [{ id: 'fixture-read-tool', type: 'function',
          function: { name: 'project_read', arguments: JSON.stringify({ path: helperPath }) } }])))
        return
      }
      assert.ok(results[0].content.includes(helperSource.trim()))
      if (results.length === 1) {
        assert.ok(payload.tools.some((tool) => tool.function.name === 'project_write'))
        await send(JSON.stringify(assistant('', [{ id: 'fixture-write-tool', type: 'function',
          function: { name: 'project_write', arguments: JSON.stringify({ path: projectPath, content: projectSource }) } }])))
        return
      }
      assert.match(results[1].content, /fixture\.test\.mjs/)
      if (results.length === 2) {
        await send(JSON.stringify(assistant('', [{ id: 'fixture-run-tool', type: 'function',
          function: { name: 'project_run_tests', arguments: JSON.stringify({ path: projectPath }) } }])))
        return
      }
      assert.match(results[2].content, /^\{/, results[2].content)
      const execution = JSON.parse(results[2].content)
      assert.ok(execution.ok, execution.error ?? 'Project test failed')
      assert.ok(execution.output.includes('Project fixture test passed'))
      await send(JSON.stringify(assistant('The project test passed in fixture.test.mjs.')))
      return
    }
    if (input.includes('fixture hold')) {
      await send(JSON.stringify(assistant('This fixture response is intentionally held.')))
      return
    }
    await send(JSON.stringify(assistant(input.startsWith('Work on this goal')
      ? 'I will persist the fixture goal and track the next verified result.'
      : 'Hello. I am your Cypher Tempre agent.')))
  } catch (error) {
    errors.push(error)
    await route.fulfill({ status: 400, headers: responseHeaders, json: { error: { message: 'Fixture request failed' } } })
  }
}

const browserName = process.env.CHAINCHAT_TEST_BROWSER ?? 'chromium'
assert.ok(['chromium', 'webkit'].includes(browserName), 'Select chromium or webkit.')
const browser = browserName === 'webkit' ? await webkit.launch({ headless: true }) : await chromium.launch({
  ...(process.env.CHAINCHAT_TEST_CHROMIUM ? { executablePath: process.env.CHAINCHAT_TEST_CHROMIUM } : {}),
  headless: true, args: ['--disable-dev-shm-usage'],
})
let mobile

async function openPage(options) {
  const context = await browser.newContext({ ...options, serviceWorkers: 'block' })
  await context.route('**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const method = request.method()
    if (url.origin === providerUrl && url.pathname === '/v1/chat/completions' &&
        ['POST', 'OPTIONS'].includes(method)) {
      return serveProvider(route)
    }
    if (url.origin === new URL(siteUrl).origin && ['GET', 'HEAD'].includes(method)) {
      if (deployment && (url.pathname === '/' || (url.pathname.startsWith('/chat/') && !url.pathname.endsWith('.php')))) {
        return route.continue()
      }
      if (!deployment && url.pathname.startsWith('/chat/')) return serveAsset(route, url)
    }
    return route.abort('blockedbyclient')
  })
  await context.route('**/chat/web-search.php', async (route) => {
    try {
      const request = route.request()
      assert.equal(request.url(), new URL('/chat/web-search.php', siteUrl).href)
      assert.equal(request.method(), 'POST')
      const headers = await request.allHeaders()
      assert.equal(headers['x-chainchat-search-key'], SEARCH_KEY)
      assert.equal(headers.authorization, undefined, 'The model credential stays out of search.')
      const body = request.postDataJSON()
      assert.deepEqual(body, { query: searchQuery })
      searchRequests.push(body.query)
      await route.fulfill({ status: 200, json: { sources: [searchSource] } })
    } catch (error) {
      errors.push(error)
      await route.fulfill({ status: 400 })
    }
  })
  return context.newPage()
}

async function navigate(page) {
  const response = await page.goto(siteUrl)
  if (deployment && response?.status() === 403 &&
      (await page.title()).startsWith('Checking your browser before accessing')) {
    throw new Error('Hostinger’s browser check blocked this fresh headless context before ChainChat loaded.')
  }
  assert.ok(response?.ok(), `ChainChat navigation returned ${response?.status()}.`)
  if (deployment) await page.waitForURL('https://cyphertempre.ai/chat/')
}

async function connectFixture(settings, toolsEnabled = true, searchKey) {
  await settings.getByLabel('Provider', { exact: true }).selectOption('custom')
  await settings.getByLabel('API base URL').fill(providerUrl + '/v1')
  await settings.getByLabel('Model ID').fill('project-fixture')
  await settings.getByLabel('API key', { exact: true }).fill(API_KEY)
  await settings.getByLabel(/^Brave Search API key/).fill(searchKey ?? '')
  await settings.getByLabel('Enable project tools').setChecked(toolsEnabled)
  await settings.getByRole('button', { name: 'Use this model' }).click()
}

async function verifyAndReadRings(page, height) {
  await page.getByRole('button', { name: `Block ${height}`, exact: true }).click()
  const chain = page.getByRole('dialog', { name: 'Agentic Timechain' })
  await chain.getByRole('button', { name: 'Verify' }).click()
  await chain.getByText(/ledger and attachments passed verification/).waitFor()
  const download = page.waitForEvent('download')
  await chain.getByRole('button', { name: 'Export Timechain' }).click()
  const chainZip = unzipSync(await readFile(await (await download).path()))
  await chain.getByRole('button', { name: 'Close dialog' }).click()
  return Buffer.from(chainZip['chain/rings.jsonl']).toString().trim().split('\n').map((line) => JSON.parse(line))
}

try {
  const desktop = await openPage({ viewport: { width: 1440, height: 900 } })
  const failures = []
  desktop.on('pageerror', (error) => { if (failures.length < 10) failures.push(error.message) })
  await navigate(desktop)
  await desktop.getByRole('heading', { name: 'Agentic Timechain' }).waitFor()
  if (deployment) assert.equal(desktop.url(), new URL('/chat/', deployment).href)
  const visual = desktop.getByRole('group', { name: 'Visual mode' })
  const fonts = desktop.getByRole('group', { name: 'Font mode' })
  assert.equal(await visual.getByRole('button', { name: 'Dark mode' }).getAttribute('aria-pressed'), 'true')
  assert.equal(await fonts.getByRole('button', { name: 'Clarity' }).getAttribute('aria-pressed'), 'true')
  const artifacts = path.resolve(root, '.artifacts')
  await mkdir(artifacts, { recursive: true })
  await desktop.screenshot({ path: path.join(artifacts, `chainchat-${deployment ? 'live-' : ''}${browserName}-desktop.png`) })
  for (const [label, value, families] of [['Cyber', 'cyber', /Orbitron/], ['Typewriter', 'typewriter', /Courier Prime/]]) {
    await fonts.getByRole('button', { name: label }).click()
    assert.equal(await desktop.locator('html').getAttribute('data-cc-font'), value)
    assert.match(await desktop.locator('body').evaluate((body) => getComputedStyle(body).fontFamily), families)
  }
  await visual.getByRole('button', { name: 'Light mode' }).click()
  assert.equal(await desktop.locator('html').getAttribute('data-cc-theme'), 'light')
  assert.equal(await desktop.locator('html').evaluate((html) => getComputedStyle(html).colorScheme), 'light')
  await visual.getByRole('button', { name: 'Matrix' }).click()
  await desktop.reload()
  assert.equal(await visual.getByRole('button', { name: 'Matrix' }).getAttribute('aria-pressed'), 'true')
  assert.equal(await fonts.getByRole('button', { name: 'Typewriter' }).getAttribute('aria-pressed'), 'true')
  await desktop.setViewportSize({ width: 320, height: 700 })
  await fonts.getByRole('button', { name: 'Cyber' }).click()
  assert.ok(await desktop.locator('.cc-appearance').evaluate((bar) => bar.scrollWidth <= bar.clientWidth))
  await desktop.setViewportSize({ width: 1440, height: 900 })
  await desktop.locator('main').getByRole('button', { name: 'Start new agentic Timechain' }).click()
  await connectFixture(desktop.getByRole('dialog', { name: 'Model & display' }), false)
  const desktopPrompt = desktop.getByRole('textbox', { name: 'Message your agent' })
  await desktopPrompt.fill(capabilityQuestion)
  await desktop.getByRole('button', { name: 'Send message' }).click()
  await desktop.getByText(conversationReply, { exact: true }).waitFor({ timeout: 45_000 })
  await desktop.getByRole('button', { name: 'Block 1', exact: true }).waitFor()
  await desktopPrompt.fill(explanationQuestion)
  await desktop.getByRole('button', { name: 'Send message' }).click()
  await desktop.getByText(explanationReply, { exact: true }).waitFor()
  await desktop.getByRole('button', { name: 'Block 2', exact: true }).waitFor()
  const desktopChats = desktop.getByRole('navigation', { name: 'Your agents' })
  const chatOnlyTask = desktopChats.getByRole('button', { name: /^Draft a five-part library opening plan\./ })
  await desktopPrompt.fill(`/goal start ${chatOnlyGoal}`)
  await desktop.getByRole('button', { name: 'Send message' }).click()
  await desktop.getByText(chatOnlyReports[0], { exact: true }).first().waitFor({ timeout: 45_000 })
  await desktop.getByRole('button', { name: 'Parent chat' }).click()
  await desktop.getByText(explanationReply, { exact: true }).waitFor()
  await desktop.getByRole('button', { name: 'Block 3', exact: true }).waitFor()
  await chatOnlyTask.getByText('Working', { exact: true }).waitFor()
  await desktop.getByRole('complementary', { name: 'Timechains' }).getByRole('button', { name: 'Start new agentic Timechain' }).click()
  await desktop.getByRole('button', { name: 'Block 0', exact: true }).waitFor()
  await desktopPrompt.fill(capabilityQuestion)
  await desktop.getByRole('button', { name: 'Send message' }).click()
  await desktop.getByText(conversationReply, { exact: true }).waitFor()
  await desktop.getByRole('button', { name: 'Block 1', exact: true }).waitFor()
  await chatOnlyTask.getByText('Working', { exact: true }).waitFor()
  releaseChatOnly.resolve()
  await chatOnlyTask.getByText('Task chain · complete', { exact: true }).waitFor({ timeout: 45_000 })
  await chatOnlyTask.click()
  await desktop.getByText('Goal complete', { exact: true }).waitFor()
  await desktop.getByText(chatOnlyReports.at(-1), { exact: true }).first().waitFor()
  assert.deepEqual(chatOnlyTurns, [0, 1, 2, 3, 4])
  const chatOnlyRings = await verifyAndReadRings(desktop, 5)
  assert.deepEqual(chatOnlyRings.slice(1).map((ring) => ring.payload.summary), chatOnlyReports)
  await desktop.getByRole('button', { name: 'Model and display settings' }).click()
  await connectFixture(desktop.getByRole('dialog', { name: 'Model & display' }), false, SEARCH_KEY)
  await desktopPrompt.fill(searchQuestion)
  await desktop.getByRole('button', { name: 'Send message' }).click()
  await desktop.getByText(searchReply, { exact: true }).waitFor({ timeout: 45_000 })
  const searchRings = await verifyAndReadRings(desktop, 6)
  assert.deepEqual(searchRequests, [searchQuery])
  assert.equal(searchRings.at(-1).payload.summary, searchReply)
  assert.ok(searchRings.at(-1).payload.context.includes(searchSource.url))
  assert.ok(searchRings.at(-1).payload.context.includes(searchSource.excerpts[0]))
  assert.ok(!JSON.stringify(searchRings).includes(SEARCH_KEY))
  assert.equal(await desktop.evaluate((key) => Object.values(localStorage).some((entry) => entry.includes(key)), SEARCH_KEY), false)
  await desktop.getByRole('complementary', { name: 'Timechains' }).getByRole('button', { name: 'Start new agentic Timechain' }).click()
  await desktop.getByRole('button', { name: 'Block 0', exact: true }).waitFor()
  await desktop.getByRole('button', { name: 'Model and display settings' }).click()
  await connectFixture(desktop.getByRole('dialog', { name: 'Model & display' }))
  await desktop.getByRole('button', { name: 'Project files' }).click()
  const auditProject = desktop.getByRole('dialog', { name: 'Project workspace' })
  const auditPicker = desktop.waitForEvent('filechooser')
  await auditProject.getByRole('button', { name: 'Import files or ZIP' }).click()
  await (await auditPicker).setFiles([
    { name: auditPath, mimeType: 'text/javascript', buffer: Buffer.from(auditSource) },
    { name: 'fixture-asset.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([0, 255, 0, 128]) },
  ])
  await auditProject.getByText('Project files saved in this browser.').waitFor()
  await auditProject.getByRole('button', { name: 'Close dialog' }).click()
  await desktopPrompt.fill('/goal ' + auditGoal)
  await desktop.getByRole('button', { name: 'Send message' }).click()
  await desktop.getByText('Goal complete', { exact: true }).waitFor({ timeout: 45_000 })
  await desktop.getByText(auditReply, { exact: true }).first().waitFor()
  const auditHeight = Number((await desktop.locator('main').getByRole('button', { name: /^Block \d+$/ }).innerText()).match(/\d+/)[0])
  const auditRings = await verifyAndReadRings(desktop, auditHeight)
  assert.deepEqual(auditCalls, ['audit_start', 'audit_next', 'audit_record', 'goal_report'])
  assert.ok(auditRings.some((ring) => ring.payload?.event === 'audit_open'))
  const auditReview = auditRings.find((ring) => ring.payload?.event === 'audit_review')
  assert.ok(auditReview.payload.data.deep)
  assert.ok(auditReview.payload.data.finding.includes('CEDAR_TOUR_HOUR'))
  assert.equal(auditRings.at(-1).payload.summary, auditReply)
  await desktop.context().close()

  mobile = await openPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  mobile.on('pageerror', (error) => { if (failures.length < 10) failures.push(error.message) })
  await navigate(mobile)
  await mobile.locator('main').getByRole('button', { name: 'Start new agentic Timechain' }).click()
  let settings = mobile.getByRole('dialog', { name: 'Model & display' })
  try { await settings.waitFor({ timeout: 110_000 }) }
  catch (error) { throw new Error(`Could not create a browser Timechain. ${await mobile.locator('main').innerText()}`, { cause: error }) }
  await connectFixture(settings)
  const prompt = mobile.getByRole('textbox', { name: 'Message your agent' })
  const send = async (text) => {
    await prompt.fill(text)
    await mobile.getByRole('button', { name: 'Send message' }).click()
  }
  await send(heldReply.input)
  await mobile.getByRole('alert').filter({ hasText: /Proof of Interaction held this reply.*grounding/ }).waitFor()
  await mobile.getByRole('button', { name: 'Block 0' }).waitFor()
  assert.equal(await mobile.getByText(heldReply.draft, { exact: true }).count(), 0)
  assert.equal(await mobile.getByText(heldReply.revision, { exact: true }).count(), 0)
  await send(capabilityQuestion)
  await mobile.getByText(projectReply, { exact: true }).waitFor({ timeout: 45_000 })
  await mobile.getByRole('button', { name: 'Block 1' }).waitFor()
  await send(recoverableReply.input)
  await mobile.getByText(recoverableReply.revision, { exact: true }).waitFor({ timeout: 45_000 })
  await mobile.getByRole('button', { name: 'Block 2' }).waitFor()
  assert.equal(await mobile.getByText(recoverableReply.draft, { exact: true }).count(), 0)
  for (const { input, draft, revision } of replyFixtures.values()) {
    const turns = requests.filter((entry) => entry.input === input)
    assert.deepEqual(turns.map((entry) => entry.kind), ['review', 'revision', 'review'])
    assert.deepEqual(turns.filter((entry) => entry.kind === 'review').map((entry) => entry.draft), [draft, revision])
  }
  await mobile.getByRole('button', { name: 'Project files' }).click()
  const project = mobile.getByRole('dialog', { name: 'Project workspace' })
  const picker = mobile.waitForEvent('filechooser')
  await project.getByRole('button', { name: 'Import files or ZIP' }).click()
  await (await picker).setFiles({ name: helperPath, mimeType: 'text/javascript', buffer: Buffer.from(helperSource) })
  await project.getByText('Project files saved in this browser.').waitFor()
  await project.getByRole('button', { name: 'Close dialog' }).click()
  await send('Run the fixture project workflow using math.mjs.')
  const approval = mobile.getByRole('dialog', { name: 'Review project change' })
  await approval.getByText(projectPath, { exact: true }).waitFor({ timeout: 12_000 })
  await approval.getByRole('button', { name: 'Approve edit' }).click()
  await mobile.getByText('The project test passed in fixture.test.mjs.').waitFor()
  await mobile.getByRole('button', { name: 'Block 3' }).waitFor()
  await mobile.getByRole('button', { name: 'Project files' }).click()
  await project.getByRole('button', { name: /fixture\.test\.mjs/ }).click()
  await project.locator('pre').getByText(/Project fixture test passed/).waitFor()
  const projectDownload = mobile.waitForEvent('download')
  await project.getByRole('button', { name: 'Export project' }).click()
  const projectZip = unzipSync(await readFile(await (await projectDownload).path()))
  assert.equal(Buffer.from(projectZip[projectPath]).toString(), projectSource)
  assert.equal(Buffer.from(projectZip[helperPath]).toString(), helperSource)
  await project.getByRole('button', { name: 'Close dialog' }).click()
  await send('Run the fixture hold path.')
  await mobile.getByRole('alert').filter({ hasText: /Proof of Interaction held this reply/ }).waitFor()
  await mobile.getByRole('button', { name: 'Block 3' }).waitFor()
  assert.equal(await mobile.getByText('This fixture response is intentionally held.').count(), 0)
  await send('/goal Persist the fixture goal')
  await mobile.getByRole('button', { name: 'Parent chat' }).waitFor()
  await mobile.getByRole('button', { name: 'Block 1', exact: true }).waitFor()
  await mobile.getByRole('button', { name: 'Pause', exact: true }).click()
  await mobile.getByText('Goal paused', { exact: true }).waitFor()
  const taskRings = await verifyAndReadRings(mobile, 1)
  assert.equal(taskRings.length, 2)
  await mobile.getByRole('button', { name: 'Parent chat' }).click()
  const rings = await verifyAndReadRings(mobile, 4)
  assert.equal(rings.length, 5)
  assert.equal(rings[0].ring_type, 'genesis')
  assert.equal(rings[1].payload.summary, projectReply)
  assert.equal(rings[2].payload.summary, recoverableReply.revision)
  assert.equal(rings[4].ring_type, 'task_link')
  assert.equal(rings[4].payload.task_head_hash, taskRings[0].ring_hash)
  await mobile.screenshot({ path: path.join(artifacts, `chainchat-${deployment ? 'live-' : ''}${browserName}-mobile.png`) })
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  await mobile.reload()
  await mobile.getByText('Goal paused', { exact: true }).waitFor()
  await mobile.getByRole('button', { name: 'Block 1', exact: true }).waitFor()
  assert.equal(await mobile.evaluate((key) => Object.values(localStorage).some((entry) => entry.includes(key)), API_KEY), false)
  const shortcuts = mobile.getByRole('group', { name: 'Proof of Interaction abilities' })
  await shortcuts.getByRole('button', { name: 'Verify', exact: true }).click()
  settings = mobile.getByRole('dialog', { name: 'Model & display' })
  assert.equal(await settings.getByLabel('API key', { exact: true }).inputValue(), '')
  await settings.getByLabel('Theme').selectOption('matrix')
  assert.equal(await mobile.locator('html').getAttribute('data-cc-theme'), 'matrix')
  await connectFixture(settings)
  await mobile.getByRole('button', { name: 'Parent chat' }).click()
  await mobile.getByRole('button', { name: 'Project files' }).click()
  const goalPicker = mobile.waitForEvent('filechooser')
  await project.getByRole('button', { name: 'Import files or ZIP' }).click()
  await (await goalPicker).setFiles([
    { name: goalTestPath, mimeType: 'text/typescript', buffer: Buffer.from(goalTestSource) },
    { name: goalHelperPath, mimeType: 'text/typescript', buffer: Buffer.from(goalHelperSource) },
  ])
  await project.getByText('Project files saved in this browser.').waitFor()
  await project.getByRole('button', { name: 'Close dialog' }).click()
  await send(`/goal ${automaticGoal}`)
  await mobile.getByText('Goal complete', { exact: true }).waitFor({ timeout: 45_000 })
  await mobile.getByRole('button', { name: 'Block 2', exact: true }).waitFor()
  assert.deepEqual(automaticGoalTurns, ['goal-start', 'goal-continue'])
  assert.equal(await mobile.getByRole('button', { name: 'Continue', exact: true }).count(), 0)
  assert.equal(await shortcuts.getByRole('button').count(), abilities.length)
  assert.ok(await shortcuts.evaluate((bar) => bar.scrollWidth > bar.clientWidth), 'Narrow chat keeps abilities on one scrollable row.')
  await prompt.fill('Keep my unsent draft.')
  for (const [index, { label }] of abilities.entries()) {
    const shortcut = shortcuts.getByRole('button', { name: label, exact: true })
    await shortcut.click()
    if (label === 'Recall') await shortcut.and(shortcuts.locator('button[aria-busy="true"]')).waitFor()
    await mobile.getByText(`Received the ${label} ability prompt.`, { exact: true }).waitFor({ timeout: 45_000 })
    await mobile.getByRole('button', { name: `Block ${index + 3}`, exact: true }).waitFor()
    assert.equal(await shortcut.getAttribute('aria-busy'), 'false')
    assert.equal(await prompt.inputValue(), 'Keep my unsent draft.')
  }
  assert.deepEqual(abilityTurns, abilities.map(({ label }) => label))
  assert.deepEqual(failures, [])
  assert.deepEqual(errors, [])
  assert.ok(requests.some((row) => row.candidate === 'action'))
  assert.ok(requests.some((row) => row.candidate === 'reply'))
  console.log(JSON.stringify({ deployment: deployment?.href, installFreeGenesis: true, exactSkill: source.commit, mobile: true, desktop: true,
    realWasmGate: true, heldOutputSuppressed: true, groundedCapabilities: true, replyRevision: true, boundedReplyRevision: true,
    approvedToolWrite: true, sandboxedProjectTest: true, projectZip: true, persistedGoal: true,
    automaticGoalContinuation: true, parallelChat: true, fiveTurnChatOnlyGoal: true, linkedTaskExport: true, sealedWebSearchEvidence: true, deepAuditCoverage: true, sandboxedTypeScriptTest: true,
    exportedLedgerVerified: true, keySessionOnly: true, appearancePersistence: true, sealedAbilityPrompts: abilityTurns.length,
    requests: requests.length }))
} catch (error) {
  console.error(JSON.stringify({ requests, automaticGoalTurns, chatOnlyTurns, auditCalls, fixtureErrors: errors.map((error) => error.message),
    view: mobile ? await mobile.locator('body').innerText().catch(() => '') : '' }))
  throw error
} finally {
  releaseChatOnly.resolve()
  await browser.close()
}
