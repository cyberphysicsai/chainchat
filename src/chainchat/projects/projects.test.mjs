import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { strToU8, zipSync } from 'fflate'

// The browser bundler maps .js import specifiers to their TypeScript sources.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (
        error.code !== 'ERR_MODULE_NOT_FOUND' ||
        !specifier.startsWith('.') ||
        !specifier.endsWith('.js')
      ) {
        throw error
      }
      return nextResolve(specifier.slice(0, -3) + '.ts', context)
    }
  },
})

const {
  applyProjectChange,
  emptyProject,
  exportProject,
  fileEntries,
  importProjectFiles,
  normalizeProject,
  prepareProjectTool,
  runProjectTests,
} = await import('./index.ts')
const { executeProjectTests } = await import('./runner.ts')

const result = (snapshot, name, input) =>
  JSON.parse(prepareProjectTool(snapshot, name, input).output)
const project = (files) => normalizeProject({ version: 1, files })

test('project paths are scoped and preserve a portable one-file identity', () => {
  for (const name of [
    '../parent',
    '/absolute',
    'C:/absolute',
    'x\\outside.js',
    'src/../script.js',
    'aux.js',
    'src/path.',
  ]) {
    assert.throws(() => project({ [name]: 'blocked' }))
  }
  assert.throws(
    () => project({ 'Home.js': 'first', 'home.js': 'replaces on Windows' }),
    /same name/
  )
  assert.throws(() => project({ module: 'file', 'MODULE/child.js': 'directory' }), /folder name/)
  assert.throws(() => project({ '.env.local': 'credential' }), /excluded/)
  assert.ok(Object.hasOwn(project({ '.env.example': 'EXAMPLE=' }).files, '.env.example'))
  assert.equal(project({ ['__proto__']: 'ordinary file' }).files.__proto__, 'ordinary file')
})

test('project file changes stay staged until approved and respect concurrent edits', () => {
  const before = project({ 'src/main.js': 'export let total = 2\n' })
  const path = 'src/main.js'
  const pending = prepareProjectTool(before, 'project_edit', {
    path,
    oldText: 'total = 2',
    newText: 'total = 7',
  })
  assert.equal(before.files[path], 'export let total = 2\n')
  const updated = applyProjectChange(before, pending.change)
  assert.equal(updated.files[path], 'export let total = 7\n')
  assert.throws(() => applyProjectChange(updated, pending.change), /changed after review/)
  assert.throws(
    () =>
      prepareProjectTool(updated, 'project_edit', {
        path,
        oldText: 'total = 2',
        newText: 'total = 11',
      }),
    /not match/
  )
  const removed = prepareProjectTool(updated, 'project_delete', { path }).change
  assert.equal(Object.hasOwn(applyProjectChange(updated, removed).files, path), false)
})

test('project tools list, read, search and check real files within output limits', () => {
  const snapshot = project({
    'src/main.js': 'export default 3\n',
    'times.json': '{"estimate":3}',
    'long.md': 'x'.repeat(12_000),
  })
  assert.deepEqual(
    result(snapshot, 'project_list', { prefix: 'src' }).files.map((file) => file.path),
    ['src/main.js']
  )
  const range = result(snapshot, 'project_read', { path: 'long.md' })
  assert.equal(range.content.length, 10_000)
  assert.equal(range.nextOffset, 10_000)
  assert.equal(result(snapshot, 'project_search', { query: 'default 3' }).matches[0].line, 1)
  assert.equal(result(snapshot, 'project_check', { path: 'times.json', check: 'json' }).ok, true)
  assert.equal(result(snapshot, 'project_check', { path: 'absent.js', check: 'exists' }).ok, false)
})

test('folder and project ZIP round-trip code and binary assets without storing selected private metadata', async () => {
  const folderFile = new File(['console.log("hello")'], 'hello.js')
  Object.defineProperty(folderFile, 'webkitRelativePath', { value: 'my-project/src/hello.js' })
  const ignored = new File(['AUTH=private'], '.env')
  Object.defineProperty(ignored, 'webkitRelativePath', { value: 'my-project/.env' })
  const imported = await importProjectFiles(emptyProject(), [folderFile, ignored])
  assert.deepEqual(Object.keys(imported.files), ['src/hello.js'])
  const binaryInput = new File([new Uint8Array([0, 255, 128, 20])], 'sample.bin')
  const complete = await importProjectFiles(imported, [binaryInput])
  const archive = await exportProject(complete)
  const recovered = await importProjectFiles(emptyProject(), [new File([archive], 'project.zip')])
  assert.deepEqual(fileEntries(recovered), fileEntries(complete))
  assert.deepEqual(recovered.assets['sample.bin'], complete.assets['sample.bin'])
  assert.equal(recovered.files['src/hello.js'], complete.files['src/hello.js'])
  await assert.rejects(
    importProjectFiles(complete, [new File(['replace'], 'sample.bin')]),
    /overlaps/
  )
  assert.throws(
    () => prepareProjectTool(complete, 'project_read', { path: 'sample.bin' }),
    /not an editable/
  )
})

