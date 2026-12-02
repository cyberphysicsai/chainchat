import { useEffect, useRef, useState, type FormEvent } from 'react'
import { zipSync } from 'fflate'
import { useIsMobile, useMobileViewport } from '../app/viewport.js'
import { Markdown } from '../components/markdown/Markdown.js'
import { ChatBackdrop } from './ChatBackdrop.js'
import { Approval, Overlay, ProjectPanel, Settings, type Connection, type Font, type Theme } from './panels.js'
import { emptyProject, type ProjectChange, type ProjectSnapshot } from './projects/index.js'
import { timechain } from './skill/client.js'
import { downloadFile, loadAgents, saveAgent, type Agent, type ChatMessage } from './storage.js'
import { runAgent } from './agent.js'
import { GOAL_TURN_LIMIT, goalCanAdvance } from './goal.js'
import { abilities } from './abilities.js'
import './chainchat.css'

type ApprovalRequest = { change: ProjectChange; finish: (allowed: boolean) => void }
const disclosure = '*By using this super-intelligence tool you accept responsibility for the actions of your agents.'
const themes = { dark: 'Dark mode', light: 'Light mode', matrix: 'Matrix' } satisfies Record<Theme, string>
const fonts = { cyber: 'Cyber', typewriter: 'Typewriter', clarity: 'Clarity' } satisfies Record<Font, string>

function preference<T extends string>(key: string, choices: readonly T[], fallback: T): T {
  try {
    const value = localStorage.getItem('chainchat-web:' + key)
    return choices.includes(value as T) ? value as T : fallback
  } catch { return fallback }
}

function remember(key: string, value: string) {
  try { localStorage.setItem('chainchat-web:' + key, value) }
  catch { /* The appearance still works in this tab. */ }
}

function Orbit({ className = '' }: { className?: string }) {
  return <span aria-hidden="true" className={'cc-orbit ' + className}><i/><i/><i/><b/></span>
}

function AppearanceChoices<T extends string>({ label, choices, selected, choose }: {
  label: string; choices: Record<T, string>; selected: T; choose: (value: T) => void
}) {
  return <div className="cc-appearance-choices" role="group" aria-label={label}>
    {(Object.keys(choices) as T[]).map((value) => <button type="button" key={value}
      aria-pressed={selected === value} onClick={() => choose(value)}>{choices[value]}</button>)}
  </div>
}

function Message({ message }: { message: ChatMessage }) {
  return <article className={'cc-message cc-' + message.role}>
    {message.role === 'assistant' && <div className="cc-byline"><Orbit/><span>Cypher Tempre</span></div>}
    <div className="cc-prose">
      {message.role === 'user' ? <p>{message.text}</p> :
        <Markdown content={message.text} cacheKey={message.id} loading={false} disableLink />}
    </div>
    {!!message.trace?.length && <details className="cc-trace">
      <summary>{message.trace.length} tool {message.trace.length === 1 ? 'event' : 'events'}</summary>
      <ul>{message.trace.map((row, i) => <li key={i}><strong>{row.label.replaceAll('_', ' ')}</strong>
        <span>{row.outcome}</span>{row.detail && <pre>{row.detail}</pre>}</li>)}</ul>
    </details>}
  </article>
}

