import assert from "node:assert/strict";

export function embeddedBuildInfo(markup) {
  const matches = [...markup.matchAll(/<script[^>]*\bid="openclaw-control-ui-build-info"[^>]*>globalThis\.OPENCLAW_CONTROL_UI_BUILD_INFO=(.+?);<\/script>/gsu)];
  assert.equal(matches.length, 1, "The stock embedded Control UI build identity is required");
  return JSON.parse(matches[0][1]);
}
