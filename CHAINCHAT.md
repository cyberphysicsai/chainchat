# Cypher Tempre ChainChat Web

ChainChat runs in a mobile or desktop browser. Start an agentic Timechain, connect your own model API, or import project files and give the agent a goal. It is based on the MIT-licensed [DeepSeek chat-demo](https://github.com/deepseek-ai/chat-demo/tree/cdf9617c5f265d58e0e1805635b2c10a3d41284d).

## How it works

- **New Timechain** creates a verified genesis ledger in the browser. A dedicated WebAssembly Python worker runs the unchanged, pinned [Proof of Interaction skill](https://github.com/cyberphysicsai/proof-of-interaction/tree/7fb41d7087aacc23e390441458e680d63c27d15a/skills/openclaw/proof-of-interaction). It verifies and recalls before generation, checks tool actions, and seals the answer before it appears in chat.
- **Connect a model** accepts OpenAI-compatible Chat Completions, OpenAI Responses, Anthropic Messages, and Gemini generateContent. Use your provider’s exact model ID. Direct connections depend on the provider’s browser CORS policy. OpenCode and Venice have an optional fixed-destination connection through the site. The API key lives in the current tab.
- **Projects** can import folders, individual files, and ZIPs. The agent can list, read, search and propose edits to files. You approve mutations. A QuickJS worker runs JavaScript or ECMAScript module tests in an isolated, bounded runtime. Export a ZIP to continue work in another environment.
- **Goals** are saved per agent. Enter `/goal <objective>`, `/goal status`, `/goal pause`, or `/goal resume`. The goal remains available after reload. Continue or pause from the goal card. Runs are foreground browser work and have a per-turn tool budget.

Projects, chat and Timechains are stored in browser IndexedDB. Clearing this site's browser data removes those copies. Use the project and Timechain export commands to keep copies outside the browser.

## Build and verify

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run type
pnpm run build
node --test src/chainchat/providers/providers.test.mjs src/chainchat/projects/projects.test.mjs src/chainchat/skill/engine.test.mjs
node test/browser.mjs
node test/provider-relay.mjs
```

The browser test uses Playwright's installed Chromium, or the executable at `CHAINCHAT_TEST_CHROMIUM`. It runs against an isolated local provider fixture and does not require credentials. The relay test needs PHP with cURL. Set `CHAINCHAT_TEST_PHP` to use a specific executable. Run `node deploy/stage-site.mjs /path/to/site-deploy-checkout` from the verified build to prepare the cyphertempre.ai deployment mirror. The existing desktop and auditor routes stay available.
