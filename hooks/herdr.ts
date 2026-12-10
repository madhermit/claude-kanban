import type { EngineInterface } from 'claude-code'

import type { Actor, Card, FeedItem, Lane, Ticket } from '../types'
import { laneIndex } from './palette'
import { boardToken, isGroupId } from './shared'

// Inside a Herdr pane, each save also shows the board in the Herdr sidebar (the `board` token
// of this pane) and writes it to a file per pane, which another session can read.
// Outside Herdr, nothing happens.

type Where = { pane: string; workspace?: string; tab?: string; folder: string }
let lastToken: string | undefined

export async function findPane($: EngineInterface): Promise<Where | undefined> {
  if ((await $.env.get('HERDR_ENV')) !== '1') return undefined
  const pane = await $.env.get('HERDR_PANE_ID')
  const home = await $.env.get('HOME')
  if (!pane || !home) return undefined
  return {
    pane,
    workspace: await $.env.get('HERDR_WORKSPACE_ID'),
    tab: await $.env.get('HERDR_TAB_ID'),
    folder: `${home}/.local/state/kanban-boards`,
  }
}

// What the board file carries beside the cards, for the board of the session that launched it:
// what the agent last asked the person, the choices of its open question, its last tool call, and
// its last answers.
export type Extra = { question: string; options: string[]; lastToolAt: number; feed: FeedItem[] }

export async function publishToHerdr($: EngineInterface, session: string, cards: Card[], actors: Actor[], extra: Extra) {
  const here = await findPane($)
  if (!here) return
  const token = boardToken(cards)
  const { folder, ...pane } = here
  await $.fs.write(`${folder}/${pane.pane}.json`, JSON.stringify({ ...pane, session, token, updatedAt: await $.clock.now(), cards, actors, ...extra }))
  if (token === lastToken) return
  const change = token ? ['--token', `board=${token}`] : ['--clear-token', 'board']
  const ran = await $.process.run(['herdr', 'pane', 'report-metadata', here.pane, '--source', 'kanban', ...change], { timeoutMs: 5000 })
  if (ran.exitCode === 0) lastToken = token
}

// Tells Herdr the state of this pane's agent, in the states of the program status protocol
// (OSC 7501): working, idle, or blocked with the question. Herdr reads Claude Code's state from
// its screen, and its screen does not show a question in the text of an answer or a wait for a
// background reviewer. A report decides idle and working; a dialog that Herdr sees on the screen
// still shows blocked. The reports go one at a time, in the order of the calls, each with a
// higher seq than the one before. The same report again sends nothing.
export type AgentState = 'working' | 'idle' | 'blocked'
let lastReport = ''
let lastSeq = 0
// A failed report is sent again with the next report. A Herdr with no report-agent, or a pane it
// does not know, fails each time: after three failures in a row, the session sends no more. The
// last report that Herdr took then stays until the agent exits.
let failedReports = 0
const MAX_FAILED_REPORTS = 3
let reports: Promise<void> = Promise.resolve()
export function reportState($: EngineInterface, state: AgentState, message = '') {
  reports = reports.then(() => sendState($, state, message)).catch(() => undefined)
  return reports
}
async function sendState($: EngineInterface, state: AgentState, message: string) {
  const key = `${state}\n${message}`
  if (key === lastReport || failedReports >= MAX_FAILED_REPORTS) return
  const here = await findPane($)
  if (!here) return
  lastSeq = Math.max(Math.floor(await $.clock.now()), lastSeq + 1)
  const text = message ? ['--message', message] : []
  const ran = await $.process.run(['herdr', 'pane', 'report-agent', here.pane, '--source', 'custom:kanban', '--agent', 'claude', '--state', state, '--seq', String(lastSeq), ...text], { timeoutMs: 5000 })
  const isSent = ran.exitCode === 0
  lastReport = isSent ? key : ''
  failedReports = isSent ? 0 : failedReports + 1
}

