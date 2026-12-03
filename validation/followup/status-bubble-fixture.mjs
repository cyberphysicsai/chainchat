import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

export const sha = bytes => createHash('sha256').update(bytes).digest('hex');

export function embeddedBuildInfo(markup) {
  const matches = [...markup.matchAll(/<script[^>]*\bid="openclaw-control-ui-build-info"[^>]*>globalThis\.OPENCLAW_CONTROL_UI_BUILD_INFO=(.+?);<\/script>/gsu)];
  assert.equal(matches.length, 1, 'The stock embedded Control UI build identity is required');
  return JSON.parse(matches[0][1]);
}

const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
  '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.webp': 'image/webp',
};

export async function statusBubbleFixture() {
  const scenario = 'preview-native-status';
  assert.equal(process.argv.length, 5);
  assert.equal(process.platform, 'linux');
  assert.equal(process.env.CHAINCHAT_OWNED_XVFB, '1');
  assert.match(process.env.DISPLAY ?? '', /^:\d+(?:\.0)?$/u);
  const [source, manifestPath, scratch] = await Promise.all([
    process.argv[2], process.argv[3], process.cwd(),
  ].map(filename => fs.realpath(filename)));
  assert.match(path.basename(scratch), /^cc-ui-[a-f0-9-]{36}$/u);
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR']) {
    assert.equal(process.env[key], scratch);
  }
  const xvfbRoot = await fs.realpath(process.env.CHAINCHAT_XVFB_ROOT);
  const xauthority = await fs.realpath(process.env.XAUTHORITY);
  assert.match(path.basename(xvfbRoot), /^cc-status-display-[A-Za-z0-9_-]+$/u);
  assert.ok(!path.relative(xvfbRoot, xauthority).startsWith('..'));
  assert.ok((await fs.lstat(xauthority)).isFile());
  const profile = path.join(scratch, 'headed-chromium-profile');
  await fs.mkdir(profile, { mode: 0o700 });
  assert.equal(await fs.realpath(profile), profile);
  const ui = await fs.realpath(path.join(source, 'dist', 'control-ui'));
  assert.equal(ui, path.join(source, 'dist', 'control-ui'));
  const manifestBytes = await fs.readFile(manifestPath);
  const manifestSha256 = sha(manifestBytes);
  assert.equal(manifestSha256, process.argv[4]);
  const manifest = JSON.parse(manifestBytes);
  assert.equal(process.env.GIT_COMMIT, 'c8fb7d547db1af6a2669e4ff816e52f1915c64d6');
  assert.equal(manifest.source, process.env.GIT_COMMIT);
  assert.equal(manifest.tree, '288a28ae4aac5d093adfe2c16b6ad4350f6774e2');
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
  const owners = [/^assets\/markdown-runtime-[\w-]+\.js$/u, /^assets\/link-reader-hovercard-[\w-]+\.js$/u];
  const required = ['index.html', ...entry, ...owners.map(pattern => {
    const matches = names.filter(name => pattern.test(name));
    assert.equal(matches.length, 1, pattern.source);
    return matches[0];
  })];
  for (const name of required) await verifiedAsset(name);

  const generated = fileURLToPath(new URL('./preview-scope-wire.mjs', import.meta.url));
  const tsx = pathToFileURL(path.join(source, 'scripts', 'tsx.mjs')).href;
  const { stdout } = await promisify(execFile)(process.execPath,
    ['--max-old-space-size=192', '--import', tsx, generated, source, build.buildId],
    { cwd: scratch, windowsHide: true, timeout: 25_000, maxBuffer: 1024 * 1024 });
  const wire = JSON.parse(stdout);
  assert.equal(wire.bootstrap.serverBuildId, build.buildId);
  assert.ok(wire.paths.length > 0 && wire.paths.every(route => route.startsWith('/chat/')));
  const appRoutes = new Set([...wire.paths, '/activity']);
  const relativeMetadata = new Map([...appRoutes].flatMap(route =>
    ['manifest.webmanifest', 'favicon.svg', 'favicon.ico', 'apple-touch-icon.png']
      .map(name => [path.posix.join(path.posix.dirname(route), name), name])));
  const { serverBuildId: _runtimeBuildId, ...bootstrap } = wire.bootstrap;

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
      const candidate = url.pathname.replace(/^.*\/(assets|fonts|provider-icons|cloud-provider-icons)\//u, '/$1/');
      if (candidate.endsWith('/control-ui-config.json')) {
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
      const name = appRoutes.has(url.pathname) ? 'index.html' :
        (relativeMetadata.get(url.pathname) ?? candidate.slice(1));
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
  const browserPin = JSON.parse(browserRegistry).browsers.find(browser => browser.name === 'chromium');
  assert.equal(browserPin?.revision, '1248');
  assert.equal(browserPin?.browserVersion, '156.0.8078.4');
  const { chromium } = await import(pathToFileURL(path.join(playwright, 'index.mjs')).href);
  const browserCache = await fs.realpath(process.env.PLAYWRIGHT_BROWSERS_PATH);
  const executable = await fs.realpath(chromium.executablePath());
  const releaseExecutable = path.relative(browserCache, executable);
  assert.match(releaseExecutable, /^chromium-1248\/chrome-linux(?:64)?\/chrome$/u);
  const digest = createHash('sha256');
  for await (const bytes of createReadStream(executable)) digest.update(bytes);
  const executableSha256 = digest.digest('hex');

  let context;
  async function close() {
    try { await context?.close(); } finally {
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
    context = await chromium.launchPersistentContext(profile, { executablePath: executable, headless: false,
      timeout: 15_000, viewport: null, locale: 'en-US', timezoneId: 'UTC', reducedMotion: 'reduce',
      serviceWorkers: 'block', acceptDownloads: false,
      args: ['--disable-background-networking', '--disable-component-update', '--no-first-run', '--disable-sync',
        '--no-default-browser-check', '--no-proxy-server', '--dns-prefetch-disable',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-gpu',
        '--ozone-platform=x11', '--window-position=0,0', '--window-size=1440,1000', '--force-device-scale-factor=1',
        '--enable-ui-devtools=0'] });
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
    assert.equal(context.pages().length, 1);
    const page = context.pages()[0];
    assert.equal(page.url(), 'about:blank');
    const cdp = await context.newCDPSession(page);
    const version = await cdp.send('Browser.getVersion');
    assert.equal(version.product, 'Chrome/' + browserPin.browserVersion);
    page.on('pageerror', () => errors.push('browser page error'));
    page.setDefaultTimeout(10_000);
    console.log(JSON.stringify({ scenario, source: manifest.source, manifestSha256, chromiumVersion: browserPin.browserVersion,
      chromiumRevision: browserPin.revision, chromiumRegistrySha256: sha(browserRegistry), executableSha256 }));
    return { origin, profile, page, cdp, assets, blocked, missingAssets, errors, wire, manifest, manifestSha256, required, close };
  } catch (error) {
    await close();
    throw error;
  }
}
