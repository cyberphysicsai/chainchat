import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFile, cp, lstat, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BRIDGE_ASSET, MANIFEST_ASSET } from '../src/chainchat/skill/source-pin.ts'

const usage = 'node deploy/stage-site.mjs <clean cyphertempre.ai deployment checkout>'
assert.equal(process.argv.length, 3, usage)
const root = fileURLToPath(new URL('../', import.meta.url))
const staging = await realpath(process.argv[2])
const git = (...args) => execFileSync('git', ['-C', staging, ...args], { encoding: 'utf8' }).trim()
assert.equal(git('status', '--porcelain'), '', 'Use a clean deployment checkout.')
assert.match(git('remote', 'get-url', 'origin'), /github\.com[/:]cyberphysicsai\/cypher-tempre-genesis(?:\.git)?$/i)
const head = git('rev-parse', 'HEAD')
const dist = path.join(root, 'dist')
const html = await readFile(path.join(dist, 'index.html'), 'utf8')
assert.match(html, /<title>Cypher Tempre ChainChat<\/title>/)
await stat(path.join(dist, 'chainchat-skill', MANIFEST_ASSET))
await stat(path.join(dist, 'chainchat-skill', BRIDGE_ASSET))

const apache = path.join(staging, '.htaccess')
const sourceRules = await readFile(apache, 'utf8')
const retained = 'RewriteRule ^api(?:/|$) - [G,L,NC]'
const chatRules = 'RewriteRule ^$ /chat/ [R=302,L]\n  RewriteRule ^chat(?:/|$) - [L,NC]'
assert.equal(sourceRules.split(retained).length, 2, 'Cannot verify the existing retired API route.')
const updating = sourceRules.replaceAll('\r\n', '\n').includes(chatRules)
if (!updating) assert.doesNotMatch(sourceRules, /RewriteRule \^chat/)
const app = path.join(staging, 'chat')
if (updating) {
  assert.ok((await lstat(app)).isDirectory() && await realpath(app) === app, 'Check out the deployed app assets before updating.')
  const manifest = git('ls-tree', '-r', 'HEAD', '--', 'chat')
  assert.doesNotMatch(manifest, /^120000\b/m, 'The deployed app must use ordinary files.')
}
// Previous hashed assets keep open browser tabs working during a rollout.
await cp(dist, app, { recursive: true, force: updating, errorOnExist: !updating })
for (const file of ['.htaccess', '.gitattributes', 'provider.php', 'web-search.php']) {
  await copyFile(path.join(root, 'deploy', 'web', file), path.join(app, file))
}
const landing = path.join(staging, 'index.html')
if (!updating) {
  await copyFile(landing, path.join(staging, 'native.html'))
  await writeFile(landing, `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="refresh" content="0; url=/chat/">
  <title>Cypher Tempre ChainChat</title>
</head>
<body>
  <main><h1>Cypher Tempre ChainChat</h1><p><a href="/chat/">Open ChainChat</a></p>
  <p><a href="/audit/">Timechain auditor</a> · <a href="/native.html">Desktop editions</a></p></main>
</body>
</html>
`)
  await writeFile(apache, sourceRules.replace(retained, `${retained}\n  ${chatRules}`))
}
console.log(JSON.stringify({ previous: head, update: updating, app: '/chat/', desktop: '/native.html', audit: '/audit/' }))
