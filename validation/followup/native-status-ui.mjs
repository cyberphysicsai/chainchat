import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

export async function openNativeStatus(profile) {
  const portFile = path.join(profile, 'UIDevToolsActivePort');
  let port;
  const expiry = Date.now() + 4000;
  while (Date.now() < expiry) {
    try {
      assert.equal(await fs.realpath(portFile), portFile);
      const info = await fs.lstat(portFile);
      assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= 8);
      const portText = (await fs.readFile(portFile, 'utf8')).trim();
      assert.match(portText, /^\d{1,5}$/u);
      port = Number(portText);
      assert.ok(port > 1023 && port <= 65535);
      break;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      await delay(80);
    }
  }
  if (!port) return null;
  const socket = new WebSocket(`ws://127.0.0.1:${port}/0`);
  const opened = Promise.withResolvers();
  const timeout = setTimeout(() => opened.reject(new Error('Native UI socket did not open')), 3000);
  socket.addEventListener('open', opened.resolve, { once: true });
  socket.addEventListener('error', () => opened.reject(new Error('Native UI socket was refused')), { once: true });
  try {
    await opened.promise;
  } catch {
    socket.close();
    return null;
  } finally {
    clearTimeout(timeout);
  }
  let id = 0;
  function read(method, params = {}) {
    assert.ok(['DOM.getDocument', 'CSS.getMatchedStylesForNode'].includes(method));
    const requestId = ++id;
    const result = Promise.withResolvers();
    const reply = ({ data }) => {
      const message = JSON.parse(data);
      if (message.id !== requestId) return;
      if (message.error) result.reject(new Error('Native UI read was refused'));
      else result.resolve(message.result);
    };
    const timer = setTimeout(() => result.reject(new Error('Native UI read timed out')), 2500);
    socket.addEventListener('message', reply);
    socket.send(JSON.stringify({ id: requestId, method, params }));
    return result.promise.finally(() => {
      clearTimeout(timer);
      socket.removeEventListener('message', reply);
    });
  }
  return {
    async status() {
      const { root } = await read('DOM.getDocument');
      const views = [];
      function visit(node, underStatusBubble) {
        const attributes = node.attributes ?? [];
        const named = name => {
          const index = attributes.findIndex((entry, i) => i % 2 === 0 && entry === name);
          return index < 0 ? undefined : attributes[index + 1];
        };
        const inBubble = underStatusBubble || (node.nodeName === 'Widget' && named('name') === 'StatusBubble');
        if (inBubble && node.nodeName === 'View' && named('class') === 'StatusView') views.push(node.nodeId);
        for (const child of node.children ?? []) visit(child, inBubble);
      }
      if (root) visit(root, false);
      assert.ok(views.length <= 1, 'Only one native StatusBubble may be visible in this fixture');
      if (views.length === 0) return null;
      const data = await read('CSS.getMatchedStylesForNode', { nodeId: views[0] });
      const properties = data.matchedCSSRules.flatMap(rule => rule.rule.style.cssProperties);
      return { text: properties.find(property => property.name === 'Text')?.value,
        state: properties.find(property => property.name === 'State')?.value };
    },
    close() { socket.close(); },
  };
}

export async function pollNative(read, matches, wait = 4500) {
  const expiry = Date.now() + wait;
  do {
    const state = await read();
    if (matches(state)) return state;
    await delay(90);
  } while (Date.now() < expiry);
  return null;
}

export async function statusPixelProbe(cdp) {
  assert.equal(process.env.CHAINCHAT_STATUS_CAPTURE, '1', 'The Xvfb-only pixel fallback must be explicitly enabled');
  const { bounds } = await cdp.send('Browser.getWindowForTarget');
  const { left, top, width, height } = bounds;
  assert.ok([left, top, width, height].every(Number.isInteger));
  assert.ok(left >= 0 && top >= 0 && width >= 1000 && height >= 750 && left + width <= 1600 && top + height <= 1100);
  const cropWidth = 550;
  const cropHeight = 50;
  const length = cropWidth * cropHeight * 3;
  return async () => {
    const image = await promisify(execFile)('/usr/bin/import', [
      '-window', 'root', '-crop', `${cropWidth}x${cropHeight}+${left}+${top + height - cropHeight}`,
      '+repage', '-depth', '8', 'rgb:-',
    ], { encoding: null, maxBuffer: length + 4096, timeout: 4000, env: {
      DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY, HOME: process.cwd(), LANG: 'C',
    } });
    assert.equal(image.stdout.length, length);
    return image.stdout;
  };
}

export function pixelDifference(baseline, hovered) {
  assert.equal(baseline.length, hovered.length);
  const changed = new Map();
  for (let i = 0; i < baseline.length; i += 3) {
    const difference = Math.max(...[0, 1, 2].map(offset => Math.abs(baseline[i + offset] - hovered[i + offset])));
    if (difference >= 12) changed.set(i, hovered.readUIntBE(i, 3));
  }
  return changed;
}

export function comparePixels(before, after) {
  const union = new Set([...before.keys(), ...after.keys()]);
  let common = 0;
  for (const pixel of union) if (before.get(pixel) === after.get(pixel)) common++;
  return union.size ? common / union.size : 0;
}