// The board files of the panes that Herdr no longer has, a day after their last write. Herdr can
// give a pane id out again, so a file of a live pane stays.
const PRUNE_AFTER_MS = 24 * 3600_000
export async function pruneBoards($: EngineInterface) {
  const here = await findPane($)
  const panes = here ? await herdrList<HerdrPane>($, 'pane') : undefined
  if (!here || !panes || panes.length === 0) return
  const live = new Set(panes.map(p => p.pane_id))
  const before = (await $.clock.now()) - PRUNE_AFTER_MS
  const stale = (await $.fs.list(here.folder))
    .filter(f => f.kind === 'file' && f.name.endsWith('.json') && !live.has(f.name.slice(0, -5)) && f.mtimeMs < before)
    .map(f => `${here.folder}/${f.name}`)
  if (stale.length > 0) await $.process.run(['rm', '-f', '--', ...stale], { timeoutMs: 5000 })
}

// A tab opened for a ticket: "ABC-123: Title", with "#<PR> " in front after the PR opens.
const TICKET_TAB = /^(?:#(\d+) )?([A-Z][A-Z0-9]*-\d+): (.*)$/

// The parts of a ticket tab label: `#45 ENG-3: Add the API` → PR 45, ENG-3, Add the API.
export function ticketLabel(label: string) {
  const m = TICKET_TAB.exec(label)
  return { pr: m?.[1] ?? '', id: m?.[2] ?? '', title: m?.[3] ?? label }
}

// A commander tab: "⌘ Name". When a workspace has one, only it shows the ticket rows, so that a
// session in another tab of the workspace shows only its own board.
// A label typed by hand may leave out the space.
const COMMANDER = /^⌘\s*/
const isCommander = (label: string) => COMMANDER.test(label)

type HerdrTab = { tab_id: string; workspace_id: string; label: string }
type HerdrAgent = { tab_id: string; pane_id: string; name?: string; agent_status?: string }
type HerdrPane = { tab_id: string; pane_id: string; agent?: string | null; cwd?: string; foreground_cwd?: string }

async function herdrList<T>($: EngineInterface, noun: 'tab' | 'agent' | 'pane'): Promise<T[] | undefined> {
  const ran = await $.process.run(['herdr', noun, 'list'], { timeoutMs: 5000 })
  if (ran.exitCode !== 0) return undefined
  return (JSON.parse(ran.stdout) as { result: Record<string, T[]> }).result[`${noun}s`]
}

// The branch of each folder, read once: the branch of a worktree does not change.
const branches = new Map<string, string>()
async function branchOf($: EngineInterface, folder: string) {
  const known = branches.get(folder)
  if (known !== undefined) return known
  const ran = await $.process.run(['git', '-C', folder, 'branch', '--show-current'], { timeoutMs: 5000 })
  const branch = ran.exitCode === 0 ? ran.stdout.trim() : ''
  branches.set(folder, branch)
  return branch
}

type BoardFile = { session?: string; tab?: string; token?: string; cards?: Card[]; question?: string; options?: string[]; updatedAt?: number; lastToolAt?: number; feed?: FeedItem[] }

// The ticket tabs of this pane's workspace, each with its agent's status and board, and the ids
// of all open tabs. Herdr is the source: a closed tab drops out, and a ticket whose agent has no
// board yet still shows. A ticket's own session lists none, so that its board shows no other ticket.
// A workspace with a commander tab shows its tickets only there: the other tabs get isHidden.
// Undefined outside Herdr, or when Herdr did not answer, so that the last list stays.
export async function readTickets($: EngineInterface): Promise<{ tickets: Ticket[]; openTabs: string[]; isHidden: boolean; isCommander: boolean; label: string } | undefined> {
  const here = await findPane($)
  if (!here?.workspace) return undefined
  const tabs = await herdrList<HerdrTab>($, 'tab')
  if (!tabs) return undefined
  const openTabs = tabs.map(t => t.tab_id)
  const own = tabs.find(t => t.tab_id === here.tab)?.label ?? ''
  const workspace = tabs.filter(t => t.workspace_id === here.workspace)
  if (TICKET_TAB.test(own)) return { tickets: [], openTabs, isHidden: false, isCommander: false, label: own }
  if (!isCommander(own) && workspace.some(t => isCommander(t.label))) return { tickets: [], openTabs, isHidden: true, isCommander: false, label: own }
  const agents = await herdrList<HerdrAgent>($, 'agent')
  if (!agents) return undefined
  const mine = workspace.filter(t => t.tab_id !== here.tab && TICKET_TAB.test(t.label))
  const panes = mine.length > 0 ? ((await herdrList<HerdrPane>($, 'pane').catch(() => undefined)) ?? []) : []
  const tickets: Ticket[] = []
  for (const tab of mine) {
    const id = ticketLabel(tab.label).id
    const inTab = agents.filter(a => a.tab_id === tab.tab_id)
    // The agent with the ticket's name before a second agent in a split pane.
    const agent = inTab.find(a => a.name === id.toLowerCase()) ?? inTab[0]
    // A missing or half-written file is no board. A file of another tab is the board of an
    // older ticket whose pane id Herdr gave out again.
    const file = agent
      ? ((await $.fs
          .read(`${here.folder}/${agent.pane_id}.json`)
          .then(text => JSON.parse(String(text)))
          .catch(() => undefined)) as BoardFile | undefined)
      : undefined
    const board = file?.tab === tab.tab_id ? file : undefined
    // Herdr says idle while Claude waits for a background shell or agent: that agent still works.
    const isIdle = agent?.agent_status === 'idle' || agent?.agent_status === 'done'
    const screen = agent && isIdle ? await $.process.run(['herdr', 'agent', 'read', agent.pane_id, '--source', 'visible'], { timeoutMs: 5000 }) : undefined
    const status = screen?.exitCode === 0 && waitsForBackground(screen.stdout) ? 'working' : (agent?.agent_status ?? 'none')
    // The worktree shell that ship-ticket opens beside the agent.
    const shell = panes.find(p => p.tab_id === tab.tab_id && !p.agent)
    const folder = shell?.foreground_cwd ?? shell?.cwd
    tickets.push({
      tab: tab.tab_id,
      label: tab.label,
      status,
      token: board?.token ?? '',
      cards: board?.cards ?? [],
      question: board?.question ?? '',
      options: board?.options ?? [],
      pane: agent?.pane_id ?? '',
      branch: folder ? await branchOf($, folder) : '',
      activeAt: Math.max(board?.updatedAt ?? 0, board?.lastToolAt ?? 0),
      feed: board?.feed ?? [],
      idleReads: 0,
    })
  }
  return { tickets, openTabs, isHidden: false, isCommander: isCommander(own), label: own }
}

// The environment variable that gives a ticket's agent the pane of the session that opened it.
const LAUNCHER_ENV = 'KANBAN_LAUNCHER_PANE'

export type Member = { role: 'launcher' | 'ticket'; id: string; title: string; name: string; tab: string; status: string; branch: string; folder: string; isSelf: boolean }

// The name of each Claude session on this machine, by session id, as Claude Code lists them for
// its messages. Names are unique among live sessions: the name of an ended session can come again.
async function sessionNames($: EngineInterface) {
  const config = (await $.env.get('CLAUDE_CONFIG_DIR')) || `${await $.env.get('HOME')}/.claude`
  const folder = `${config}/sessions`
  const names = new Map<string, string>()
  const files = await $.fs.list(folder).catch(() => [])
  for (const f of files.filter(f => f.kind === 'file' && f.name.endsWith('.json'))) {
    const entry = await $.fs
      .read(`${folder}/${f.name}`)
      .then(text => JSON.parse(String(text)) as { sessionId?: string; name?: string })
      .catch(() => undefined)
    if (entry?.sessionId && entry.name) names.set(entry.sessionId, entry.name)
  }
  return names
}

// The sessions of this pane's batch, each with the name to message it by: the session that opened
// the ticket tabs, and each ticket tab of this workspace. A ticket's agent finds its launcher by
// the pane in its environment. Another session is the launcher when `isLauncher` says so, else the
// commander tab of the workspace is. Undefined outside Herdr, or when Herdr did not answer.
export async function readTeam($: EngineInterface, isLauncher: boolean): Promise<Member[] | undefined> {
  const here = await findPane($)
  if (!here?.workspace) return undefined
  const tabs = await herdrList<HerdrTab>($, 'tab')
  const agents = await herdrList<HerdrAgent>($, 'agent')
  if (!tabs || !agents) return undefined
  const panes = (await herdrList<HerdrPane>($, 'pane')) ?? []
  const names = await sessionNames($)
  const own = await $.session.id()
  // A file of another tab is of an older session whose pane id Herdr gave out again.
  const sessionOf = async (pane: string, tab: string) => {
    const file = (await $.fs
      .read(`${here.folder}/${pane}.json`)
      .then(text => JSON.parse(String(text)) as BoardFile)
      .catch(() => undefined))
    return file?.tab === tab ? file.session : undefined
  }
  const nameOf = async (pane: string, tab: string, fallback: string) => {
    const session = pane === here.pane ? own : await sessionOf(pane, tab)
    return (session && names.get(session)) || fallback
  }
  const ownLabel = tabs.find(t => t.tab_id === here.tab)?.label ?? ''
  const isTicket = TICKET_TAB.test(ownLabel)
  const commander = tabs.find(t => t.workspace_id === here.workspace && isCommander(t.label))
  const launcherPane = isTicket ? await $.env.get('KANBAN_LAUNCHER_PANE')
    : isLauncher ? here.pane
    : agents.find(a => a.tab_id === commander?.tab_id)?.pane_id
  const team: Member[] = []
  const launcherAgent = agents.find(a => a.pane_id === launcherPane)
  if (launcherPane && (launcherAgent || !isTicket)) {
    const tab = launcherAgent?.tab_id ?? here.tab ?? ''
    const label = tabs.find(t => t.tab_id === tab)?.label ?? ''
    team.push({ role: 'launcher', id: '', title: label, name: await nameOf(launcherPane, tab, ''), tab, status: launcherAgent?.agent_status ?? '', branch: '', folder: '', isSelf: launcherPane === here.pane })
  }
  for (const tab of tabs.filter(t => t.workspace_id === here.workspace && TICKET_TAB.test(t.label))) {
    const { id, title } = ticketLabel(tab.label)
    const inTab = agents.filter(a => a.tab_id === tab.tab_id)
    const agent = inTab.find(a => a.name === id.toLowerCase()) ?? inTab[0]
    const shell = panes.find(p => p.tab_id === tab.tab_id && !p.agent)
    const folder = shell?.foreground_cwd ?? shell?.cwd ?? ''
    team.push({
      role: 'ticket',
      id,
      title,
      // A tab with no agent has no session to message.
      name: agent ? await nameOf(agent.pane_id, tab.tab_id, id) : '',
      tab: tab.tab_id,
      status: agent?.agent_status ?? 'none',
      branch: folder ? await branchOf($, folder) : '',
      folder,
      isSelf: tab.tab_id === here.tab,
    })
  }
  return team
}

// The team as the agent reads it from the team tool.
export function teamText(team: Member[] | undefined) {
  if (!team) return 'Run this tool in a Claude Code session inside Herdr.'
  if (!team.some(m => m.role === 'ticket')) return 'This workspace has no ticket tabs.'
  const line = (m: Member) => {
    const who = m.role === 'launcher' ? `launcher (tab "${m.title}")` : `${m.id}: ${m.title}`
    const name = m.name ? `name "${m.name}"` : 'no session name found'
    const where = [m.status && `agent ${m.status}`, m.branch && `branch ${m.branch}`, m.folder && `folder ${m.folder}`].filter(Boolean).join(', ')
    return `- ${who} · ${m.isSelf ? 'you' : name}${where ? ` · ${where}` : ''}`
  }
  return [
    'The sessions of this batch. Send a message with the SendMessage tool, to: the name.',
    ...team.map(line),
  ].join('\n')
}

// True when Claude waits for background work. Only two lines of the screen tell it: the last
// status line ("✻ Waiting for 2 background agents to finish", "✻ ... · 1 shell still running")
// and the footer ("⏵⏵ auto mode on · 1 shell"). Other text can quote these words.
export function waitsForBackground(screen: string) {
  const lines = screen.split('\n')
  const status = lines.filter(l => /^ *✻ /.test(l)).pop() ?? ''
  const footer = lines.filter(l => /^ *(-- [A-Z]+ -- )?⏵⏵ /.test(l)).pop() ?? ''
  return /Waiting for \d+ background|\d+ shells? still running/.test(status) || /· \d+ shells?\b/.test(footer)
}

// An agent read idle once can be between two tool calls; idle on this many reads in a row, it stopped.
export const SETTLED_READS = 2

// What the board shows for a ticket: a card in the lane of its furthest open step, waiting when
// its agent is blocked, or stopped before its work is done (it asked a question), or a step of it
// waits on the person. An agent with no board and no question that stops waits for its first
// prompt: it is ready, not waiting. `lead` is the step it works on; `failing`, a check that failed.
// An agent at work is not finished, also when each step on its board is done: a board can hold
// only the reviews of the ticket.
export function ticketView(t: Ticket) {
  const steps = t.cards.filter(c => !isGroupId(c.id))
  const open = steps.filter(c => c.column !== 'done')
  const lead =
    open.find(c => c.column === 'doing') ??
    open.reduce<Card | undefined>((far, c) => (far && laneIndex(far.lane) >= laneIndex(c.lane) ? far : c), undefined)
  const lane: Lane = lead?.lane ?? (steps.length === 0 ? 'queued' : t.status === 'working' ? 'doing' : 'done')
  const isSettled = t.idleReads >= SETTLED_READS
  const isStopped = isSettled && lane !== 'done' && (steps.length > 0 || t.question !== '')
  const isWaiting = t.status === 'blocked' || isStopped || open.some(c => c.column === 'waiting')
  const card: Card = { id: `tab:${t.tab}`, title: t.label, column: isWaiting ? 'waiting' : lane, lane, kind: 'task', agents: [], movedAt: 0 }
  // Why it waits: the note of the step that waits on the person.
  const reason = open.find(c => c.column === 'waiting' && c.note)?.note
  return { card, lead, failing: open.find(c => c.failing)?.failing, reason }
}

export async function focusTab($: EngineInterface, tab: string) {
  await $.process.run(['herdr', 'tab', 'focus', tab], { timeoutMs: 5000 })
}

type HerdrReply = {
  result?: { root_pane?: { pane_id: string }; workspace?: { workspace_id: string }; tab?: { tab_id: string }; pane?: { pane_id: string }; tabs?: HerdrTab[] }
  error?: { code?: string; message?: string }
}

// Runs a herdr command and reads its JSON reply. A failed command, or a reply with an error,
// throws with herdr's message and code.
async function herdr($: EngineInterface, argv: string[], timeoutMs = 5000): Promise<HerdrReply> {
  const ran = await $.process.run(['herdr', ...argv], { timeoutMs })
  let reply: HerdrReply = {}
  try {
    reply = (JSON.parse(ran.stdout || '{}') as HerdrReply | null) ?? {}
  } catch {
    // A reply that is not JSON: the exit code decides.
  }
  if (ran.exitCode !== 0 || reply.error) {
    throw Object.assign(new Error(reply.error?.message ?? (ran.stderr.trim() || `herdr ${argv.slice(0, 2).join(' ')} failed`)), {
      code: reply.error?.code,
    })
  }
  return reply
}

// Makes this session's tab the commander of its workspace, or a plain tab again: adds or removes
// the mark in front of its label. With a name, the label becomes that name.
export async function markCommander($: EngineInterface, isOn: boolean, name: string) {
  const here = await findPane($)
  if (!here?.tab) return 'Run /kanban commander in a Claude Code session inside Herdr.'
  try {
    const tabs = (await herdr($, ['tab', 'list'])).result?.tabs ?? []
    const label = tabs.find(t => t.tab_id === here.tab)?.label
    if (label === undefined) return 'Herdr does not list this tab.'
    if (TICKET_TAB.test(label)) return 'This tab belongs to a ticket. Make the tab that launches tickets the commander.'
    if (!isOn && !isCommander(label)) return 'This tab is not a commander.'
    const plain = (name || label).replace(COMMANDER, '').trim() || 'commander'
    const next = isOn ? `⌘ ${plain}` : plain
    if (next !== label) await herdr($, ['tab', 'rename', here.tab, next])
    return isOn
      ? `This tab (${next}) is the commander: only it shows the ticket tabs of this workspace.`
      : `This tab (${next}) is no longer a commander.`
  } catch (error) {
    return `Herdr refused: ${(error as Error).message}`
  }
}

// Opens a tab for a ticket in this pane's workspace, "ABC-123: Title": a shell on the left and
// Claude on the right, named after the ticket. A prompt goes to Claude as typed input, never
// through a shell: herdr quotes for sh, and fish reads those quotes in a different way. A ticket
// that has a tab already gets that tab focused. Returns what happened, for the person.
export async function openTicketTab($: EngineInterface, ticket: { id: string; title: string; cwd: string; prompt: string }) {
  const here = await findPane($)
  if (!here?.workspace) return 'Run /kanban open in a Claude Code session inside Herdr.'
  const configDir = await $.env.get('CLAUDE_CONFIG_DIR')
  const env = configDir ? ['--env', `CLAUDE_CONFIG_DIR=${configDir}`] : []
  const label = `${ticket.id}: ${ticket.title}`
  let tab: string | undefined
  try {
    const tabs = (await herdr($, ['tab', 'list'])).result?.tabs ?? []
    if (TICKET_TAB.test(tabs.find(t => t.tab_id === here.tab)?.label ?? '')) {
      return 'This tab belongs to a ticket. Open tickets from the session that launches them.'
    }
    // Herdr names each agent once in all workspaces, so a ticket open in any workspace is open.
    const open = tabs.find(t => ticketLabel(t.label).id === ticket.id)
    if (open) {
      await herdr($, ['tab', 'focus', open.tab_id])
      return `${ticket.id} has a tab already (${open.tab_id}). Herdr shows it now.`
    }
    const made = await herdr($, ['tab', 'create', '--workspace', here.workspace, '--cwd', ticket.cwd, '--label', label, '--no-focus', ...env])
    tab = made.result?.tab?.tab_id
    const shell = made.result?.root_pane?.pane_id
    if (!tab || !shell) throw new Error('Herdr made no tab.')
    // The agent knows the pane of the session that opened it: its team lists that session.
    const launcher = ['--env', `${LAUNCHER_ENV}=${here.pane}`]
    const agent = (await herdr($, ['pane', 'split', shell, '--direction', 'right', '--cwd', ticket.cwd, '--no-focus', ...env, ...launcher])).result?.pane?.pane_id
    if (!agent) throw new Error('Herdr made no pane for the agent.')
    return (await startClaude($, { pane: agent, name: ticket.id.toLowerCase(), session: ticket.id, prompt: ticket.prompt, opened: `Opened ${label} in tab ${tab}` })).text
  } catch (error) {
    // A tab with no agent would stand for the ticket and block the next try.
    if (tab) await herdr($, ['tab', 'close', tab]).catch(() => undefined)
    return `Herdr refused: ${(error as Error).message}`
  }
}

// Opens a workspace for an operation, for example a batch of tickets, in this session's folder:
// one commander tab "⌘ Name" with a new Claude that gets the prompt. The tickets that this Claude
// opens get their tabs in the new workspace, and its board shows them. Herdr then shows the workspace.
export async function openOperation($: EngineInterface, operation: { name: string; cwd: string; prompt: string }) {
  const here = await findPane($)
  if (!here) return 'Run /kanban operation in a Claude Code session inside Herdr.'
  const configDir = await $.env.get('CLAUDE_CONFIG_DIR')
  const env = configDir ? ['--env', `CLAUDE_CONFIG_DIR=${configDir}`] : []
  const label = operation.name.replace(COMMANDER, '').trim()
  if (!label) return 'Give the operation a name.'
  let workspace: string | undefined
  try {
    const tabs = (await herdr($, ['tab', 'list'])).result?.tabs ?? []
    if (TICKET_TAB.test(tabs.find(t => t.tab_id === here.tab)?.label ?? '')) {
      return 'This tab belongs to a ticket. Open operations from a session that is not a ticket.'
    }
    const made = await herdr($, ['workspace', 'create', '--cwd', operation.cwd, '--label', label, '--no-focus', ...env])
    workspace = made.result?.workspace?.workspace_id
    const tab = made.result?.tab?.tab_id
    const pane = made.result?.root_pane?.pane_id
    if (!workspace || !tab || !pane) throw new Error('Herdr made no workspace.')
    await herdr($, ['tab', 'rename', tab, `⌘ ${label}`])
    // Herdr names each agent once, with 1 to 32 lowercase letters, digits and '-', a letter first.
    // The workspace id keeps the name unique, and the prefix keeps it apart from a ticket's agent.
    const name = `op-${workspace}-${label}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32).replace(/-+$/, '')
    const started = await startClaude($, { pane, name, session: label, prompt: operation.prompt, opened: `Opened the operation ${label} in workspace ${workspace}` })
    // Claude that waits for the person, or is slow to start, keeps the workspace.
    if (started.failure && started.failure !== 'agent_not_ready' && started.failure !== 'timeout') throw new Error(`Claude did not start: ${started.message}`)
    await herdr($, ['workspace', 'focus', workspace]).catch(() => undefined)
    return started.text
  } catch (error) {
    // A workspace with no commander is of no use.
    if (workspace) await herdr($, ['workspace', 'close', workspace]).catch(() => undefined)
    return `Herdr refused: ${(error as Error).message}`
  }
}

// Starts Claude in a shell pane, and types the prompt into it. Each failure returns and keeps the
// pane: Claude can still be starting, or wait for the person. `opened` starts each answer. A
// failure to start also gives herdr's code and message.
// `session` is the name of the Claude session: other sessions send it messages by that name.
async function startClaude($: EngineInterface, agent: { pane: string; name: string; session: string; prompt: string; opened: string }): Promise<{ text: string; failure?: string; message?: string }> {
  // Claude reads a backslash at the end of a line as "go on to the next line".
  const prompt = agent.prompt.trim().replace(/\\+$/, '').trim()
  const left = prompt ? ` Send it this prompt yourself: ${prompt}` : ''
  try {
    await herdr($, ['agent', 'start', agent.name, '--kind', 'claude', '--pane', agent.pane, '--timeout', '60000', '--', '--name', agent.session], 70_000)
  } catch (error) {
    const failure = (error as { code?: string }).code ?? 'failed'
    const { message } = error as Error
    const text = `${agent.opened}, but ${failure === 'agent_not_ready' ? 'Claude waits for you there (for example, to trust the folder)' : `Claude did not start: ${message}`}.${left}`
    return { text, failure, message }
  }
  if (!prompt) return { text: `${agent.opened}.` }
  try {
    await herdr($, ['agent', 'prompt', agent.pane, prompt])
  } catch (error) {
    return { text: `${agent.opened}, but the prompt did not go: ${(error as Error).message}` }
  }
  return { text: `${agent.opened}, with: ${prompt}` }
}

// The dialog open at the bottom of an agent's screen: from the second rule line above its footer
// to the footer. Only Claude Code's question dialog ends with "Enter to select"; a permission
// prompt, where `1` is Yes, does not. Empty when no question dialog is open.
const RULE = /^\s*─{10,}/
export function openQuestion(screen: string) {
  const lines = screen.split('\n')
  let end = lines.length - 1
  while (end >= 0 && (lines[end] ?? '').trim() === '') end--
  if (!/Enter to select/i.test(lines[end] ?? '')) return ''
  let start = end
  let rules = 0
  while (start > 0 && rules < 2) if (RULE.test(lines[--start] ?? '')) rules++
  if (rules < 2) return ''
  return lines.slice(start, end + 1).join('\n')
}

// Answers the open question of a ticket's agent with the key of a choice: `1` picks the first.
// Herdr also says `blocked` for a permission prompt, where `1` is Yes. So the key goes only while
// the ticket still publishes this question, and the dialog open on its screen shows this question
// with this choice under its number.
export async function answerTicket($: EngineInterface, t: Ticket, choice: number) {
  const here = await findPane($)
  const file = here
    ? ((await $.fs
        .read(`${here.folder}/${t.pane}.json`)
        .then(text => JSON.parse(String(text)))
        .catch(() => undefined)) as BoardFile | undefined)
    : undefined
  if (file?.tab !== t.tab || file.question !== t.question || (file.options ?? []).join('\n') !== t.options.join('\n')) return false
  const got = await $.process.run(['herdr', 'agent', 'get', t.pane], { timeoutMs: 5000 })
  if (got.exitCode !== 0) return false
  const status = (JSON.parse(got.stdout) as { result?: { agent?: { agent_status?: string } } }).result?.agent?.agent_status
  if (status !== 'blocked') return false
  const read = await $.process.run(['herdr', 'pane', 'read', t.pane, '--source', 'visible'], { timeoutMs: 5000 })
  const flat = (text: string) => text.replace(/\s+/g, ' ').trim()
  const dialog = flat(openQuestion(read.stdout))
  const asked = flat(t.question).replace(/…$/, '').slice(0, 40)
  const label = flat(t.options[choice] ?? '').slice(0, 30)
  if (read.exitCode !== 0 || !asked || !label || !dialog.includes(asked) || !dialog.includes(`${choice + 1}. ${label}`)) return false
  const sent = await $.process.run(['herdr', 'agent', 'send-keys', t.pane, String(choice + 1)], { timeoutMs: 5000 })
  return sent.exitCode === 0
}

// A text as one plain line, with no markdown marks, cut to max characters.
export function plainText(text: string, max: number): string {
  const plain = text
    .replace(/^\s*(?:[-*>]|#+(?=\s)|\d+\.)\s*/gm, '')
    .replace(/[*`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain
}

// The question in an agent's last answer, as one plain line: its last paragraph that ends in a
// question mark, else its last paragraph. A list of the choices can follow the question. A
// heading or a code block is no question.
// A paragraph that asks: it ends in a question mark, also in bold or before a short note in
// brackets ("Go on? (yes/no)"), or its first line does and only list items follow in it.
const isListItem = (p: string) => /^\s*(?:[-*]|\d+[.)])\s/.test(p)
const endsInQuestion = (line: string) => /\?(?:\*{1,2}|_{1,2})?(?:\s*\([^()]{1,40}\))?\s*$/.test(line.trim())
const asks = (p: string) => {
  if (/^\s*(#+\s|```|    )/.test(p)) return false
  const [first = '', ...rest] = p.trim().split('\n')
  return endsInQuestion(p) || (endsInQuestion(first) && rest.length > 0 && rest.every(isListItem))
}
export const lastAsk = (answer: string) => {
  const paragraphs = answer.trim().split(/\n\s*\n/)
  return plainText(paragraphs.findLast(asks) ?? paragraphs.at(-1) ?? '', 200)
}

// The question that an answer stops on, or '': its last paragraph that asks. Notes and the details
// of the choices can follow the question. A question inside a paragraph that goes on is no question.
export const closingAsk = (answer: string) => {
  const ask = answer.trim().split(/\n\s*\n/).findLast(asks)
  return ask ? plainText(ask, 200) : ''
}
