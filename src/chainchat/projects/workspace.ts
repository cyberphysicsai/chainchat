export type ProjectAsset = { base64: string; bytes: number }

export type ProjectSnapshot = {
  version: 1
  files: Record<string, string>
  assets: Record<string, ProjectAsset>
}

export type ProjectChange = {
  path: string
  before: string | null
  after: string | null
}

export const PROJECT_LIMITS = {
  files: 768,
  fileBytes: 8 * 1024 * 1024,
  textBytes: 512 * 1024,
  projectBytes: 24 * 1024 * 1024,
  archiveBytes: 32 * 1024 * 1024,
  readCharacters: 10_000,
  testSourceBytes: 4 * 1024 * 1024,
} as const

export function projectModuleLanguage(path: string): 'JavaScript' | 'TypeScript' | undefined {
  if (/\.(?:js|mjs)$/i.test(path)) return 'JavaScript'
  if (/\.(?:ts|mts)$/i.test(path) && !/\.d\.(?:ts|mts)$/i.test(path)) return 'TypeScript'
  return undefined
}

const encodeText = new TextEncoder()
const decodeText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const secretExtensions = /\.(?:key|p12|pfx|keystore)$/i
const privateNames =
  /^(?:\.?(?:npmrc|netrc)|\.git-credentials|credentials(?:\.json)?|id_(?:rsa|ed25519|ecdsa|dsa)|secrets(?:\.json)?|service[-_]account\.json)$/i
const ignoredDirectories = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '.venv',
  '__pycache__',
  '__macosx',
  '.ssh',
])
const windowsReserved = /^(?:con|nul|prn|aux|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i

const dictionary = <T>(): Record<string, T> => Object.create(null) as Record<string, T>

export function emptyProject(): ProjectSnapshot {
  return { version: 1, files: dictionary(), assets: dictionary() }
}

export function projectPath(input: unknown): string {
  if (typeof input !== 'string') {
    throw new Error('Choose a relative project file path.')
  }
  const name = input.normalize('NFC')
  const bytes = encodeText.encode(name)
  if (!bytes.length || bytes.length > 240 || decodeText.decode(bytes) !== name) {
    throw new Error('Choose a project path of up to 240 UTF-8 bytes.')
  }
  const parts = name.split('/')
  if (
    parts.length > 24 ||
    bytes.some((byte) => byte < 32 || byte === 127) ||
    parts.some(
      (part) =>
        !part || /^\s|[.\s]$/u.test(part) || /[\\:*?"<>|]/u.test(part) || windowsReserved.test(part)
    )
  ) {
    throw new Error('The path must stay inside the project and use portable file names.')
  }
  return name
}

export function privateProjectPath(path: string): boolean {
  const pieces = path.toLowerCase().split('/')
  const file = pieces.at(-1) ?? ''
  if (pieces.some((piece) => ignoredDirectories.has(piece))) {
    return true
  }
  if (
    file === '.ds_store' ||
    file === 'thumbs.db' ||
    privateNames.test(file) ||
    secretExtensions.test(file)
  ) {
    return true
  }
  return (
    /^\.env(?:\.|$)/.test(file) && !/^\.env\.(?:example|sample|template|dist|defaults)$/.test(file)
  )
}

export function projectFilePath(input: unknown): string {
  const path = projectPath(input)
  if (privateProjectPath(path)) {
    throw new Error('This path is excluded from the browser project workspace.')
  }
  return path
}

export function textSize(text: string): number {
  return encodeText.encode(text).length
}

export function encodeAsset(bytes: Uint8Array): ProjectAsset {
  const base64: string[] = []
  const size = 12_288
  for (let index = 0; index < bytes.length; index += size) {
    base64.push(btoa(String.fromCharCode(...bytes.subarray(index, index + size))))
  }
  return { base64: base64.join(''), bytes: bytes.length }
}

export function decodeAsset(asset: ProjectAsset): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(asset.base64), (character) => character.charCodeAt(0))
}

