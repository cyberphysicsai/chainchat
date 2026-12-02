import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  fileEntries, importProjectFiles, exportProject, type ProjectSnapshot, type ProjectChange,
} from './projects/index.js'
import type { ProviderConfig } from './providers/index.js'
import { downloadFile } from './storage.js'
import { validSearchKey } from './web-search.js'

export type Theme = 'dark' | 'light' | 'matrix'
export type Font = 'cyber' | 'typewriter' | 'clarity'
export type Connection = { config: ProviderConfig; toolsEnabled: boolean; searchKey?: string }

const presets: Record<string, { label: string; kind: ProviderConfig['kind']; baseUrl: string; proxy?: boolean }> = {
  deepseek: { label: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com' },
  openrouter: { label: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1' },
  openai: { label: 'OpenAI', kind: 'responses', baseUrl: 'https://api.openai.com/v1' },
  anthropic: { label: 'Anthropic', kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1' },
  google: { label: 'Google Gemini', kind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' },
  opencode: { label: 'OpenCode Go', kind: 'openai', baseUrl: 'https://opencode.ai/inference/go/openai/v1', proxy: true },
  venice: { label: 'Venice', kind: 'openai', baseUrl: 'https://api.venice.ai/api/v1', proxy: true },
}

export function Overlay({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  const dialog = useRef<HTMLElement>(null)
  const selectors = 'button:not(:disabled), [href], input:not(:disabled):not([hidden]), select:not(:disabled), textarea:not(:disabled), summary'
  useEffect(() => {
    const previous = document.activeElement
    dialog.current?.querySelector<HTMLElement>(selectors)?.focus()
    return () => { if (previous instanceof HTMLElement && previous.isConnected) previous.focus() }
  }, [])
  return <div className="cc-veil" onMouseDown={(e) => { if (e.target === e.currentTarget) close() }}>
    <section ref={dialog} role="dialog" aria-modal="true" aria-label={title} className="cc-dialog"
      onKeyDown={(e) => {
        if (e.key === 'Escape') close()
        if (e.key === 'Tab') {
          const elements = [...e.currentTarget.querySelectorAll<HTMLElement>(selectors)]
          const first = elements[0], last = elements.at(-1)
          if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus() }
          if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus() }
        }
      }}>
      <div className="cc-dialog-head"><h2>{title}</h2><button type="button" className="cc-icon-button" onClick={close} aria-label="Close dialog">×</button></div>
      {children}
    </section>
  </div>
}

export function Settings({ connection, save, disconnect, close, theme, font, setTheme, setFont }: {
  connection: Connection | null
  save: (value: Connection) => void
  disconnect: () => void
  close: () => void
  theme: Theme
  font: Font
  setTheme: (value: Theme) => void
  setFont: (value: Font) => void
}) {
  const [preset, setPreset] = useState(connection ? Object.keys(presets).find((id) =>
    presets[id].kind === connection.config.kind
    && presets[id].baseUrl.replace(/\/+$/, '') === connection.config.baseUrl.replace(/\/+$/, '')) || 'custom' : 'deepseek')
  const [kind, setKind] = useState<ProviderConfig['kind']>(connection?.config.kind ?? 'openai')
  const [baseUrl, setBaseUrl] = useState(connection?.config.baseUrl ?? presets.deepseek.baseUrl)
  const [model, setModel] = useState(connection?.config.model ?? '')
  const [apiKey, setApiKey] = useState(connection?.config.apiKey ?? '')
  const [searchKey, setSearchKey] = useState(connection?.searchKey ?? '')
  const [toolsEnabled, setToolsEnabled] = useState(connection?.toolsEnabled ?? true)
  const [useProxy, setUseProxy] = useState(connection?.config.useProxy ?? false)
  const [error, setError] = useState('')
  const proxyAvailable = !!presets[preset]?.proxy

  function connect(event: FormEvent) {
    event.preventDefault()
    try {
      const url = new URL(baseUrl.trim())
      if ((url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
        || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error('Use a provider HTTPS base URL. Credentials go in the API key field.')
      }
      if (!model.trim() || !apiKey.trim()) throw new Error('Enter both the exact model ID and your API key.')
      const relay = proxyAvailable && useProxy
      const search = searchKey.trim()
      if (search && !validSearchKey(search)) throw new Error('Enter a valid Brave Search API key.')
      save({ config: { kind, baseUrl: url.href, apiKey: apiKey.trim(), model: model.trim(), ...(relay ? { useProxy: true } : {}) }, toolsEnabled, ...(search ? { searchKey: search } : {}) })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Check your provider settings.')
    }
  }

  return <Overlay title="Model & display" close={close}>
    <form className="cc-settings" onSubmit={connect}>
      <p className="cc-muted">Use your own model API. Keys stay in this tab for the session. The selected provider receives the information needed for each turn.</p>
      <label>Provider<select value={preset} aria-label="Provider" onChange={(e) => {
        const next = e.target.value
        setPreset(next)
        if (presets[next]) { setKind(presets[next].kind); setBaseUrl(presets[next].baseUrl) }
        setApiKey('')
        setUseProxy(false)
        setError('')
      }}>
        {Object.entries(presets).map(([id, p]) => <option key={id} value={id}>{p.label}</option>)}
        <option value="custom">Custom API</option>
      </select></label>
      {preset === 'custom' && <label>Protocol<select value={kind} onChange={(e) => setKind(e.target.value as ProviderConfig['kind'])}>
        <option value="openai">OpenAI Chat Completions compatible</option><option value="responses">OpenAI Responses</option>
        <option value="anthropic">Anthropic Messages</option><option value="gemini">Gemini generateContent</option>
      </select></label>}
      <label>API base URL<input required type="url" value={baseUrl} onChange={(e) => { setBaseUrl(e.target.value); setUseProxy(false) }}
        spellCheck={false} autoComplete="off" readOnly={proxyAvailable && useProxy} /></label>
      <label>Model ID<input required value={model} placeholder="Exact model name from your provider"
        onChange={(e) => setModel(e.target.value)} spellCheck={false} autoComplete="off" maxLength={180} /></label>
      <label>API key<input required type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)}
        autoComplete="off" spellCheck={false} maxLength={1024} /></label>
      {proxyAvailable && <label className="cc-check"><input type="checkbox" checked={useProxy} onChange={(e) => {
        setUseProxy(e.target.checked); if (e.target.checked) setBaseUrl(presets[preset].baseUrl)
      }} /> Use ChainChat’s provider connection
        <small>This provider blocks browser requests. Only this option sends the key and request through cyphertempre.ai to the named provider.</small>
      </label>}
      <label className="cc-check"><input type="checkbox" checked={toolsEnabled} onChange={(e) => setToolsEnabled(e.target.checked)} /> Enable project tools <small>Turn off for models that support chat only.</small></label>
      <label>Brave Search API key (optional)<input type="password" value={searchKey} onChange={(e) => setSearchKey(e.target.value)}
        autoComplete="off" spellCheck={false} maxLength={1024} />
        <small>Enables public web research through ChainChat and Brave. The key is used only for this tab’s search requests.</small>
      </label>
      {error && <p role="alert" className="cc-error">{error}</p>}
      <div className="cc-display">
        <label>Theme<select value={theme} aria-label="Theme" onChange={(e) => setTheme(e.target.value as Theme)}>
          <option value="dark">Dark mode</option><option value="light">Light mode</option><option value="matrix">Matrix</option>
        </select></label>
        <label>Font<select value={font} aria-label="Font" onChange={(e) => setFont(e.target.value as Font)}>
          <option value="cyber">Cyber</option><option value="typewriter">Typewriter</option><option value="clarity">Clarity</option>
        </select></label>
      </div>
      <div className="cc-actions">
        {connection && <button type="button" onClick={disconnect}>Disconnect</button>}
        <button type="submit" className="cc-primary">Use this model</button>
      </div>
    </form>
  </Overlay>
}

export function ProjectPanel({ project, change, close }: {
  project: ProjectSnapshot
  change: (project: ProjectSnapshot) => Promise<void>
  close: () => void
}) {
  const [selected, select] = useState<string | null>(null)
  const [working, setWorking] = useState(false)
  const [notice, setNotice] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const directory = useRef<HTMLInputElement | null>(null)
  const entries = fileEntries(project)
  async function accept(files: FileList | null) {
    if (!files?.length) return
    setWorking(true)
    setNotice('')
    try {
      const next = await importProjectFiles(project, Array.from(files))
      await change(next)
      setNotice('Project files saved in this browser.')
    } catch (e) { setNotice(e instanceof Error ? e.message : 'Could not import the selected files.') }
    finally { setWorking(false) }
  }
  async function download() {
    setWorking(true)
    try { downloadFile(await exportProject(project), 'chainchat-project.zip') }
    catch (e) { setNotice(e instanceof Error ? e.message : 'Could not export this project.') }
    finally { setWorking(false) }
  }
  return <Overlay title="Project workspace" close={close}>
    <p className="cc-muted">Give your agent files to read and edit. Changes you approve are saved with the sealed turn. Download a ZIP to use the project elsewhere.</p>
    <input type="file" multiple hidden ref={input} onChange={(e) => { void accept(e.currentTarget.files); e.currentTarget.value = '' }} />
    <input type="file" multiple hidden ref={(el) => { directory.current = el; el?.setAttribute('webkitdirectory', '') }}
      onChange={(e) => { void accept(e.currentTarget.files); e.currentTarget.value = '' }} />
    <div className="cc-actions cc-project-actions">
      <button disabled={working} onClick={() => input.current?.click()}>Import files or ZIP</button>
      <button disabled={working} onClick={() => directory.current?.click()}>Import folder</button>
      <button disabled={working || entries.length === 0} onClick={() => void download()}>Export project</button>
    </div>
    {notice && <p role="status" className="cc-muted">{notice}</p>}
    {entries.length > 0 ? <ul className="cc-files">{entries.map((file) => <li key={file.path}>
      <button onClick={() => select(file.path)}>{file.path}<small>{Math.ceil(file.bytes / 1024)} KB</small></button>
    </li>)}</ul> : <p className="cc-empty-files">This project has no files yet.</p>}
    {selected && <div className="cc-preview"><h3>{selected}</h3><pre>{Object.hasOwn(project.files, selected) ? project.files[selected].slice(0, 40_000) : 'Binary file. Export the project to open it.'}</pre></div>}
  </Overlay>
}

export function Approval({ change, decide, defer }: { change: ProjectChange; decide: (allowed: boolean) => void; defer: () => void }) {
  return <Overlay title="Review project change" close={defer}>
    <p className="cc-muted"><code>{change.path}</code> passed the Proof of Interaction action check. Approve it to stage this edit for the current turn.</p>
    {change.before !== null && <details><summary>Current file</summary><pre>{change.before.slice(0, 18_000)}</pre></details>}
    <details open><summary>Proposed file</summary><pre>{change.after?.slice(0, 18_000) ?? 'Remove this file.'}</pre></details>
    <div className="cc-actions"><button onClick={defer}>Review later</button><button onClick={() => decide(false)}>Decline</button><button className="cc-primary" onClick={() => decide(true)}>Approve edit</button></div>
  </Overlay>
}
