import { executeProjectTests } from './runner.js'

self.addEventListener(
  'message',
  async (event: MessageEvent<{ path: string; files: Record<string, string> }>) => {
    const { files, path } = event.data
    try {
      self.postMessage(await executeProjectTests(files, path))
    } catch {
      self.postMessage({
        path,
        ok: false,
        output: [],
        error: 'The isolated project test runner could not complete.',
      })
    }
  },
  { once: true }
)
