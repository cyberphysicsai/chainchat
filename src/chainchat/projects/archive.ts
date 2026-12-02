import { readArchive, readEntry } from '../../services/chat/history/zipReader.js'
import { writeArchive } from '../../services/chat/history/zipWriter.js'
import {
  PROJECT_LIMITS,
  decodeAsset,
  encodeAsset,
  fileEntries,
  normalizeProject,
  privateProjectPath,
  projectPath,
  textFromBytes,
  type ProjectSnapshot,
} from './workspace.js'

export async function importProjectFiles(
  snapshot: ProjectSnapshot,
  incoming: readonly File[]
): Promise<ProjectSnapshot> {
  if (incoming.length > 10_000) {
    throw new Error('Choose a smaller project folder.')
  }
  const draft = normalizeProject(snapshot)
  const entries = fileEntries(draft)
  const paths = new Set(entries.map(({ path }) => path.toLowerCase()))
  let totalBytes = entries.reduce((total, { bytes }) => total + bytes, 0)
  let imported = 0
  const root = incoming[0]?.webkitRelativePath?.split('/')[0]
  const sharedFolder =
    root && incoming.every((file) => file.webkitRelativePath?.startsWith(root + '/'))

  const add = async (name: string, bytes: number, read: () => Promise<ArrayBuffer>) => {
    const path = projectPath(name)
    if (privateProjectPath(path)) {
      return
    }
    const identity = path.toLowerCase()
    if (paths.has(identity)) {
      throw new Error('An imported file overlaps an existing project file.')
    }
    if (bytes > PROJECT_LIMITS.fileBytes) {
      throw new Error('An imported file exceeds 8 MiB.')
    }
    if (paths.size >= PROJECT_LIMITS.files || totalBytes + bytes > PROJECT_LIMITS.projectBytes) {
      throw new Error('A project can hold up to 768 files and 24 MiB.')
    }
    const data = new Uint8Array(await read())
    if (data.length !== bytes) {
      throw new Error('An imported file changed while it was read.')
    }
    const text = textFromBytes(data)
    if (text === null) {
      draft.assets[path] = encodeAsset(data)
    } else {
      draft.files[path] = text
    }
    paths.add(identity)
    totalBytes += bytes
    imported++
  }

  for (const file of incoming) {
    const name = file.webkitRelativePath || file.name
    const path = sharedFolder ? name.slice(root.length + 1) : name
    // A project picked as a folder can contain ZIP assets. Only standalone ZIPs are unpacked.
    if (!file.webkitRelativePath && /\.zip$/i.test(file.name)) {
      if (file.size > PROJECT_LIMITS.archiveBytes) {
        throw new Error('A project ZIP must be 32 MiB or smaller.')
      }
      for await (const entry of readArchive(file)) {
        await add(entry.path, entry.size, async () => (await readEntry(entry)).arrayBuffer())
      }
    } else {
      await add(path, file.size, () => file.arrayBuffer())
    }
  }
  if (!imported) {
    throw new Error('No project files were added.')
  }
  return normalizeProject(draft)
}

export async function exportProject(snapshot: ProjectSnapshot): Promise<Blob> {
  const read = normalizeProject(snapshot)
  return writeArchive(
    fileEntries(read).map(({ path, text }) => ({
      name: path,
      blob: new Blob([text ? read.files[path] : decodeAsset(read.assets[path])]),
    }))
  )
}
