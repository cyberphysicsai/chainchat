import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSHandle,
} from 'quickjs-emscripten-core'
import { PROJECT_LIMITS, projectFilePath, projectModuleLanguage, textSize } from './workspace.js'

const BOOTSTRAP = `
  globalThis.console = Object.freeze({
    log: (...values) => emitTestLine(values.map((value) => String(value)).join(' ')),
    warn: (...values) => emitTestLine(values.map((value) => String(value)).join(' ')),
    error: (...values) => emitTestLine(values.map((value) => String(value)).join(' ')),
  });
  globalThis.assert = (condition, message = 'Assertion failed') => {
    if (!condition) throw new Error(message);
  };
`

function resolveModule(files: Record<string, string>, base: string, requested: string): string {
  const directoryImport = requested === '.' || requested === '..' || requested.endsWith('/')
  if (
    requested !== '.' &&
    requested !== '..' &&
    !requested.startsWith('./') &&
    !requested.startsWith('../')
  ) {
    throw new Error('Use a relative project import.')
  }
  const parts = base.split('/').slice(0, -1)
  for (const part of requested.replace(/\/$/, '').split('/')) {
    if (part === '.') {
      continue
    }
    if (part === '..') {
      if (!parts.length) {
        throw new Error('An import cannot go outside the project.')
      }
      parts.pop()
    } else {
      parts.push(part)
    }
  }
  const target = parts.length ? projectFilePath(parts.join('/')) : ''
  if (!directoryImport && projectModuleLanguage(target)) {
    if (Object.hasOwn(files, target)) return target
    // TypeScript projects using Node resolution often spell these imports with the emitted extension.
    const source = target.replace(/\.mjs$/i, '.mts').replace(/\.js$/i, '.ts')
    if (source !== target && Object.hasOwn(files, source)) return projectFilePath(source)
  } else {
    const extensions =
      projectModuleLanguage(base) === 'TypeScript'
        ? ['.ts', '.mts', '.js', '.mjs']
        : ['.js', '.mjs', '.ts', '.mts']
    const folderIndex = target ? target + '/index' : 'index'
    for (const stem of target && !directoryImport ? [target, folderIndex] : [folderIndex]) {
      for (const extension of extensions) {
        const candidate = stem + extension
        if (Object.hasOwn(files, candidate) && projectModuleLanguage(candidate)) {
          return projectFilePath(candidate)
        }
      }
    }
  }
  throw new Error('The relative JavaScript or TypeScript module does not exist in this project.')
}

function guestError(context: QuickJSContext, handle: QuickJSHandle): string {
  try {
    if (context.typeof(handle) === 'string') {
      return context.getString(handle).slice(0, 700)
    }
    if (context.typeof(handle) === 'object') {
      using message = context.getProp(handle, 'message')
      if (context.typeof(message) === 'string') {
        return context.getString(message).slice(0, 700)
      }
    }
    return 'The project test threw an exception.'
  } finally {
    handle.dispose()
  }
}

export type TestResult = { path: string; ok: boolean; output: string[]; error?: string }

export async function executeProjectTests(
  files: Record<string, string>,
  path: string
): Promise<TestResult> {
  const transform = Object.keys(files).some((name) => projectModuleLanguage(name) === 'TypeScript')
    ? (await import('sucrase')).transform
    : undefined
  const compiled = new Map<string, string>()
  let emittedBytes = 0
  function loadModule(name: string) {
    const saved = compiled.get(name)
    if (saved !== undefined) return saved
    const language = projectModuleLanguage(name)
    if (!Object.hasOwn(files, name) || !language) {
      return { error: new Error('The imported project module does not exist.') }
    }
    let code = files[name]
    if (language === 'TypeScript') {
      try {
        if (!transform) throw new Error('The TypeScript transformer is unavailable.')
        code = transform(code, { transforms: ['typescript'], disableESTransforms: true }).code
      } catch {
        return { error: new Error('TypeScript syntax could not be transformed in ' + name + '.') }
      }
    }
    emittedBytes += textSize(code)
    if (emittedBytes > PROJECT_LIMITS.testSourceBytes) {
      return { error: new Error('The compiled project tests exceed the 4 MiB code limit.') }
    }
    compiled.set(name, code)
    return code
  }

  const entry = loadModule(path)
  if (typeof entry !== 'string') return { path, ok: false, output: [], error: entry.error.message }
  const wasm = await newQuickJSWASMModuleFromVariant(import('@jitl/quickjs-wasmfile-release-sync'))
  using runtime = wasm.newRuntime()
  const deadline = performance.now() + 2000
  runtime.setMemoryLimit(12 * 1024 * 1024)
  runtime.setMaxStackSize(384 * 1024)
  runtime.setInterruptHandler(() => performance.now() >= deadline)
  runtime.setModuleLoader(loadModule, (base, name) => {
    try {
      return resolveModule(files, base, name)
    } catch (error) {
      return { error: error instanceof Error ? error : new Error('Invalid project import.') }
    }
  })

  using context = runtime.newContext()
  const output: string[] = []
  let outputSize = 0
  const finish = (error?: string): TestResult =>
    error === undefined ? { path, ok: true, output } : { path, ok: false, output, error }
  using log = context.newFunction('emitTestLine', (line) => {
    if (outputSize >= 7000 || output.length >= 100 || context.typeof(line) !== 'string') {
      return
    }
    const value = context.getString(line).slice(0, Math.min(600, 7000 - outputSize))
    output.push(value)
    outputSize += value.length
  })
  context.setProp(context.global, 'emitTestLine', log)
  const initialized = context.evalCode(BOOTSTRAP, 'chainchat-test.js')
  if (initialized.error) {
    return finish(guestError(context, initialized.error))
  }
  initialized.value.dispose()

  const evaluated = context.evalCode(entry, path, { type: 'module' })
  if (evaluated.error) {
    return finish(guestError(context, evaluated.error))
  }
  using result = evaluated.value
  const jobs = runtime.executePendingJobs(512)
  if (jobs.error) {
    return finish(guestError(context, jobs.error))
  }
  if (jobs.value >= 512 || performance.now() >= deadline) {
    return finish('The test reached the execution limit.')
  }
  const state = context.getPromiseState(result)
  if (state.type === 'pending') {
    return finish('A test promise did not settle.')
  }
  if (state.type === 'rejected') {
    return finish(guestError(context, state.error))
  }
  if (!state.notAPromise) {
    state.value.dispose()
  }
  return finish()
}
