import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { embeddedBuildInfo } from './embedded-build-info.mjs';

export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const sourcePin = '2dfbcf23b38307041798cffba634f629fd7076c0';
const treePin = 'cd15400517c3fac6915caae1f3f31a63c492909e';

const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
  '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.webp': 'image/webp',
};

export async function settingsFixture(scenario) {
  assert.equal(process.argv.length, 5);
  assert.ok(['settings-rejection', 'settings-raw'].includes(scenario));
  const [source, manifestPath, scratch] = await Promise.all([
    process.argv[2], process.argv[3], process.cwd(),
  ].map(filename => fs.realpath(filename)));
  assert.match(path.basename(scratch), /^cc-ui-[a-f0-9-]{36}$/u);
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR']) {
    assert.equal(process.env[key], scratch);
  }
  const ui = await fs.realpath(path.join(source, 'dist', 'control-ui'));
  assert.equal(ui, path.join(source, 'dist', 'control-ui'));
  const manifestBytes = await fs.readFile(manifestPath);
  const manifestSha256 = sha(manifestBytes);
  assert.equal(manifestSha256, process.argv[4]);
  const manifest = JSON.parse(manifestBytes);
  assert.equal(process.env.GIT_COMMIT, sourcePin);
  assert.equal(manifest.source, sourcePin);
  assert.equal(manifest.tree, treePin);
  async function verifiedAsset(name) {
    assert.match(name, /^[a-zA-Z0-9._/-]+$/u);
    assert.ok(!name.split('/').some(part => !part || part === '.' || part === '..'));
    const expected = manifest.files['control-ui/' + name];
    assert.match(expected, /^[a-f0-9]{64}$/u);
    const filename = await fs.realpath(path.join(ui, name));
    assert.equal(path.relative(ui, filename).split(path.sep).join('/'), name);
    const bytes = await fs.readFile(filename);
    assert.equal(sha(bytes), expected, name);
    return bytes;
  }
  const markup = (await verifiedAsset('index.html')).toString('utf8');
  const build = embeddedBuildInfo(markup);
  assert.equal(build.buildId, manifest.buildId);
  assert.equal(build.commit, manifest.source);
  const entry = [...markup.matchAll(/\bsrc="(?:\.\/|\/)?(assets\/index-[\w-]+\.js)"/gu)].map(match => match[1]);
  assert.equal(entry.length, 1, 'The stock entry chunk is required');
  const names = Object.keys(manifest.files).map(name => name.slice('control-ui/'.length));
  const configRoute = [];
  for (const name of names.filter(value => /^assets\/config-page-[\w-]+\.js$/u.test(value))) {
    const implementation = (await verifiedAsset(name)).toString('utf8');
    if (/\bexport\s*\{[^}]*\bConfigRoute\b/u.test(implementation)) configRoute.push(name);
  }
  assert.equal(configRoute.length, 1, 'The stock ConfigRoute module is required');
  const draftModel = names.filter(name => /^assets\/config-draft-model-[\w-]+\.js$/u.test(name));
  assert.equal(draftModel.length, 1, 'The stock config draft-model module is required');
  const required = ['index.html', ...entry, ...configRoute, ...draftModel];
  for (const name of required) await verifiedAsset(name);

  const generated = fileURLToPath(new URL(`./${scenario}-wire.mjs`, import.meta.url));
  const tsx = pathToFileURL(path.join(source, 'scripts', 'tsx.mjs')).href;
  const { stdout } = await promisify(execFile)(process.execPath,
    ['--max-old-space-size=192', '--import', tsx, generated, source, build.buildId],
    { cwd: scratch, windowsHide: true, timeout: 25_000, maxBuffer: 1024 * 1024 });
  const wire = JSON.parse(stdout);
  assert.equal(wire.bootstrap.serverBuildId, build.buildId);
  const { serverBuildId: _runtimeBuildId, ...reconnectBootstrap } = wire.bootstrap;
  const bootstrap = scenario === 'settings-raw' ? reconnectBootstrap : wire.bootstrap;
  assert.equal(wire.pathname, '/settings/advanced');

  const assets = new Set();
  const blocked = [];
  const missingAssets = new Set();
  const errors = [];
  let origin;
  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, origin);
      if (request.headers.host !== new URL(origin).host || url.origin !== origin || request.method !== 'GET') {
        blocked.push('unexpected HTTP origin or method');
        response.writeHead(403).end();
        return;
      }
      const candidate = url.pathname.replace(/^\/settings\/(assets|fonts|provider-icons|cloud-provider-icons)\//u, '/$1/');
      if (['/control-ui-config.json', '/__openclaw__/control-ui-config.json', '/settings/control-ui-config.json'].includes(candidate)) {
        response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        response.end(JSON.stringify(bootstrap));
        return;
      }
      // The stock socket tests the same-origin Gateway after a reconnect.
      if (candidate === '/healthz') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ ok: true }));
        return;
      }
      const name = url.pathname === wire.pathname ? 'index.html' : candidate.slice(1);
      if (!Object.hasOwn(manifest.files, 'control-ui/' + name)) {
        missingAssets.add(url.pathname);
        response.writeHead(404).end();
        return;
      }
      const bytes = await verifiedAsset(name);
      assets.add(name);
      response.writeHead(200, { 'Content-Type': mime[path.extname(name)] ?? 'application/octet-stream',
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      response.end(bytes);
    } catch {
      errors.push('asset server failed');
      response.writeHead(500).end();
    }
  });
  server.on('upgrade', (_request, socket) => {
    blocked.push('unexpected real WebSocket upgrade');
    socket.destroy();
  });

  const requireUi = createRequire(path.join(source, 'ui', 'package.json'));
  const packagePath = createRequire(requireUi.resolve('playwright/package.json')).resolve('playwright-core/package.json');
  assert.equal(JSON.parse(await fs.readFile(packagePath)).version, '1.64.1');
  const playwright = path.dirname(packagePath);
  const browserRegistry = await fs.readFile(path.join(playwright, 'browsers.json'));
  const browserPin = JSON.parse(browserRegistry).browsers.find(browser => browser.name === 'chromium-headless-shell');
  assert.equal(browserPin?.revision, '1248');
  assert.equal(browserPin?.browserVersion, '156.0.8078.4');
  const { chromium } = await import(pathToFileURL(path.join(playwright, 'index.mjs')).href);

  let browser;
  async function close() {
    try { await browser?.close(); } finally {
      if (server.listening) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
    }
  }
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    assert.equal(server.address().address, '127.0.0.1');
    origin = 'http://127.0.0.1:' + server.address().port;
    browser = await chromium.launch({ headless: true, timeout: 15_000,
      args: ['--disable-background-networking', '--disable-component-update', '--no-first-run', '--disable-sync',
        '--no-default-browser-check', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    assert.equal(browser.version(), browserPin.browserVersion);
    const context = await browser.newContext({ viewport: { width: 1260, height: 880 }, locale: 'en-US',
      timezoneId: 'UTC', reducedMotion: 'reduce', serviceWorkers: 'block', acceptDownloads: false });
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === origin && route.request().method() === 'GET') return route.continue();
      blocked.push('unexpected browser HTTP origin or method');
      return route.abort();
    });
    await context.routeWebSocket('**/*', socket => {
      blocked.push('unexpected browser network WebSocket');
      return socket.close({ code: 1008, reason: 'In-browser synthetic wire only' });
    });
    await context.addInitScript({ content: wire.initScript });
    async function openSettings(search = '') {
      assert.ok(search === '' || search === '?section=logging');
      const page = await context.newPage();
      page.on('pageerror', () => errors.push('browser page error'));
      page.setDefaultTimeout(10_000);
      const response = await page.goto(origin + wire.pathname + search, { timeout: 14_000 });
      assert.ok(response?.ok());
      assert.equal(sha(await response.body()), manifest.files['control-ui/index.html']);
      await page.waitForFunction(() => window.openclawControlUiE2eGateway?.findRequests('config.get').length > 0);
      return page;
    }
    console.log(JSON.stringify({ scenario, source: manifest.source, manifestSha256, chromiumVersion: browser.version(),
      chromiumRevision: browserPin.revision, chromiumRegistrySha256: sha(browserRegistry) }));
    return { openSettings, assets, blocked, missingAssets, errors, wire, manifest, manifestSha256, required, close };
  } catch (error) {
    await close();
    throw error;
  }
}
