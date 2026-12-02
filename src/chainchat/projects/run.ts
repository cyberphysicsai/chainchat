import { testFile } from './tools.js'
import { textSize, type ProjectSnapshot } from './workspace.js'

export async function runProjectTests(
  snapshot: ProjectSnapshot,
  input: unknown,
  signal?: AbortSignal
): Promise<string> {
  const path = testFile(snapshot, input)
  signal?.throwIfAborted()
  const files = Object.fromEntries(
    Object.entries(snapshot.files).filter(([name]) => /\.(?:js|mjs)$/i.test(name))
  )
  let totalBytes = 0
  for (const text of Object.values(files)) {
    totalBytes += textSize(text)
    if (totalBytes > 4 * 1024 * 1024) {
      throw new Error('Tests can load up to 4 MiB of JavaScript project files.')
    }
  }
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./runner.worker.ts', import.meta.url), {
      type: 'module',
      name: 'chainchat-project-tests',
    })
    const cleanup = () => {
      worker.terminate()
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancelled)
    }
    const cancelled = () => {
      cleanup()
      reject(signal?.reason ?? new DOMException('Cancelled', 'AbortError'))
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('The isolated JavaScript runner timed out.'))
    }, 20_000)
    signal?.addEventListener('abort', cancelled, { once: true })
    worker.addEventListener(
      'error',
      () => {
        cleanup()
        reject(new Error('The isolated JavaScript runner could not start.'))
      },
      { once: true }
    )
    worker.addEventListener(
      'message',
      (event) => {
        cleanup()
        resolve(JSON.stringify(event.data))
      },
      { once: true }
    )
    try {
      worker.postMessage({ path, files })
    } catch (error) {
      cleanup()
      reject(error)
    }
  })
}
