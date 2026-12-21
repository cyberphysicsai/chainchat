import type { EngineInput, EngineOutput, EngineReply } from './types.js'
import { BRIDGE_ASSET, MANIFEST_ASSET, SKILL_COMMIT, SKILL_DIGEST, SKILL_FILE_COUNT, SKILL_TREE, SKILL_VERSION } from './source-pin.js'

const SKILL_ROOT = '/chainchat-skill'

type Message = { id: number; assets: string; request: EngineInput }
type LocalWorker = {
  location: Location
  postMessage(reply: EngineReply): void
  onmessage: ((event: MessageEvent<Message>) => void) | null
}
type SourceFile = { path: string; sha256: string; base64: string }
type SkillManifest = { commit: string; tree: string; version: string; files: SourceFile[] }
type PythonHandle = ((request: string) => string) & { destroy(): void }
type PythonRuntime = {
  FS: { mkdirTree(path: string): void; writeFile(path: string, bytes: Uint8Array): void }
  globals: { get(name: string): PythonHandle }
  runPython(source: string): unknown
}
type RuntimeModule = {
  loadPyodide(options: {
    indexURL: string
    stdout: (text: string) => void
    stderr: (text: string) => void
  }): Promise<PythonRuntime>
}

const scope = self as unknown as LocalWorker
let engine: Promise<PythonHandle> | undefined
let queue = Promise.resolve()

async function fetchAsset(base: URL, name: string) {
  const response = await fetch(new URL(name, base), {
    credentials: 'omit',
    redirect: 'error',
  })
  if (!response.ok) throw new Error('A local Timechain runtime file is unavailable.')
  return response
}

async function digest(bytes: ArrayBuffer) {
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, '0')).join('')
}

async function loadEngine(assets: string) {
  const base = new URL(assets)
  if (base.origin !== scope.location.origin || !base.pathname.endsWith('/chainchat-skill/')) {
    throw new Error('The local Timechain runtime must load from the app.')
  }
  const indexURL = new URL('pyodide/', base).href
  const moduleUrl = new URL('pyodide.mjs', indexURL).href
  const [manifestResponse, bridgeResponse, python] = await Promise.all([
    fetchAsset(base, MANIFEST_ASSET),
    fetchAsset(base, BRIDGE_ASSET),
    (import(/* webpackIgnore: true */ moduleUrl) as Promise<RuntimeModule>).then((runtimeModule) =>
      runtimeModule.loadPyodide({ indexURL, stdout: () => {}, stderr: () => {} }),
    ),
  ])
  const [source, bridge] = await Promise.all([
    manifestResponse.arrayBuffer(),
    bridgeResponse.text(),
  ])
  if (await digest(source) !== SKILL_DIGEST) throw new Error('The bundled skill did not match its published identity.')
  const manifest = JSON.parse(new TextDecoder().decode(source)) as SkillManifest
  if (manifest.commit !== SKILL_COMMIT || manifest.tree !== SKILL_TREE ||
    manifest.version !== SKILL_VERSION || manifest.files.length !== SKILL_FILE_COUNT) {
    throw new Error('The bundled skill does not match the published source tree.')
  }
  const verifiedFiles = await Promise.all(
    manifest.files.map(async (file) => {
      const components = file.path.split('/')
      if (components.some((part) => !/^[A-Za-z0-9_.+-]+$/.test(part) || part === '.' || part === '..')) {
        throw new Error('The bundled skill has an invalid file path.')
      }
      const bytes = Uint8Array.from(atob(file.base64), (char) => char.charCodeAt(0))
      if (await digest(bytes.buffer) !== file.sha256) throw new Error('A bundled skill file failed verification.')
      return { destination: `${SKILL_ROOT}/${file.path}`, bytes }
    }),
  )
  for (const { destination, bytes } of verifiedFiles) {
    python.FS.mkdirTree(destination.slice(0, destination.lastIndexOf('/')))
    python.FS.writeFile(destination, bytes)
  }
  python.runPython(bridge)
  return python.globals.get('chainchat_handle')
}

async function serve({ id, assets, request }: Message) {
  try {
    engine ??= loadEngine(assets).catch((error: unknown) => {
      engine = undefined
      throw error
    })
    const run = await engine
    const response = JSON.parse(run(JSON.stringify(request))) as { result: EngineOutput } | { error: string }
    scope.postMessage({ ...response, id })
  } catch {
    // Python errors can contain chain paths or text. Only adapter-defined messages leave the worker.
    scope.postMessage({ id, error: 'The local Proof of Interaction runtime could not start or complete this operation.' })
  }
}

scope.onmessage = (event) => {
  queue = queue.then(() => serve(event.data))
}
