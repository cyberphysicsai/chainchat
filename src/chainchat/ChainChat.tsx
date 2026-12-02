import { useEffect, useRef, useState, type FormEvent } from 'react'
import { zipSync } from 'fflate'
import { useIsMobile, useMobileViewport } from '../app/viewport.js'
import { Markdown } from '../components/markdown/Markdown.js'
import { ChatBackdrop } from './ChatBackdrop.js'
import { Approval, Overlay, ProjectPanel, Settings, type Connection, type Font, type Theme } from './panels.js'
import { emptyProject, type ProjectChange, type ProjectSnapshot } from './projects/index.js'
import { timechain } from './skill/client.js'
import { downloadFile, loadAgents, saveAgent, saveTask, type Agent, type ChatMessage } from './storage.js'
import { runAgent } from './agent.js'
import { goalCanAdvance } from './goal.js'
import { abilities } from './abilities.js'
import './chainchat.css'

type ApprovalRequest = { change: ProjectChange; finish: (allowed: boolean) => void }
type JobView = { stage: string; prompt: string; approval?: ApprovalRequest; showApproval?: boolean; committing?: boolean }
type Job = { controller: AbortController; committing: boolean }
type Outcome = { error?: string; notice?: string }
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
        <span>{row.outcome}</span>{row.detail && <pre>{row.detail}</pre>}
        {row.sources?.length ? <ul>{row.sources.map(({ url, title }) => <li key={url}>
          <a href={url} rel="noreferrer noopener" target="_blank">{title || url}</a>
        </li>)}</ul> : null}</li>)}</ul>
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
  const [stage, setStage] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [jobs, setJobs] = useState<Record<string, JobView>>({})
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({})
  const [renaming, setRenaming] = useState(false)
  const [name, setName] = useState('')
  const [verified, setVerified] = useState<string | null>(null)
  const running = useRef(new Map<string, Job>())
  const selectedId = useRef<string | null>(null)
  const bottom = useRef<HTMLDivElement>(null)
  const promptField = useRef<HTMLTextAreaElement>(null)
  const isMobile = useIsMobile()
  const frame = useMobileViewport(isMobile)
  const job = selected ? jobs[selected] : undefined
  const outcome = selected ? outcomes[selected] : undefined
  const pendingPrompt = job?.prompt ?? ''
  const activeStage = job?.stage || stage
  const approval = job?.showApproval ? job.approval : undefined
  const busy = Boolean(stage || job)

  function selectChain(id: string | null) {
    selectedId.current = id
    select(id)
  }

  useEffect(() => {
    let subscribed = true
    void loadAgents().then((saved) => {
      if (!subscribed) return
      setAgents(saved); selectChain(saved[0]?.id ?? null)
    }).catch(() => {
      if (subscribed) setError('Browser storage could not open. Enable site storage and reload.')
    }).finally(() => { if (subscribed) setLoading(false) })
    return () => { subscribed = false }
  }, [])
  useEffect(() => { remember('theme', theme); document.documentElement.dataset.ccTheme = theme }, [theme])
  useEffect(() => { remember('font', font); document.documentElement.dataset.ccFont = font }, [font])
  useEffect(() => { bottom.current?.scrollIntoView({ block: 'nearest' }) }, [active?.messages.length, pendingPrompt, activeStage])

  function publish(updated: Agent) {
    setAgents((agents) => [updated, ...agents.filter((agent) => agent.id !== updated.id)])
  }

  function choose(agent: Agent) {
    selectChain(agent.id); showDrawer(false); setPanel(null); setComposer(''); setError(''); setNotice('')
  }

  async function start() {
    if (stage || loading) return
    setError(''); setNotice(''); setStage('Starting the local Timechain engine')
    try {
      const name = agents.length ? `Cypher Tempre ${agents.length + 1}` : 'Cypher Tempre'
      const chain = await timechain.init(name)
      const saved = await saveAgent({
        id: crypto.randomUUID(), name, chain, project: emptyProject(),
        messages: [], goal: null, revision: 0, updated: Date.now(),
      }, null)
      publish(saved); choose(saved); setVerified(chain.head)
      if (!connection) setPanel('settings')
    } catch (e) { setError(e instanceof Error ? e.message : 'The Timechain could not start in this browser.') }
    finally { setStage('') }
  }

  async function mutate(agent: Agent) { const saved = await saveAgent(agent, agent.revision); publish(saved); return saved }

  function updateJob(id: string, patch: Partial<JobView>) {
    setJobs((views) => ({ ...views, [id]: { ...views[id], ...patch } }))
  }

  function ask(id: string, change: ProjectChange, signal: AbortSignal) {
    return new Promise<boolean>((resolve) => {
      if (signal.aborted) { resolve(false); return }
      const finish = (allowed: boolean) => {
        signal.removeEventListener('abort', abort)
        updateJob(id, { approval: undefined, showApproval: false })
        resolve(allowed)
      }
      const abort = () => finish(false)
      signal.addEventListener('abort', abort, { once: true })
      updateJob(id, { approval: { change, finish }, showApproval: true })
    })
  }

  async function run(agent: Agent, input: string, { followGoal = false, preserveDraft = false } = {}) {
    if (!connection) { setPanel('settings'); return }
    if (running.current.has(agent.id)) return
    const current = new AbortController()
    const status: Job = { controller: current, committing: false }
    running.current.set(agent.id, status)
    setError(''); setNotice('')
    setOutcomes((items) => ({ ...items, [agent.id]: {} }))
    updateJob(agent.id, { stage: 'Preparing agent', prompt: input })
    let working = agent
    try {
      let prompt = input
      for (;;) {
        current.signal.throwIfAborted()
        updateJob(agent.id, { prompt })
        const updated = await runAgent({
          agent: working, input: prompt, config: connection.config, toolsEnabled: connection.toolsEnabled,
          searchKey: connection.searchKey, signal: current.signal,
          stage: (stage) => updateJob(agent.id, { stage }),
          approve: (change) => ask(agent.id, change, current.signal),
        })
        current.signal.throwIfAborted()
        status.committing = true
        updateJob(agent.id, { stage: 'Saving the sealed turn', committing: true })
        let saved: Agent
        try { saved = await mutate(updated) }
        finally { status.committing = false; updateJob(agent.id, { committing: false }) }
        if (selectedId.current === agent.id) {
          setVerified(saved.chain.head)
          if (!preserveDraft) setComposer((text) => text.trim() === input ? '' : text)
        }
        const advance = followGoal && goalCanAdvance(working, saved)
        working = saved
        if (!advance) break
        updateJob(agent.id, { stage: 'Continuing from the last sealed checkpoint' })
        prompt = 'Continue the active goal from the last verified result. Make the next useful contribution and report progress, a blocker, or verified completion.'
      }
    } catch (err) {
      let result: Outcome = { error: err instanceof Error ? err.message : 'The agent could not finish this request.' }
      if (current.signal.aborted) {
        result = { notice: 'Stopped at the last sealed checkpoint.' }
        if (followGoal && working.goal?.status === 'active') {
          try { await mutate({ ...working, goal: { ...working.goal, status: 'paused' } }) }
          catch (error) {
            result = { error: error instanceof Error ? error.message : 'Could not save the pause. The last sealed checkpoint is available.' }
          }
        }
      }
      setOutcomes((items) => ({ ...items, [agent.id]: result }))
    } finally {
      running.current.delete(agent.id)
      setJobs((views) => {
        const remaining = { ...views }
        delete remaining[agent.id]
        return remaining
      })
    }
  }

  async function goalCommand(command: string, agent: Agent) {
    const parts = command.trim().slice(5).trim().replace(/^start\s+/i, '')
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
    if ([connection?.config.apiKey, connection?.searchKey].some((key) => key && parts.includes(key))) {
      throw new Error('Keep your API key out of goals and chat.')
    }
    const id = crypto.randomUUID()
    const name = Array.from(parts.replace(/\s+/g, ' ')).slice(0, 76).join('')
    setStage('Creating a linked task chain')
    try {
      const { parent, task } = await timechain.createTask(agent.chain, name, id, parts)
      const [linked, saved] = await saveTask({ ...agent, chain: parent }, {
        id, name, chain: task, project: agent.project, messages: [], parentId: agent.id,
        origin: agent.messages.slice(-6).map(({ id, role, text, at }) => ({ id, role, text: text.slice(0, 3000), at })),
        goal: { objective: parts, status: 'active' }, revision: 0, updated: Date.now(),
      })
      publish(linked)
      publish(saved)
      choose(saved)
      setNotice('Goal saved in its task chain.')
      if (connection) void run(saved, `Work on this goal: ${parts}`, { followGoal: true })
      else setPanel('settings')
    } finally { setStage('') }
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
        <button className="cc-new" disabled={Boolean(stage) || loading} onClick={() => void start()}><span>+</span> Start new agentic Timechain</button>
        <nav className="cc-agents" aria-label="Your agents">
          {agents.length > 0 && <h2>Your Timechains</h2>}
          {agents.map((agent) => <button key={agent.id} className={selected === agent.id ? 'cc-selected' : ''}
            aria-current={selected === agent.id ? 'page' : undefined} onClick={() => choose(agent)}>
            <Orbit/><span>{agent.name}<small>{jobs[agent.id]?.approval ? 'Needs approval' : jobs[agent.id] ? 'Working' :
              agent.parentId ? `Task chain · ${agent.goal?.status ?? 'saved'}` : `Block ${agent.chain.height}`}</small></span>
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
            {active.parentId && <button onClick={() => {
              const parent = agents.find((agent) => agent.id === active.parentId)
              if (parent) choose(parent)
            }}>Parent chat</button>}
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
              <strong>{active.goal.objective}</strong>{active.goal.report && <small>{active.goal.report}</small>}
              {active.audit && <small>{active.audit.deep}/{active.audit.total} audit blocks reviewed in depth
                {active.audit.omitted > 0 && ` · ${active.audit.omitted} blank or binary files omitted`}</small>}</div>
            {active.goal.status !== 'complete' && <button disabled={busy} onClick={() => void goalCommand(active.goal?.status === 'paused' ? '/goal resume' : '/goal pause', active).catch((e: Error) => setError(e.message))}>
              {active.goal.status === 'paused' ? 'Resume' : 'Pause'}
            </button>}
            {active.goal.status === 'active' && <button disabled={busy} onClick={() => void run(active, 'Continue the active goal using the results from the previous turns.', { followGoal: true })}>Continue</button>}
          </div>}
          {activeStage && <p role="status" className="cc-status"><i className="cc-pulse" />{activeStage}</p>}
          {job?.approval && !job.showApproval && active && <button type="button" onClick={() => updateJob(active.id, { showApproval: true })}>Review pending change</button>}
          {(error || outcome?.error) && <p role="alert" className="cc-error">{error || outcome?.error}</p>}
          {(notice || outcome?.notice) && <p role="status" className="cc-status">{notice || outcome?.notice}</p>}
          {active && <form className="cc-composer" onSubmit={(e) => void submit(e)}>
            <textarea ref={promptField} aria-label="Message your agent" placeholder="Message your agent…" rows={2}
              value={composer} onChange={(e) => setComposer(e.target.value)} maxLength={18_000} disabled={busy}
              onKeyDown={(e) => { if (!isMobile && e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.form?.requestSubmit() } }}/>
            <div className="cc-composer-actions">
              <div>
                <button type="button" disabled={busy} onClick={() => setPanel('project')}>+ Files</button>
                <button type="button" disabled={busy} onClick={() => { setComposer('/goal '); promptField.current?.focus() }}>/goal</button>
              </div>
              {job ? <button type="button" className="cc-primary" disabled={job.committing} onClick={() => {
                const current = running.current.get(active.id)
                if (current && !current.committing) current.controller.abort()
              }}>Stop</button>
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
      disconnect={() => {
        for (const { controller } of running.current.values()) controller.abort()
        connect(null); setPanel(null); setNotice('Model disconnected.')
      }} close={() => setPanel(null)}/>}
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
    {approval && active && <Approval change={approval.change} decide={approval.finish}
      defer={() => updateJob(active.id, { showApproval: false })}/>}
  </div>
}
