# Cypher Tempre ChainChat Web

ChainChat runs in a mobile or desktop browser. Start an agentic Timechain, connect your own model API, or import project files and give the agent a goal. It is based on the MIT-licensed [DeepSeek chat-demo](https://github.com/deepseek-ai/chat-demo/tree/cdf9617c5f265d58e0e1805635b2c10a3d41284d).

## How it works

- **New Timechain** creates a verified genesis ledger in the browser. A dedicated WebAssembly Python worker runs the pinned Proof of Interaction skill generated from [Cypher Tempre v3.30.08](https://github.com/cyberphysicsai/cypher-tempre-genesis/tree/73c5013f654979b26dc10bbec58d834d976f3c34/skills/openclaw/cypher-tempre-self-model). It verifies and recalls before generation, checks tool actions, and seals accepted replies. The browser gives the model and gate the same current capability facts. A draft that needs revision gets one rewrite and a fresh review.
- **Connect a model** accepts OpenAI-compatible Chat Completions, OpenAI Responses, Anthropic Messages, and Gemini generateContent. Use your provider’s exact model ID. Direct connections depend on the provider’s browser CORS policy. OpenCode and Venice have an optional fixed-destination connection through the site. The API key lives in the current tab.
- **Projects** can import folders, individual files, and ZIPs. The agent can list, read, search and propose edits to files. You approve mutations. An isolated QuickJS worker runs JavaScript and TypeScript tests with same-project module imports. It transpiles TypeScript without type checking. A sealed checkpoint can retain approved edits when a turn reaches its tool budget. Export a ZIP to continue work in another environment.
- **Goals** are saved per agent. Enter `/goal <objective>`, `/goal status`, `/goal pause`, or `/goal resume`. A goal can run up to three sealed turns per activation while the tab is visible. It continues after a changed progress report supported by a project edit or a passing project test. The goal card lets you continue or pause after reload.
- **Abilities** send the same Proof of Interaction prompts as the desktop shortcuts through a normal chat turn and preserve your draft. The agent works with the evidence and tools available in its current environment. Choose Dark mode, Light mode, or Matrix and Cyber, Typewriter, or Clarity directly in the header.

Projects, chat and Timechains are stored in browser IndexedDB. Clearing this site's browser data removes those copies. Use the project and Timechain export commands to keep copies outside the browser.

## Build and verify

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run type
pnpm run build
node --test src/chainchat/providers/providers.test.mjs src/chainchat/projects/projects.test.mjs src/chainchat/skill/engine.test.mjs
node --test src/chainchat/agent.test.mjs
node test/browser.mjs
node test/provider-relay.mjs
```

To update the pinned skill, run `node deploy/bundle-skill.mjs /path/to/proof-of-interaction REVISION` against a verified commit of the generated runtime. Rebuild and run the browser test after regenerating the pin.

The browser test uses Playwright's installed Chromium, or the executable at `CHAINCHAT_TEST_CHROMIUM`. Set `CHAINCHAT_TEST_BROWSER=webkit` to use Playwright WebKit. Tests run against an isolated local provider fixture and require no credentials. The relay test needs PHP with cURL. Set `CHAINCHAT_TEST_PHP` to use a specific executable. Run `node deploy/stage-site.mjs /path/to/site-deploy-checkout` from the verified build to prepare the cyphertempre.ai deployment mirror. Check the hosted routes with `node test/live-site.mjs /path/to/deployment-checkout --http-only`. The existing desktop and auditor routes stay available.

For an authenticated smoke test of the production OpenCode Go route, run `node test/live-byok.mjs /path/to/deployment-checkout` in an interactive terminal and enter a test key when the program requests it. The program reads the key from stdin without echo, uses an isolated browser and project, and limits upstream requests.
