# Late renderer qualification

One stock release-mode Control UI build qualifies the renderer at `1786089a9342a54e95a0a313693e9cc37d254312`. The expected tree, base commit, dependency lock, PoI tree, 24 changed source blobs and bundle digests are in `source-scope.json`. The attached Git bundle preserves the original commit. `renderer.patch` is its independently hash-pinned review diff.

## Hosted run inputs

Place the files in `validation/late-renderer` of the dedicated qualification branch. Use `qualification.yml` as the workflow there. The existing `native-distribution` directory must be the exact prior `61e1e2f` reconstruction input, with the base bundle SHA-256 given in the scope file. Import the incremental bundle only after the canonical base is reconstructed.

On a disposable checkout with the pinned dependencies and browser already installed, the portable commands are:

```text
python -B import-candidate.py <disposable base checkout>
node qualify.mjs <disposable candidate checkout> 1786089a9342a54e95a0a313693e9cc37d254312 <new evidence directory> <existing browser cache>
```

The runner uses Node 24.22.3, the production UI entry `scripts/ui.js build`, Playwright 1.64.1 and Chromium Headless Shell revision 1248. It requires a fresh build path and checks the candidate files before and after the run. The one build produces a SHA-256 inventory. Each browser serves matching HTML and assets from a temporary loopback server. The runner rehashes the output after all four browser runs.

- **L28** exercises compact generated issue and pull labels, repository-qualified accessible names, authored links, files and trees, exact destinations, decorative marks, selection text, and image/code exclusions through a saved Chat transcript.
- **L30** exercises a first silent request, loader after a successful preview, cancellation, same-client and same-scope reconnect with advanced generation, rejection of the retired response, fresh visible success, and a subsequent enabled loader.
- **L32** checks distinct settled operation counts, outcomes, raw output, arguments and bounded diffs, then observes the live tool heading after a synthetic chat send.
- **L39** checks the active parent and child Pages group, unique destinations and exact plugin icons, independent child pins from an unrelated route, pointer drag reorder, and unpinning across five revision-bound preference writes.

The checks use the checked-in mock Gateway and synthetic data. The browser allows only loopback GET requests and rejects actual WebSockets. The Sidebar fixture serves one synthetic plugin at the exact same-origin path containing its verified module digest. The Chat tool fixture sends a single message on the synthetic wire. The fixtures use disposable data and qualify the bundled desktop renderer.