export function ChainChat() {
  const [agents, setAgents] = useState<Agent[]>([])
  const [selected, select] = useState<string | null>(null)
  const active = agents.find((agent) => agent.id === selected)
  const [loading, setLoading] = useState(true)
  const [theme, setTheme] = useState<Theme>(() => preference('theme', ['dark', 'light', 'matrix'], 'dark'))
  const [font, setFont] = useState<Font>(() => preference('font', ['cyber', 'typewriter', 'clarity'], 'clarity'))
  const [connection, connect] = useState<Connection | null>(null)
  const [panel, setPanel] = useState<'settings' | 'project' | 'chain' | null>(null)
  const [drawer, showDrawer] = useState(false)
  const [composer, setComposer] = useState('')
  const [pendingPrompt, setPendingPrompt] = useState('')
  const [stage, setStage] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [approval, setApproval] = useState<ApprovalRequest | null>(null)
  const [renaming, setRenaming] = useState(false)
  const [name, setName] = useState('')
  const [verified, setVerified] = useState<string | null>(null)
  const controller = useRef<AbortController | null>(null)
  const committing = useRef(false)
  const bottom = useRef<HTMLDivElement>(null)
  const promptField = useRef<HTMLTextAreaElement>(null)
  const isMobile = useIsMobile()
  const frame = useMobileViewport(isMobile)
  const busy = !!stage

  useEffect(() => {
    let subscribed = true
    void loadAgents().then((saved) => {
      if (!subscribed) return
      setAgents(saved); select(saved[0]?.id ?? null)
    }).catch(() => {
      if (subscribed) setError('Browser storage could not open. Enable site storage and reload.')
    }).finally(() => { if (subscribed) setLoading(false) })
    return () => { subscribed = false }
  }, [])
  useEffect(() => { remember('theme', theme); document.documentElement.dataset.ccTheme = theme }, [theme])
  useEffect(() => { remember('font', font); document.documentElement.dataset.ccFont = font }, [font])
  useEffect(() => { bottom.current?.scrollIntoView({ block: 'nearest' }) }, [active?.messages.length, pendingPrompt, stage])

  function publish(updated: Agent) {
    setAgents((agents) => [updated, ...agents.filter((agent) => agent.id !== updated.id)])
  }

  function choose(agent: Agent) {
    if (busy) return
    select(agent.id); showDrawer(false); setComposer(''); setError(''); setNotice('')
  }

  async function start() {
    if (busy || loading) return
    setError(''); setNotice(''); setStage('Starting the local Timechain engine')
    try {
      const name = agents.length ? `Cypher Tempre ${agents.length + 1}` : 'Cypher Tempre'
      const chain = await timechain.init(name)
      const saved = await saveAgent({
        id: crypto.randomUUID(), name, chain, project: emptyProject(),
        messages: [], goal: null, revision: 0, updated: Date.now(),
      }, null)
      publish(saved); select(saved.id); setVerified(chain.head); showDrawer(false)
      if (!connection) setPanel('settings')
    } catch (e) { setError(e instanceof Error ? e.message : 'The Timechain could not start in this browser.') }
    finally { setStage('') }
  }

  async function mutate(agent: Agent) { const saved = await saveAgent(agent, agent.revision); publish(saved); return saved }

  function ask(change: ProjectChange, signal: AbortSignal) {
    return new Promise<boolean>((resolve) => {
      if (signal.aborted) { resolve(false); return }
      const finish = (allowed: boolean) => {
        signal.removeEventListener('abort', abort)
        setApproval(null); resolve(allowed)
      }
      const abort = () => finish(false)
      signal.addEventListener('abort', abort, { once: true })
      setApproval({ change, finish })
    })
  }

  async function run(agent: Agent, input: string, { followGoal = false, preserveDraft = false } = {}) {
    if (!connection) { setPanel('settings'); return }
    if (controller.current) return
    const current = new AbortController()
    controller.current = current
    setError(''); setNotice(''); setStage('Preparing agent')
    try {
      const maxTurns = followGoal ? GOAL_TURN_LIMIT : 1
      let working = agent
      let prompt = input
      for (let turn = 1; turn <= maxTurns; turn++) {
        current.signal.throwIfAborted()
        setPendingPrompt(prompt)
        if (turn > 1) setStage(`Continuing the active goal, turn ${turn} of ${maxTurns}`)
        const updated = await runAgent({
          agent: working, input: prompt, config: connection.config, toolsEnabled: connection.toolsEnabled,
          signal: current.signal, stage: setStage, approve: (change) => ask(change, current.signal),
        })
        current.signal.throwIfAborted()
        setStage('Saving the sealed turn')
        committing.current = true
        let saved: Agent
        try { saved = await mutate(updated) }
        finally { committing.current = false }
        setVerified(saved.chain.head)
        if (!preserveDraft) setComposer('')
        if (turn === maxTurns || document.visibilityState !== 'visible' || !goalCanAdvance(working, saved)) break
        working = saved
        prompt = 'Continue the active goal from the last verified result. Use the current project and report further progress, a blocker, or verified completion.'
      }
    } catch (err) {
      if (current.signal.aborted) setNotice('Stopped. The unfinished turn was discarded.')
      else setError(err instanceof Error ? err.message : 'The agent could not finish this request.')
    } finally {
      controller.current = null
      setPendingPrompt(''); setStage(''); setApproval(null)
    }
  }

  async function goalCommand(command: string, agent: Agent) {
    const parts = command.trim().slice(5).trim()
    if (!parts || parts === 'status') {
      setNotice(agent.goal ? `Goal ${agent.goal.status}. ${agent.goal.objective}` : 'Start a goal with /goal followed by what you want the agent to accomplish.')
      return
    }
    if (parts === 'pause' || parts === 'resume') {
      if (!agent.goal) { setNotice('Set a goal first.'); return }
      if (parts === 'resume' && agent.goal.status === 'complete') { setNotice('Set a new goal to continue.'); return }
      const saved = await mutate({ ...agent, goal: { ...agent.goal, status: parts === 'pause' ? 'paused' : 'active' } })
      setComposer('')
      if (parts === 'resume') await run(saved, 'Continue the active goal and report the next verified result.', { followGoal: true })
      return
    }
    if (parts.length > 3000) throw new Error('Use a goal of 3,000 characters or fewer.')
    if (connection?.config.apiKey && parts.includes(connection.config.apiKey)) {
      throw new Error('Keep your API key out of goals and chat.')
    }
    const saved = await mutate({ ...agent, goal: { objective: parts, status: 'active' } })
    setComposer(''); setNotice('Goal saved.')
    if (connection) await run(saved, `Work on this goal: ${parts}`, { followGoal: true })
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!active || busy || !composer.trim()) return
    try {
      setError('')
      const input = composer.trim()
      if (/^\/goal(?:\s|$)/i.test(input)) await goalCommand(input, active)
      else await run(active, input)
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not save this request.') }
  }

  async function checkChain() {
    if (!active || busy) return
    setError(''); setNotice(''); setStage('Verifying the ledger')
    try {
      await timechain.verify(active.chain)
      setVerified(active.chain.head); setNotice('The Timechain ledger and attachments passed verification.')
    } catch (e) { setError(e instanceof Error ? e.message : 'Verification failed.') }
    finally { setStage('') }
  }

  async function exportChain() {
    if (!active || busy) return
    setStage('Verifying export')
    try {
      await timechain.verify(active.chain)
      const files = Object.fromEntries(Object.entries(active.chain.files).map(([path, value]) =>
        [path, Uint8Array.from(atob(value), (char) => char.charCodeAt(0))]))
      downloadFile(new Blob([new Uint8Array(zipSync(files, { level: 6 }))], { type: 'application/zip' }), 'agentic-timechain.zip')
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not export this Timechain.') }
    finally { setStage('') }
  }

  return <div ref={frame} className="cc-shell">
    <header className="cc-header">
      <button className="cc-icon-button cc-menu" aria-label="Open Timechains" aria-expanded={drawer} onClick={() => showDrawer(!drawer)}>☰</button>
      <div className="cc-brand"><Orbit/><span>Cypher Tempre<small>ChainChat</small></span></div>
      <div className="cc-appearance">
        <AppearanceChoices label="Visual mode" choices={themes} selected={theme} choose={setTheme}/>
        <AppearanceChoices label="Font mode" choices={fonts} selected={font} choose={setFont}/>
      </div>
      <div className="cc-header-right">
        <button className="cc-model" onClick={() => setPanel('settings')} disabled={busy}>
          <i className={connection ? 'is-connected' : ''} aria-hidden="true"/><span>{connection?.config.model ?? 'Connect a model'}</span>
        </button>
        <button className="cc-icon-button cc-settings-button" aria-label="Model and display settings" disabled={busy} onClick={() => setPanel('settings')}>⚙</button>
      </div>
    </header>
    <div className="cc-body">
      {drawer && <button className="cc-drawer-shade" aria-label="Close Timechains" onClick={() => showDrawer(false)}/>}
      <aside className={`cc-sidebar ${drawer ? 'cc-sidebar-open' : ''}`} aria-label="Timechains">
        <button className="cc-new" disabled={busy || loading} onClick={() => void start()}><span>+</span> Start new agentic Timechain</button>
        <nav className="cc-agents" aria-label="Your agents">
          {agents.length > 0 && <h2>Your Timechains</h2>}
          {agents.map((agent) => <button key={agent.id} className={selected === agent.id ? 'cc-selected' : ''} disabled={busy}
            aria-current={selected === agent.id ? 'page' : undefined} onClick={() => choose(agent)}>
            <Orbit/><span>{agent.name}<small>Block {agent.chain.height}</small></span>
          </button>)}
        </nav>
        <div className="cc-sidebar-bottom">
          <a href="/audit/">Timechain auditor ↗</a><a href="/native.html">Desktop editions ↗</a>
          <a href="https://github.com/cyberphysicsai/proof-of-interaction">Proof of Interaction ↗</a>
        </div>
      </aside>
      <main className="cc-main">
        <ChatBackdrop theme={theme} />
        {active && <div className="cc-agent-header">
          <div className="cc-agent-identity"><strong>{active.name}</strong><small>Agentic Timechain</small></div>
          <div className="cc-agent-tools">
            <button disabled={busy} onClick={() => setPanel('chain')}><i className={active.chain.head === verified ? 'is-connected' : ''}/> Block {active.chain.height}</button>
            <button disabled={busy} onClick={() => setPanel('project')}>Project files</button>
          </div>
        </div>}
        <div className="cc-feed">
          {!active || !active.messages.length ? <div className="cc-welcome">
            <Orbit className="cc-hero-orbit"/>
            <h1>{active ? active.name : 'Agentic Timechain'}</h1>
            <p>{active ? 'Chat, give the agent a goal, or let it work on a project.' :
              'Start an agent with verifiable memory. Bring your own model and open a project right in the browser.'}</p>
            {!active && <button disabled={busy || loading} className="cc-primary" onClick={() => void start()}>{loading ? 'Loading Timechains…' : 'Start new agentic Timechain'}</button>}
          </div> : <div className="cc-conversation">{active.messages.map((message) => <Message key={message.id} message={message}/>)}</div>}
          {pendingPrompt && <div className="cc-conversation"><Message message={{ id: 'pending', role: 'user', text: pendingPrompt, at: 0 }}/></div>}
          <div ref={bottom}/>
        </div>
        <div className="cc-lower">
          {active?.goal && <div className="cc-goal">
            <div><span>{active.goal.status === 'active' ? 'Active goal' : active.goal.status === 'paused' ? 'Goal paused' : 'Goal complete'}</span>
              <strong>{active.goal.objective}</strong>{active.goal.report && <small>{active.goal.report}</small>}</div>
            {active.goal.status !== 'complete' && <button disabled={busy} onClick={() => void goalCommand(active.goal?.status === 'paused' ? '/goal resume' : '/goal pause', active).catch((e: Error) => setError(e.message))}>
              {active.goal.status === 'paused' ? 'Resume' : 'Pause'}
            </button>}
            {active.goal.status === 'active' && <button disabled={busy} onClick={() => void run(active, 'Continue the active goal using the results from the previous turns.', { followGoal: true })}>Continue</button>}
          </div>}
          {stage && <p role="status" className="cc-status"><i className="cc-pulse" />{stage}</p>}
          {error && <p role="alert" className="cc-error">{error}</p>}
          {notice && <p role="status" className="cc-status">{notice}</p>}
          {active && <form className="cc-composer" onSubmit={(e) => void submit(e)}>
            <textarea ref={promptField} aria-label="Message your agent" placeholder="Message your agent…" rows={2}
              value={composer} onChange={(e) => setComposer(e.target.value)} maxLength={18_000} disabled={busy}
              onKeyDown={(e) => { if (!isMobile && e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.form?.requestSubmit() } }}/>
            <div className="cc-composer-actions">
              <div>
                <button type="button" disabled={busy} onClick={() => setPanel('project')}>+ Files</button>
                <button type="button" disabled={busy} onClick={() => { setComposer('/goal '); promptField.current?.focus() }}>/goal</button>
              </div>
              {controller.current ? <button type="button" className="cc-primary" disabled={committing.current} onClick={() => { if (!committing.current) controller.current?.abort() }}>Stop</button>
                : <button type="submit" className="cc-send cc-primary" aria-label="Send message" disabled={busy || !composer.trim()}>↑</button>}
            </div>
          </form>}
          {active && <div className="cc-abilities" role="group" aria-label="Proof of Interaction abilities" tabIndex={0}>
            {abilities.map(({ label, prompt }) => <button type="button" key={label} title={prompt} disabled={busy}
              aria-busy={pendingPrompt === prompt} onClick={() => void run(active, prompt, { preserveDraft: true })}>{label}</button>)}
          </div>}
          <p className="cc-disclosure">{disclosure}</p>
        </div>
      </main>
    </div>
    {panel === 'settings' && <Settings connection={connection} theme={theme} font={font} setTheme={setTheme} setFont={setFont}
      save={(value) => { connect(value); setPanel(null); setError(''); setNotice('Model selected for this tab.') }}
      disconnect={() => { connect(null); setPanel(null); setNotice('Model disconnected.') }} close={() => setPanel(null)}/>}
    {panel === 'project' && active && <ProjectPanel project={active.project} close={() => setPanel(null)}
      change={async (project: ProjectSnapshot) => { await mutate({ ...active, project }) }}/>}
    {panel === 'chain' && active && <Overlay title="Agentic Timechain" close={() => { setPanel(null); setRenaming(false) }}>
      {renaming ? <form className="cc-settings" onSubmit={(e) => {
        e.preventDefault()
        if (name.trim()) void mutate({ ...active, name: name.trim() }).then(() => setRenaming(false)).catch((e: Error) => setError(e.message))
      }}><label>Agent label<input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} autoFocus/></label>
        <button className="cc-primary">Save label</button></form> : <p><strong>{active.name}</strong> · Block {active.chain.height}</p>}
      <p className="cc-muted">Your browser holds this Timechain. Export a copy to keep it outside this site.</p>
      <p className="cc-chain-hash"><small>Current head</small><code>{active.chain.head}</code></p>
      <div className="cc-actions">
        <button disabled={busy} onClick={() => { setName(active.name); setRenaming(true) }}>Rename</button>
        <button disabled={busy} onClick={() => void checkChain()}>Verify</button>
        <button disabled={busy} onClick={() => void exportChain()} className="cc-primary">Export Timechain</button>
      </div>
      {stage && <p role="status" className="cc-status">{stage}</p>}
      {error && <p role="alert" className="cc-error">{error}</p>}
      {notice && <p role="status" className="cc-status">{notice}</p>}
    </Overlay>}
    {approval && <Approval change={approval.change} decide={approval.finish}/>}
  </div>
}