export function textFromBytes(bytes: Uint8Array): string | null {
  if (bytes.length > PROJECT_LIMITS.textBytes || bytes.includes(0)) {
    return null
  }
  try {
    return decodeText.decode(bytes)
  } catch {
    return null
  }
}

function object(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('The saved project format is invalid.')
  }
  return input as Record<string, unknown>
}

function checkedAsset(input: unknown): ProjectAsset {
  const value = object(input)
  const { base64, bytes } = value
  if (
    typeof bytes !== 'number' ||
    !Number.isInteger(bytes) ||
    bytes < 0 ||
    bytes > PROJECT_LIMITS.fileBytes ||
    typeof base64 !== 'string' ||
    base64.length !== Math.ceil(bytes / 3) * 4 ||
    !/^[a-z0-9+/]*={0,2}$/i.test(base64) ||
    (3 * base64.length) / 4 - (base64.match(/=+$/)?.[0].length ?? 0) !== bytes
  ) {
    throw new Error('A project asset is malformed or exceeds the file size limit.')
  }
  return { base64, bytes }
}

export function fileEntries(
  snapshot: ProjectSnapshot
): { path: string; bytes: number; text: boolean }[] {
  const files = Object.entries(snapshot.files).map(([path, content]) => ({
    path,
    bytes: textSize(content),
    text: true,
  }))
  const assets = Object.entries(snapshot.assets).map(([path, asset]) => ({
    path,
    bytes: asset.bytes,
    text: false,
  }))
  return [...files, ...assets].sort((a, b) => a.path.localeCompare(b.path))
}

export function normalizeProject(input: unknown): ProjectSnapshot {
  const raw = object(input)
  if (raw.version !== 1) {
    throw new Error('This project was saved by an unsupported version.')
  }
  const snapshot = emptyProject()
  const paths = new Map<string, string>()
  let totalBytes = 0
  const admit = (key: string, bytes: number): string => {
    const normalized = projectFilePath(key)
    const identity = normalized.toLowerCase()
    if (paths.has(identity)) {
      throw new Error('Two project files use the same name.')
    }
    paths.set(identity, normalized)
    totalBytes += bytes
    if (paths.size > PROJECT_LIMITS.files || totalBytes > PROJECT_LIMITS.projectBytes) {
      throw new Error('A project can hold up to 768 files and 24 MiB.')
    }
    return normalized
  }
  for (const [key, value] of Object.entries(object(raw.files))) {
    if (typeof value !== 'string' || !validText(value)) {
      throw new Error('A text file is invalid or exceeds 512 KiB.')
    }
    snapshot.files[admit(key, textSize(value))] = value
  }
  for (const [key, value] of Object.entries(object(raw.assets ?? {}))) {
    const asset = checkedAsset(value)
    snapshot.assets[admit(key, asset.bytes)] = asset
  }
  for (const identity of paths.keys()) {
    const parts = identity.split('/')
    for (let index = 1; index < parts.length; index++) {
      if (paths.has(parts.slice(0, index).join('/'))) {
        throw new Error('A project file conflicts with a folder name.')
      }
    }
  }
  return snapshot
}

export function validText(text: string): boolean {
  if (text.length > PROJECT_LIMITS.textBytes || text.includes('\0')) {
    return false
  }
  const bytes = encodeText.encode(text)
  return bytes.length <= PROJECT_LIMITS.textBytes && decodeText.decode(bytes) === text
}

export function applyProjectChange(
  snapshot: ProjectSnapshot,
  change: ProjectChange
): ProjectSnapshot {
  const path = projectFilePath(change.path)
  const prior = Object.hasOwn(snapshot.files, path) ? snapshot.files[path] : null
  if (Object.hasOwn(snapshot.assets, path) || prior !== change.before) {
    throw new Error('This file changed after review. Ask the agent to review a new edit.')
  }
  const files = new Map(Object.entries(snapshot.files))
  if (change.after === null) {
    files.delete(path)
  } else {
    files.set(path, change.after)
  }
  return normalizeProject({ ...snapshot, files: Object.fromEntries(files) })
}
