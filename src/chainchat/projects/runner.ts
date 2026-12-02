import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSHandle,
} from 'quickjs-emscripten-core'
import { projectFilePath } from './workspace.js'

const FILE_EXTENSIONS = /\.(?:js|mjs)$/i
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

function resolveModule(base: string, requested: string): string {
  if (!requested.startsWith('./') && !requested.startsWith('../')) {
    throw new Error('Use a relative JavaScript import from this project.')
  }
  const parts = base.split('/').slice(0, -1)
  for (const part of requested.split('/')) {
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
  const path = projectFilePath(parts.join('/'))
  if (!FILE_EXTENSIONS.test(path)) {
    throw new Error('Import an existing .js or .mjs project file.')
  }
  return path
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
    return 'The JavaScript test threw an exception.'
  } finally {
    handle.dispose()
  }
}

export type TestResult = { path: string; ok: boolean; output: string[]; error?: string }

export async function executeProjectTests(
  files: Record<string, string>,
  path: string
): Promise<TestResult> {
  const wasm = await newQuickJSWASMModuleFromVariant(import('@jitl/quickjs-wasmfile-release-sync'))
  using runtime = wasm.newRuntime()
  const deadline = performance.now() + 2000
  runtime.setMemoryLimit(12 * 1024 * 1024)
  runtime.setMaxStackSize(384 * 1024)
  runtime.setInterruptHandler(() => performance.now() >= deadline)
  runtime.setModuleLoader(
    (name) =>
      Object.hasOwn(files, name)
        ? files[name]
        : { error: new Error('The imported JavaScript file does not exist.') },
    (base, name) => {
      try {
        return resolveModule(base, name)
      } catch (error) {
        return { error: error instanceof Error ? error : new Error('Invalid project import.') }
      }
    }
  )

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

  const evaluated = context.evalCode(files[path], path, { type: 'module' })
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
