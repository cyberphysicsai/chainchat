import {
  PROJECT_LIMITS,
  applyProjectChange,
  fileEntries,
  projectFilePath,
  projectModuleLanguage,
  validText,
  type ProjectChange,
  type ProjectSnapshot,
} from './workspace.js'

const path = {
  type: 'string',
  description: 'Portable project-relative file path, for example src/main.js.',
}
const prefix = {
  type: 'string',
  description: 'Limit results to this project-relative file or folder.',
}
const schema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

export const PROJECT_TOOLS = [
  {
    name: 'project_list',
    description: 'List project file names, sizes, and text availability.',
    parameters: schema({
      prefix,
      offset: {
        type: 'integer',
        description: 'Resume from the nextOffset returned by a prior listing.',
      },
    }),
  },
  {
    name: 'project_read',
    description: 'Read a bounded UTF-8 text range from a project file.',
    parameters: schema(
      {
        path,
        offset: {
          type: 'integer',
          description: 'Zero-based character offset from a previous read, or zero.',
        },
        length: {
          type: 'integer',
          description: 'Number of UTF-16 characters to read. Maximum 10,000.',
        },
      },
      ['path']
    ),
  },
  {
    name: 'project_search',
    description: 'Find exact, case-sensitive text across project files.',
    parameters: schema(
      {
        prefix,
        query: { type: 'string', description: 'Plain text of 1–256 characters (one line).' },
      },
      ['query']
    ),
  },
  {
    name: 'project_write',
    description: 'Prepare a UTF-8 file creation or full replacement for review.',
    parameters: schema(
      { path, content: { type: 'string', description: 'Entire UTF-8 file content.' } },
      ['path', 'content']
    ),
  },
  {
    name: 'project_edit',
    description: 'Prepare a targeted change to one exact, unique span in a UTF-8 file.',
    parameters: schema(
      {
        path,
        oldText: {
          type: 'string',
          description: 'Exact span to replace, including unique surrounding context.',
        },
        newText: { type: 'string', description: 'Replacement text.' },
      },
      ['path', 'oldText', 'newText']
    ),
  },
  {
    name: 'project_delete',
    description: 'Prepare removal of a UTF-8 text file for review.',
    parameters: schema({ path }, ['path']),
  },
  {
    name: 'project_check',
    description: 'Check file existence, literal text, or JSON syntax in the project.',
    parameters: schema(
      {
        path,
        check: { type: 'string', enum: ['exists', 'contains', 'json'] },
        text: { type: 'string', description: 'Required literal text for the contains check.' },
      },
      ['path', 'check']
    ),
  },
  {
    name: 'project_run_tests',
    description:
      'Run a JavaScript or TypeScript project test (.js, .mjs, .ts, .mts) with relative project imports. TypeScript is transpiled without type checking. Use console.log for results and throw an Error or use assert(condition, message) for failure. No browser or Node APIs are provided.',
    parameters: schema({ path }, ['path']),
  },
] as const

type Arguments = Record<string, unknown>
type PreparedTool = { output: string; change?: ProjectChange }

function args(input: unknown): Arguments {
  if (typeof input === 'string') {
    if (input.length > PROJECT_LIMITS.textBytes * 2 + 4096) {
      throw new Error('Tool arguments are too large.')
    }
    try {
      input = JSON.parse(input)
    } catch {
      throw new Error('Tool arguments must be valid JSON.')
    }
  }
  if (input == null) {
    return {}
  }
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Tool arguments must be an object.')
  }
  return input as Arguments
}

function integer(
  input: unknown,
  name: string,
  fallback: number,
  maximum: number,
  minimum = 0
): number {
  if (input === undefined) {
    return fallback
  }
  if (
    !Number.isSafeInteger(input) ||
    typeof input !== 'number' ||
    input < minimum ||
    input > maximum
  ) {
    throw new Error(name + ' must be a whole number in range.')
  }
  return input
}

function checkText(input: unknown, name: string): string {
  if (typeof input !== 'string' || !validText(input)) {
    throw new Error(name + ' must be UTF-8 text up to 512 KiB.')
  }
  return input
}

function getText(snapshot: ProjectSnapshot, path: string): string {
  if (Object.hasOwn(snapshot.files, path)) {
    return snapshot.files[path]
  }
  if (Object.hasOwn(snapshot.assets, path)) {
    throw new Error('This project asset is not an editable UTF-8 text file.')
  }
  throw new Error('No project file exists at that path.')
}

function matchesPrefix(path: string, prefix: string) {
  return prefix === '' || path === prefix || path.startsWith(prefix + '/')
}

function prefixPath(input: unknown): string {
  return input === undefined || input === '' ? '' : projectFilePath(input)
}

