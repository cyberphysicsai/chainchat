import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'

const php = process.env.CHAINCHAT_TEST_PHP || 'php'
const root = fileURLToPath(new URL('../deploy/web/', import.meta.url))
const candidate = createServer().listen(0, '127.0.0.1')
await once(candidate, 'listening')
const { port } = candidate.address()
await new Promise((resolve, reject) => candidate.close((error) => error ? reject(error) : resolve()))
const endpoint = `http://127.0.0.1:${port}/provider.php`
const extensions = process.env.CHAINCHAT_TEST_PHP_EXTENSIONS
const options = extensions ? ['-d', `extension_dir=${extensions}`, '-d', 'extension=curl'] : []
const child = spawn(php, [...options, '-S', `127.0.0.1:${port}`, '-t', root], {
  windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
})
let logs = ''
child.stderr.on('data', (chunk) => { logs = (logs + chunk).slice(-2500) })
const safeHeaders = {
  origin: 'https://cyphertempre.ai',
  'content-type': 'application/json',
  'x-chainchat-upstream': 'opencode-go',
  'x-chainchat-protocol': 'openai',
}
const payload = JSON.stringify({ model: 'fixture', messages: [{ role: 'user', content: 'fixture' }] })
const credential = 'invalid-disposable-test-key'

async function expect(status, request = {}, url = endpoint) {
  const response = await fetch(url, { ...request, signal: AbortSignal.timeout(10_000) })
  assert.equal(response.status, status)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const body = await response.json()
  assert.equal(typeof body.error.message, 'string')
  assert.equal(JSON.stringify(body).includes(credential), false)
}

try {
  let ready = false
  for (let step = 0; step < 30; step += 1) {
    if (child.exitCode !== null) throw new Error('PHP test process exited.')
    try { ready = (await fetch(endpoint, { signal: AbortSignal.timeout(500) })).status === 405 }
    catch { await wait(100) }
    if (ready) break
  }
  assert.ok(ready)
  await expect(405)
  await expect(403, { method: 'POST', body: payload, headers: { ...safeHeaders, origin: 'https://elsewhere.invalid' } })
  await expect(403, { method: 'POST', body: payload, headers: { ...safeHeaders, 'sec-fetch-site': 'cross-site' } })
  await expect(400, { method: 'POST', body: payload, headers: { ...safeHeaders, 'x-chainchat-upstream': 'https://elsewhere.invalid' } })
  await expect(401, { method: 'POST', body: payload, headers: safeHeaders })
  const withKey = { ...safeHeaders, 'x-chainchat-key': credential }
  await expect(400, { method: 'POST', body: '{"model":', headers: withKey })
  await expect(400, { method: 'POST', body: payload.replace('"fixture",', '"fixture","stream":true,'), headers: withKey })
  await expect(413, { method: 'POST', body: ' '.repeat(2 * 1024 * 1024 + 1), headers: withKey })
  await expect(400, { method: 'POST', body: payload, headers: withKey })
  const searchEndpoint = new URL('web-search.php', endpoint)
  const searchPayload = JSON.stringify({ query: 'test public search input' })
  const searchHeaders = { origin: safeHeaders.origin, 'content-type': 'application/json' }
  const searchWithKey = { ...searchHeaders, 'x-chainchat-search-key': credential }
  await expect(405, {}, searchEndpoint)
  await expect(403, { method: 'POST', body: searchPayload, headers: { ...searchWithKey, origin: 'https://elsewhere.invalid' } }, searchEndpoint)
  await expect(403, { method: 'POST', body: searchPayload, headers: { ...searchWithKey, 'sec-fetch-site': 'cross-site' } }, searchEndpoint)
  await expect(415, { method: 'POST', body: searchPayload, headers: { ...searchWithKey, 'content-type': 'application/jsonp' } }, searchEndpoint)
  await expect(401, { method: 'POST', body: searchPayload, headers: searchHeaders }, searchEndpoint)
  await expect(400, { method: 'POST', body: JSON.stringify({ query: credential }), headers: searchWithKey }, searchEndpoint)
  await expect(400, { method: 'POST', body: JSON.stringify({ query: 'topic', url: 'https://elsewhere.invalid' }), headers: searchWithKey }, searchEndpoint)
  await expect(413, { method: 'POST', body: ' '.repeat(4097), headers: searchWithKey }, searchEndpoint)
  assert.equal(logs.includes(credential), false)
  console.log(JSON.stringify({ relayNoCredentialStorage: true, fixedRoutes: true, searchScopeVerified: true, crossSiteHeld: true,
    missingKeyHeld: true, malformedBodyHeld: true, streamingHeld: true, oversizedBodyHeld: true }))
} catch (error) {
  console.error(logs)
  throw error
} finally {
  if (child.exitCode === null) {
    child.kill()
    await once(child, 'exit')
  }
}