test('ZIP import refuses unsafe paths and verifies the data before publishing a change', async () => {
  const archive = zipSync({
    'src/safe.js': strToU8('const intact = true'),
    '../outside': strToU8('must stay outside'),
  })
  const snapshot = emptyProject()
  await assert.rejects(importProjectFiles(snapshot, [new File([archive], 'paths.zip')]))
  assert.deepEqual(fileEntries(snapshot), [])
  const corrupted = zipSync({ 'payload.txt': strToU8('valid payload') }, { level: 0 })
  corrupted[41] ^= 1
  await assert.rejects(importProjectFiles(snapshot, [new File([corrupted], 'corrupted.zip')]))
})

test('the isolated runner executes ESM tests with relative imports and no browser/Node grants', async () => {
  const files = {
    'src/math.mjs': 'export const add = (a, b) => a + b',
    'test/math.mjs': `
      import { add } from '../src/math.mjs';
      assert(await Promise.resolve(add(2, 3)) === 5, "incorrect sum");
      assert(typeof fetch === "undefined" && typeof document === "undefined" &&
             typeof indexedDB === "undefined" && typeof process === "undefined");
      console.log("math checks passed");
    `,
  }
  assert.deepEqual(await executeProjectTests(files, 'test/math.mjs'), {
    path: 'test/math.mjs',
    ok: true,
    output: ['math checks passed'],
  })
  const rejected = await executeProjectTests(
    { 'test.mjs': 'await Promise.reject(new Error("expected rejection"))' },
    'test.mjs'
  )
  assert.equal(rejected.ok, false)
  assert.equal(rejected.error, 'expected rejection')
  const unavailable = await executeProjectTests({ 'test.mjs': 'import "node:fs"' }, 'test.mjs')
  assert.equal(unavailable.ok, false)
})

test('TypeScript tests run across extensionless files, folder indexes, and emitted extensions', async () => {
  const files = {
    'src/types.d.ts': 'export interface Sample { value: number }',
    'src/number.ts': 'export const bias: number = 2',
    'src/math/index.ts':
      "import { bias } from '../number.js'; export const add = (value: number) => value + bias",
    'src/check.mts': 'export const expected: number = 5',
    'test/math.ts': [
      "import type { Sample } from '../src/types.d.ts'",
      "import { add } from '../src/math'",
      "import { expected } from '../src/check.mjs'",
      'const sample: Sample = { value: 3 }',
      'assert(add(sample.value) === expected, "unexpected TypeScript result")',
      'assert(typeof fetch === "undefined" && typeof process === "undefined", "host API exposed")',
      'console.log("TypeScript checks passed")',
    ].join('\n'),
  }
  assert.deepEqual(await executeProjectTests(files, 'test/math.ts'), {
    path: 'test/math.ts',
    ok: true,
    output: ['TypeScript checks passed'],
  })

  const failed = await executeProjectTests(
    { ...files, 'src/check.mts': 'export const expected: number = 6' },
    'test/math.ts'
  )
  assert.equal(failed.ok, false)
  assert.equal(failed.error, 'unexpected TypeScript result')

  const invalid = await executeProjectTests(
    { ...files, 'src/check.mts': 'export const expected: = 6' },
    'test/math.ts'
  )
  assert.equal(invalid.ok, false)
  assert.match(invalid.error, /TypeScript syntax.*src\/check\.mts/)
})

test('TypeScript tests retain project path and source-size limits', async () => {
  const outside = await executeProjectTests(
    {
      'entry.ts': "import '../external'",
      '../external.ts': 'console.log("unreachable")',
    },
    'entry.ts'
  )
  assert.equal(outside.ok, false)
  assert.deepEqual(outside.output, [])

  const unavailable = await executeProjectTests({ 'entry.ts': 'import "node:fs"' }, 'entry.ts')
  assert.equal(unavailable.ok, false)
  assert.deepEqual(unavailable.output, [])

  const declarations = await executeProjectTests(
    { 'entry.d.ts': 'declare const value: number' },
    'entry.d.ts'
  )
  assert.equal(declarations.ok, false)

  const large = Object.fromEntries(
    Array.from({ length: 9 }, (_, i) => ['part-' + i + '.ts', ' '.repeat(512 * 1024)])
  )
  await assert.rejects(runProjectTests(project(large), { path: 'part-0.ts' }), /4 MiB/)
})

test('overrunning the isolated test budget returns a failed result', async () => {
  const stopped = await executeProjectTests({ 'test.mjs': 'while (true) {}' }, 'test.mjs')
  assert.equal(stopped.ok, false)
  assert.match(stopped.error, /interrupted|execution limit/)
})