function boundSearch(snapshot: ProjectSnapshot, prefix: string, query: string) {
  const matches = []
  for (const path of Object.keys(snapshot.files)
    .filter((path) => matchesPrefix(path, prefix))
    .sort()) {
    const lines = snapshot.files[path].split('\n')
    for (const [index, line] of lines.entries()) {
      const column = line.indexOf(query)
      if (column === -1) {
        continue
      }
      const snippetStart = Math.max(0, column - 44)
      matches.push({
        path,
        line: index + 1,
        column: column + 1,
        excerpt: line.slice(snippetStart, column + query.length + 44),
      })
      if (matches.length >= 25) {
        return { matches, capped: true }
      }
    }
  }
  return { matches, capped: false }
}

function stage(snapshot: ProjectSnapshot, change: ProjectChange): PreparedTool {
  if (change.before === change.after) {
    return { output: JSON.stringify({ path: change.path, changed: false }) }
  }
  applyProjectChange(snapshot, change)
  return { output: JSON.stringify({ path: change.path, changed: true }), change }
}

export function testFile(snapshot: ProjectSnapshot, input: unknown): string {
  const path = projectFilePath(args(input).path)
  if (!projectModuleLanguage(path)) {
    throw new Error('Choose a .js, .mjs, .ts or .mts project test file.')
  }
  getText(snapshot, path)
  return path
}

export function prepareProjectTool(
  snapshot: ProjectSnapshot,
  name: string,
  input: unknown
): PreparedTool {
  const data = args(input)
  if (name === 'project_list') {
    const offset = integer(data.offset, 'Offset', 0, PROJECT_LIMITS.files)
    const prefix = prefixPath(data.prefix)
    const files = fileEntries(snapshot).filter(({ path }) => matchesPrefix(path, prefix))
    const page = files.slice(offset, offset + 50)
    return {
      output: JSON.stringify({
        files: page,
        nextOffset: offset + page.length < files.length ? offset + page.length : null,
      }),
    }
  }
  if (name === 'project_search') {
    const query = data.query
    if (
      typeof query !== 'string' ||
      !query.length ||
      query.length > 256 ||
      query.includes('\0') ||
      /[\r\n]/.test(query)
    ) {
      throw new Error('Enter one line of search text, up to 256 characters.')
    }
    return { output: JSON.stringify(boundSearch(snapshot, prefixPath(data.prefix), query)) }
  }
  const path = projectFilePath(data.path)
  if (name === 'project_read') {
    const text = getText(snapshot, path)
    const offset = integer(data.offset, 'Offset', 0, text.length)
    const length = integer(
      data.length,
      'Length',
      PROJECT_LIMITS.readCharacters,
      PROJECT_LIMITS.readCharacters,
      1
    )
    const end = Math.min(text.length, offset + length)
    return {
      output: JSON.stringify({
        path,
        offset,
        content: text.slice(offset, end),
        nextOffset: end < text.length ? end : null,
      }),
    }
  }
  if (name === 'project_write') {
    return stage(snapshot, {
      path,
      before: Object.hasOwn(snapshot.files, path) ? snapshot.files[path] : null,
      after: checkText(data.content, 'Content'),
    })
  }
  if (name === 'project_edit') {
    const before = getText(snapshot, path)
    const oldText = checkText(data.oldText, 'Old text')
    const newText = checkText(data.newText, 'New text')
    if (!oldText) {
      throw new Error('Provide the exact nonempty text to edit.')
    }
    const offset = before.indexOf(oldText)
    if (offset < 0 || before.indexOf(oldText, offset + 1) !== -1) {
      throw new Error(
        'The old text did not match exactly once. Read the current file before editing.'
      )
    }
    return stage(snapshot, {
      path,
      before,
      after: before.slice(0, offset) + newText + before.slice(offset + oldText.length),
    })
  }
  if (name === 'project_delete') {
    return stage(snapshot, { path, before: getText(snapshot, path), after: null })
  }
  if (name === 'project_check') {
    if (data.check === 'exists') {
      const ok = Object.hasOwn(snapshot.files, path) || Object.hasOwn(snapshot.assets, path)
      return { output: JSON.stringify({ path, check: data.check, ok }) }
    }
    const text = getText(snapshot, path)
    if (data.check === 'contains') {
      const target = checkText(data.text, 'Search text')
      if (!target) {
        throw new Error('Enter nonempty text for the check.')
      }
      return { output: JSON.stringify({ path, check: data.check, ok: text.includes(target) }) }
    }
    if (data.check === 'json') {
      let ok = true
      try {
        JSON.parse(text)
      } catch {
        ok = false
      }
      return { output: JSON.stringify({ path, check: data.check, ok }) }
    }
    throw new Error('Choose an exists, contains, or json check.')
  }
  throw new Error('Unknown project tool.')
}
