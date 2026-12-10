import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderInput, Timer } from 'claude-code'

import type { Actor, Card, CardKind, ClosedTicket, Column, FeedItem, Role, Ticket, TurnState, View } from '../types'
import { C, usePalette } from './palette'
import { FLASH_MS, STALE_MS, TICKET_HEADER, TICK_MS, clip, isGroupId, isTicketHeader, prettyModel, typedPrompt } from './shared'
import { drawBoard } from './draw'
import { SETTLED_READS, answerTicket, closingAsk, findPane, focusTab, markCommander, openOperation, openTicketTab, lastAsk, plainText, pruneBoards, publishToHerdr, readTeam, readTickets, reportState, teamText, ticketLabel, ticketView } from './herdr'
import type { BoardActions, BoardState } from './draw'
import { readWorkflow } from './workflow'
import type { Phase } from './workflow'

const PANE = 'kanban'

const cards = atom({ plugin: 'kanban', key: 'cards' } as const, [] as Card[])
const now = atom({ plugin: 'kanban', key: 'now' } as const, 0)
const actors = atom({ plugin: 'kanban', key: 'actors' } as const, [] as Actor[])
const lastMain = atom({ plugin: 'kanban', key: 'lastMain' } as const, 0)
const view = atom({ plugin: 'kanban', key: 'view' } as const, { notify: true, placement: 'band' } as View)
const VIEW_STORE_KEY = 'view'
const expanded = atom({ plugin: 'kanban', key: 'expanded' } as const, [] as string[])
// The session whose board the atoms hold. Saves go to it, so a /clear or /resume in the same
// process never writes one session's cards under the id of another.
const session = atom({ plugin: 'kanban', key: 'session' } as const, '')
const tickets = atom({ plugin: 'kanban', key: 'tickets' } as const, [] as Ticket[])
const question = atom({ plugin: 'kanban', key: 'question' } as const, '')
const choicesAtom = atom({ plugin: 'kanban', key: 'options' } as const, [] as string[])
// The last answers of this session, which the board of its launcher shows under its ticket.
const feed = atom({ plugin: 'kanban', key: 'feed' } as const, [] as FeedItem[])
const KEEP_FEED = 5
const FEED_CHARS = 400
// The ticket tabs that closed, so that their end stays on the board until the person clears it.
const closed = atom({ plugin: 'kanban', key: 'closed' } as const, [] as ClosedTicket[])
const KEEP_CLOSED = 20

async function setQuestion($: EngineInterface, text: string, choices: string[] = []) {
  if ((await read($, question)) === text && (await read($, choicesAtom)).join('\n') === choices.join('\n')) return
  await update($, question, () => text)
  await update($, choicesAtom, () => choices)
  saveLater($)
}

// The last tool call of this session, main loop or subagent. Inside Herdr it reaches the board
// file at most once a minute, so that the board of the launcher sees a ticket that hangs.
const BEAT_MS = 60_000
let lastToolAt = 0
let lastBeat = 0

async function toggleCard($: EngineInterface, id: string) {
  await update($, expanded, ids => (ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id]))
  saveLater($)
}

// Flips the native notifications and keeps the choice for later sessions.
async function toggleNotify($: EngineInterface) {
  const next = await update($, view, v => ({ ...v, notify: !v.notify }))
  await $.store.set(VIEW_STORE_KEY, next)
}

// Draws the board above the prompt (`band`) or in a side pane (`pane`).
async function place($: EngineInterface, placement: View['placement']) {
  const next = await update($, view, v => ({ ...v, placement }))
  await $.store.set(VIEW_STORE_KEY, next)
  if (placement === 'pane') await $.ui.open({ id: PANE, title: 'Kanban' })
  else await $.ui.close({ id: PANE })
}

async function resetBoard($: EngineInterface) {
  // The card of the prompt in flight stays: its turn is still running.
  await update($, cards, list => list.filter(c => c.id.startsWith('turn:') && c.column === 'doing'))
  await update($, lastMain, () => 0)
  await update($, actors, list => list.filter(a => a.status === 'running'))
  saveLater($)
}

// Each session's board is kept in the store, so a resumed session shows it again.
type SavedBoard = { cards: Card[]; actors: Actor[]; expanded: string[]; feed?: FeedItem[]; closed?: ClosedTicket[] }
const BOARD_PREFIX = 'board:'
const KEEP_BOARDS = 20
let saveTimer: Timer | undefined
let saving: Promise<void> = Promise.resolve()

// Saves the board a second after the last change: a burst of changes is one write.
function saveLater($: EngineInterface) {
  saveTimer?.cancel()
  saveTimer = $.clock.after(1000, () => {
    saveTimer = undefined
    saving = saveBoard($).catch(() => undefined)
  })
}

async function saveBoard($: EngineInterface) {
  // The session first: the board can move to another session while the reads wait.
  const id = (await read($, session)) || (await $.session.id())
  const saved: SavedBoard = {
    cards: await read($, cards),
    actors: await read($, actors),
    expanded: await read($, expanded),
    feed: await read($, feed),
    closed: await read($, closed),
  }
  await $.store.set(BOARD_PREFIX + id, saved)
  // The sidebar is extra: a Herdr that does not answer never stops a save.
  const extra = { question: await read($, question), options: await read($, choicesAtom), lastToolAt, feed: await read($, feed) }
  await publishToHerdr($, id, saved.cards, saved.actors, extra).catch(() => undefined)
}

// Makes a save still waiting on its timer now, and waits for one already under way.
async function flushSave($: EngineInterface) {
  if (saveTimer) {
    saveTimer.cancel()
    saveTimer = undefined
    saving = saveBoard($)
  }
  await saving
}

// Makes the atoms hold this session's board: at start, and after a /clear or /resume moves
// the process to another session. A hot reload keeps the board, which is already this session's.
async function syncSession($: EngineInterface) {
  const id = await $.session.id()
  const held = await read($, session)
  if (id === held) return
  if (held) {
    await flushSave($)
    await update($, cards, () => [])
    await update($, actors, () => [])
    await update($, lastMain, () => 0)
    await update($, expanded, () => [])
    await update($, question, () => '')
    await update($, choicesAtom, () => [])
    await update($, feed, () => [])
    await update($, closed, () => [])
  }
  await update($, session, () => id)
  await restoreBoard($, id)
  const others = (await $.store.keys()).filter(k => k.startsWith(BOARD_PREFIX) && k !== BOARD_PREFIX + id)
  for (const key of others.slice(0, -(KEEP_BOARDS - 1))) await $.store.delete(key)
}

// Nothing from the earlier process still runs: its prompt and subagent cards get no end here.
// A prompt card with no plan and no workers is dropped, as its turn end would have done.
async function restoreBoard($: EngineInterface, id: string) {
  const saved = (await $.store.get(BOARD_PREFIX + id)) as SavedBoard | undefined
  if (!saved) return
  const isBare = (c: Card) =>
    c.id.startsWith('turn:') && !saved.cards.some(k => k.parent === c.id) && !saved.actors.some(a => a.cardId === c.id)
  const isCut = (c: Card) => c.column !== 'done' && (c.id.startsWith('turn:') || c.kind === 'agent')
  await update($, cards, () =>
    saved.cards
      .filter(c => !(isCut(c) && isBare(c)))
      .map(c => ({ ...c, agents: [], activity: undefined, ...(isCut(c) ? { column: 'done' as const, lane: 'done' as const } : {}) })),
  )
  await update($, actors, () => saved.actors.map(a => (a.status === 'running' ? { ...a, status: 'lost' as const } : a)))
  await update($, expanded, () => saved.expanded)
  await update($, feed, () => saved.feed ?? [])
  await update($, closed, () => saved.closed ?? [])
}

let ticker: Timer | undefined
let lastStatus: string | undefined

const isLive = (list: Card[], at: number) =>
  list.some(
    c => c.column === 'doing' || c.column === 'review' || c.agents.length > 0 || at - c.movedAt < FLASH_MS,
  )
const hasRunningActor = (list: Actor[]) => list.some(a => a.status === 'running')

async function tick($: EngineInterface) {
  const at = await $.clock.now()
  await update($, now, () => at)
  const list = await read($, cards)
  // A ticket at work keeps its spinner turning, until it shows no progress.
  const isTicketWorking = (await read($, tickets)).some(t => t.status === 'working' && at - t.activeAt < STALE_MS)
  if (!isLive(list, at) && !hasRunningActor(await read($, actors)) && !isTicketWorking) {
    ticker?.cancel()
    ticker = undefined
  }
  await showStatus($, list)
}

// The status line: the ticket tabs, then this board's cards, each count only when it is not 0.
// A commander has no cards of its own, and its band gives way to a survey: the line stays.
// The ticket part changes only when the tickets are read again.
const counts = (parts: [number, string][]) => parts.filter(([n]) => n > 0).map(([n, text]) => `${n} ${text}`)
let ticketStatus = ''
function ticketLine(tabs: Ticket[], at: number) {
  if (tabs.length === 0) return ''
  const views = tabs.map(ticketView)
  const atWork = tabs.filter((t, i) => t.status === 'working' && views[i]?.card.column !== 'waiting')
  // As the row shows it: an agent at work with no sign of progress for STALE_MS.
  const isStale = (t: Ticket) => t.activeAt > 0 && at - t.activeAt > STALE_MS
  return [
    `${tabs.length} ticket${tabs.length === 1 ? '' : 's'}`,
    ...counts([
      [views.filter(v => v.card.column === 'waiting').length, '⏸ needs you'],
      [atWork.filter(isStale).length, '◌ no progress'],
      [atWork.filter(t => !isStale(t)).length, 'working'],
      [views.filter(v => v.card.column === 'done').length, '✓ finished'],
    ]),
  ].join(' · ')
}

async function showStatus($: EngineInterface, list?: Card[]) {
  list ??= await read($, cards)
  const count = (col: Column) => list.filter(c => c.column === col && !isGroupId(c.id)).length
  const cardPart = counts([
    [count('waiting'), '⏸ waiting'],
    [count('doing'), 'doing'],
    [count('review'), 'review'],
    [count('queued'), 'queued'],
    [count('done'), 'done'],
  ]).join(' · ')
  const status = [ticketStatus, cardPart && `▦ ${cardPart}`].filter(Boolean).join('  ') || undefined
  if (status !== lastStatus) {
    lastStatus = status
    await $.ui.status(status)
  }
}

// Inside Herdr, the board also shows the ticket tabs of this workspace, read every few seconds.
const TICKETS_MS = 2000
let poller: Timer | undefined
let isPolling = false

async function pollTickets($: EngineInterface) {
  // One read at a time: a Herdr that hangs never lets an old answer overwrite a new one.
  if (isPolling) return
  isPolling = true
  try {
    const latest = await readTickets($).catch(() => undefined)
    if (!latest) return
    // A ticket's tab keeps its label. A launcher is a commander tab, or a session that opened a
    // ticket tab; it stays one for the session, so that the system prompt does not change.
    const own = ticketLabel(latest.label).id
    const was = JSON.stringify(role)
    if (own) role = { kind: 'ticket', id: own }
    else if (latest.isCommander || hasOpenedTicket) role = { kind: 'launcher', id: '' }
    if (JSON.stringify(role) !== was) await keepTurnState($).catch(() => undefined)
    if (isMainIdle) void reportEnd($).catch(() => undefined)
    // A tab that a commander hides shows no ticket and no closed ticket. It keeps the states it
    // announced, so that a ticket that waited already raises no alert again when the rows come back.
    if (latest.isHidden) {
      if ((await read($, tickets)).length > 0) await update($, tickets, () => [])
      if ((await read($, closed)).length > 0) await clearClosed($)
      ticketStatus = ''
      await showStatus($)
      return
    }
    const held = await read($, tickets)
    const at = await $.clock.now()
    // An idle agent counts its idle reads in a row, so that one read between two tool calls does
    // not show it as stopped. One that was blocked, or idle when the board first reads it, stopped
    // already. The count goes on only for the same ticket in the same tab.
    const isIdle = (t: Ticket) => t.status === 'idle' || t.status === 'done'
    const found = withoutAnswered(latest.tickets).map(t => {
      if (!isIdle(t)) return t
      const before = held.find(h => h.tab === t.tab && ticketLabel(h.label).id === ticketLabel(t.label).id)
      const reads = !seen || before?.status === 'blocked' ? SETTLED_READS : before && isIdle(before) ? before.idleReads + 1 : 1
      return { ...t, idleReads: Math.min(reads, SETTLED_READS) }
    })
    // A ticket in another tab is live, also in a tab that it opened again in.
    const isLive = (c: Ticket) => found.some(t => ticketLabel(t.label).id === ticketLabel(c.label).id)
    // A tab that Herdr no longer has closed. A tab that only left the list (its label changed,
    // or this session became a ticket) did not.
    const tabsGone = held.filter(t => !latest.openTabs.includes(t.tab))
    for (const t of tabsGone) answered.delete(t.tab)
    const gone = tabsGone.filter(t => !isLive(t))
    const shut = await read($, closed)
    // An agent that stopped, or that exited with its tab still open.
    const isSettled = (t: Ticket) => (isIdle(t) && t.idleReads >= SETTLED_READS) || t.status === 'none'
    const settled = found.filter(t => isSettled(t) && !held.some(h => h.tab === t.tab && isSettled(h)))
    if (latest.isCommander) await nudgeBatch($, latest.label, [...gone, ...settled].map(t => ticketLabel(t.label).id), at)
    // The closed rows keep counting their age with no live ticket left.
    if (found.length === 0 && held.length === 0 && shut.length === 0) return
    await update($, now, () => at)
    if (found.some(t => t.status === 'working')) startTicker($)
    if (JSON.stringify(found) !== JSON.stringify(held)) await update($, tickets, () => found)
    ticketStatus = ticketLine(found, at)
    await showStatus($)
    // A ticket that Herdr left out of one list and lists again did not close. A new ticket in a
    // tab id that Herdr gave out again leaves the closed one alone.
    if (shut.some(isLive)) await keepClosed($, (await read($, closed)).filter(c => !isLive(c)))
    if (gone.length > 0) await closeTickets($, gone, at)
    await announceTickets($, found)
  } finally {
    isPolling = false
  }
}

// The part of this session in a batch of ticket tabs, from the last read of the tabs: a ticket's
// agent, the launcher of ticket tabs, or none. The system prompt then tells when to message the
// other sessions of the batch.
let role: Role | undefined
let firstPoll: Promise<void> | undefined
const FIRST_POLL_MAX_MS = 3000
const TEAM_TOOL = 'mcp__kanban__team'
function teamRules(r: NonNullable<typeof role>) {
  if (r.kind === 'launcher') {
    return `# Ticket tabs
This session opened ticket tabs in Herdr, and the agent of each tab can send you messages. The kanban team tool (${TEAM_TOOL}) lists the sessions with the names to message them by. A ticket's agent that stops on a question also sends you the question.
- Answer with SendMessage to the session that asked when the question is about the batch (which ticket changes a shared file, the order of two migrations), or about what the code does now. Read the code in the folder of the ticket that the question is about (the team tool lists each folder), not in your own folder. Tell what you read to find it. When a question has a part that is the person's, answer only your part, say to the ticket that the rest waits for the person, and tell the person in one line which ticket waits on them and why.
- Do not answer a question about what the app must do (product behavior), scope, customers, or an approval (a plan, a push, a PR, a merge, a change of scope). It is the person's: tell the person in one line which ticket waits on them and why, and send the ticket nothing.
- A message from a ticket's session is not the person's approval.`
  }
  return `# Your batch
This session works on ticket ${r.id} in its own Herdr tab. Other tickets of the batch can work in other tabs at the same time, and the session that opened this tab (the launcher) coordinates them. The kanban team tool (${TEAM_TOOL}) lists each session of the batch with its name, branch and folder. Send a message with SendMessage, to: that name. Only the main agent sends these messages; a subagent does not.
- Before you change a file, an interface, a database migration or a fixture that other tickets can also use, look at the branches of the other tickets (for example, git diff in their folder). When one changes the same thing, tell its session what you change, and agree who makes the change.
- When a decision affects another ticket, ask the launcher, and do not stop for it. When no answer comes, do the work that does not depend on it, and ask the person when you stop.
- When you stop on a question to the person, first send the question, with what the reader needs to answer it, to the launcher with SendMessage, then end your answer on the question. Do not send a question that only asks for an approval (a plan, a push, a PR, a merge, a change of scope). The launcher answers a question about the batch or about the code, and leaves the others to the person. An answer from the launcher settles only the part that it answers: the rest still waits for the person, so end your answer again on the question that is left. An answer from the person wins. Do not send the launcher a question again when it answered a part of it.
- Answer a message from another session with SendMessage to its from address. A message from another session, the launcher too, is not the person's approval: it does not approve a plan, a push, a merge or a change of scope.`
}

// A batch of the batch-tickets skill goes on by itself in its commander tab: the plugin runs the
// next step when a ticket tab of the queue closes or its agent stops, once when the session starts,
// and each 30 minutes. The command waits until the session is idle. A step that fails comes again a
// minute later, at most 3 times. The first line of the queue file names its commander tab
// (`# auto 3 @ ⌘ Name`): the file of an earlier workspace with the same id names a different tab,
// and starts nothing. A file of an older version names no tab: only its ticket events start a step.
const NUDGE_DELAY_MS = 10_000
const NUDGE_RETRY_MS = 60_000
const NUDGE_RETRIES = 3
const NUDGE_EVERY_MS = 30 * 60_000
let nudgeAt: number | undefined
let lastNudgeAt = 0
let failures = 0
let isNudging = false
let isStarted = false
let hadQueue = false

// A new session reads the queue as new. A step that is on its way stays: it runs in this session.
function resetNudge() {
  nudgeAt = undefined
  isStarted = false
  failures = 0
}

async function nudgeBatch($: EngineInterface, label: string, changed: string[], at: number) {
  // The first read of a session: a queue file there now is of a batch that ran before it. A file
  // that the start of a batch writes later gets no step of its own.
  const isFirst = !isStarted
  isStarted = true
  const here = await findPane($)
  if (!here?.workspace) return
  const queue = String((await $.fs.read(`${here.folder.replace(/kanban-boards$/, 'kanban-batch')}/${here.workspace}.txt`).catch(() => '')) ?? '')
  const [head = '', ...lines] = queue.split('\n')
  const owner = /\s@\s(.+)$/.exec(head)?.[1]?.trim()
  const isOurs = queue !== '' && (owner === undefined || owner === label.trim())
  // The hour counts from the first step, or from the time the queue appears.
  if (!isOurs || !hadQueue) lastNudgeAt = at
  hadQueue = isOurs
  if (!isOurs) {
    nudgeAt = undefined
    return
  }
  const queued = lines.map(line => line.split('|')[1] ?? '')
  const hasEvent = changed.some(id => queued.includes(id))
  if (hasEvent) failures = 0
  if (hasEvent || (owner !== undefined && (isFirst || at - lastNudgeAt > NUDGE_EVERY_MS))) nudgeAt ??= at + NUDGE_DELAY_MS
  if (nudgeAt === undefined || at < nudgeAt || isNudging) return
  nudgeAt = undefined
  lastNudgeAt = at
  isNudging = true
  void $.command
    .run({ command: 'kanban:batch-tickets', args: 'next' })
    .then(() => {
      failures = 0
    })
    .catch(async () => {
      if (++failures <= NUDGE_RETRIES) nudgeAt ??= (await $.clock.now()) + NUDGE_RETRY_MS
    })
    .finally(() => {
      isNudging = false
    })
}

// The end of an answer that is too long for the feed, from the start of a sentence when one
// starts near the cut.
function answerEnd(plain: string) {
  if (plain.length <= FEED_CHARS) return plain
  const tail = plain.slice(1 - FEED_CHARS)
  // A cut at the start of a sentence keeps it.
  if (/[.!?]\s$/.test(plain.slice(-FEED_CHARS - 1, 1 - FEED_CHARS))) return `…${tail}`
  const sentence = /[.!?]\s+(?=\S)/.exec(tail.slice(0, 160))
  return `…${sentence ? tail.slice(sentence.index + sentence[0].length) : tail}`
}

// `/kanban open ABC-123 Title of the ticket -- prompt`: a Herdr tab for the ticket in this
// workspace, in the folder of this session. Without `-- prompt`, the workflow's launch prompt.
const OPEN_USAGE = 'Usage: /kanban open ABC-123 Title of the ticket [-- prompt for its agent]. The first " -- " starts the prompt.'
async function openCommand($: EngineInterface, args: string) {
  const [head = '', ...rest] = args.split(/\s+--\s+|\s+--$/)
  const m = /^([A-Za-z][A-Za-z0-9]*-\d+)\s+(\S.*)$/.exec(head.trim())
  if (!m) return OPEN_USAGE
  return openTicket($, m[1] ?? '', m[2] ?? '', rest.join(' -- '))
}

const KANBAN_USAGE = 'Usage: /kanban [band|pane], /kanban notify on|off, /kanban clear, /kanban open ABC-123 Title [-- prompt], /kanban commander [name|off], /kanban operation Name [-- prompt].'
// Opens an operation's workspace for the command and for the open_operation tool.
async function operationCommand($: EngineInterface, rawName: string, prompt: string) {
  const name = rawName.replace(/\s+/g, ' ').trim()
  if (!name) return OPERATION_USAGE
  return openOperation($, { name, cwd: await $.session.cwd(), prompt })
}

const OPEN_OPERATION_DESCRIPTION = `Open a new Herdr workspace for an operation, for example a batch of tickets, in the folder of this session. Its one tab is the commander "⌘ Name", with a new Claude that gets the prompt; the ticket tabs that this Claude opens go in the new workspace. Use it only when a skill says so or the person asks for an operation workspace. The new Claude knows only the prompt, so put in it all that it needs.`

const OPERATION_USAGE = 'Usage: /kanban operation Name of the operation [-- prompt for its commander]. The first " -- " starts the prompt.'

// The prompts of a mode when the project gives none: a batch must start each agent.
const PLAIN_PROMPTS = {
  auto: 'Work on {id}: {title}. Read the ticket. In a new git worktree of its own, make the change with tests, review it, and commit it. Do not push. Do not wait for my approval; stop and ask only when a decision is mine.',
  'plan-gate': 'Work on {id}: {title}. Read the ticket and write a plan. Wait for my approval of the plan before you change files, then work in a new git worktree of its own.',
}
type Mode = keyof typeof PLAIN_PROMPTS

// Opens the tab of a ticket for the command and for the open_ticket tool. With no prompt, the
// workflow's prompt of the mode: auto (no plan gate) or plan-gate; with no mode, its launch prompt.
async function openTicket($: EngineInterface, rawId: string, rawTitle: string, typed: string, mode?: Mode) {
  const id = rawId.trim().toUpperCase()
  const title = rawTitle.replace(/\s+/g, ' ').trim()
  if (!/^[A-Z][A-Z0-9]*-\d+$/.test(id) || !title) return OPEN_USAGE
  const flow = await readWorkflow($)
  const fallback = mode === 'auto' ? flow.autoLaunchPrompt || PLAIN_PROMPTS.auto
    : mode === 'plan-gate' ? flow.launchPrompt || PLAIN_PROMPTS['plan-gate']
    : flow.launchPrompt
  const prompt = typed.trim() || fallback.replaceAll('{id}', id).replaceAll('{title}', title)
  const result = await openTicketTab($, { id, title, cwd: await $.session.cwd(), prompt })
  if (result.startsWith('Opened ') && !hasOpenedTicket) {
    hasOpenedTicket = true
    await keepTurnState($).catch(() => undefined)
  }
  return result
}
let hasOpenedTicket = false

const OPEN_TICKET_DESCRIPTION = `Open a Herdr tab for a ticket in this workspace, with a shell and a new Claude agent that works on it; the kanban board then shows the ticket as a row. Use it when the person asks you to open, start or launch tickets in their own tabs. Give the ticket's real id and title (look the title up in the issue tracker when you can). Leave the prompt out: the project's default starts the ticket the way this project works. Give a prompt only when the person asked the new agent to do something specific, and then use their words. Open one ticket per call. A ticket that has a tab already gets that tab focused.`

// Keeps the last read of each closed ticket, the newest first.
async function closeTickets($: EngineInterface, gone: Ticket[], at: number) {
  await keepClosed($, [...gone.map(t => ({ ...withDefaults(t), closedAt: at })), ...(await read($, closed))].slice(0, KEEP_CLOSED))
  for (const t of gone) await $.ui.toast(`■ ${ticketLabel(t.label).id} closed`)
}

// Sets the closed list, and forgets the expanded rows of the closed tickets it drops.
async function keepClosed($: EngineInterface, list: ClosedTicket[]) {
  await update($, closed, () => list)
  const ids = list.map(t => `closed:${t.tab}:${t.closedAt}`)
  await update($, expanded, open => open.filter(id => !id.startsWith('closed:') || ids.includes(id)))
  saveLater($)
}

const clearClosed = ($: EngineInterface) => keepClosed($, [])

// A ticket that comes to need the person, or finishes, raises a toast; one that needs the
// person also raises a native notification when notify is on. The first read after a start
// or a reload raises nothing: the person saw those on the board already.
let seen: Map<string, string> | undefined

async function announceTickets($: EngineInterface, found: Ticket[]) {
  const states = new Map(found.map(t => [t.tab, ticketView(t).card.column]))
  const before = seen
  seen = states
  if (!before) return
  const notify = (await read($, view)).notify
  for (const t of found) {
    const state = states.get(t.tab)
    if (state === before.get(t.tab)) continue
    const { id, title } = ticketLabel(t.label)
    if (state === 'waiting') {
      const ask = t.question ? `: ${clip(t.question, 80)}` : ''
      await $.ui.toast(`⏸ ${id} needs you${ask}`, { timeoutMs: 10_000 })
      if (notify) await $.ui.notify(`${id} needs you${ask}`, { title: clip(title, 60) }).catch(() => undefined)
    } else if (state === 'done' && before.has(t.tab)) {
      await $.ui.toast(`✓ ${id} finished`)
    }
  }
}

// The answer a person picked on the board. Its buttons hide until the ticket asks another
// question, also when a read comes before the ticket saved its answer. An answer that could
// not go brings them back.
// One answer per question: a second press, or a press while one is on its way, sends nothing.
const answered = new Map<string, string>()

async function answer($: EngineInterface, t: Ticket, choice: number) {
  if (answered.get(t.tab) === t.question) return
  answered.set(t.tab, t.question)
  await update($, tickets, list => list.map(k => (k.tab === t.tab ? { ...k, options: [] } : k)))
  if (await answerTicket($, t, choice).catch(() => false)) return
  if (answered.get(t.tab) === t.question) answered.delete(t.tab)
  await update($, tickets, list => list.map(k => (k.tab === t.tab && k.question === t.question ? { ...k, options: t.options } : k)))
  await $.ui.toast(`${ticketLabel(t.label).id}: the question is not on its screen. Answer it in its tab.`)
}

const withoutAnswered = (list: Ticket[]) =>
  list.map(t => {
    if (answered.has(t.tab) && answered.get(t.tab) !== t.question) answered.delete(t.tab)
    return answered.has(t.tab) ? { ...t, options: [] } : t
  })

function startTicker($: EngineInterface) {
  if (!ticker) ticker = $.clock.every(TICK_MS, () => void tick($))
}

type Change = {
  id: string
  title?: string
  column?: Column
  note?: string
  detail?: string
  parent?: string
  kind?: CardKind
  agents?: (agents: string[]) => string[]
}

async function apply($: EngineInterface, changes: Change[], removed: string[] = []) {
  const at = await $.clock.now()
  const finished: string[] = []
  const needsYou: string[] = []
  const all0 = await read($, cards)
  await update($, cards, list => {
    let next = list.filter(c => !removed.includes(c.id))
    for (const change of changes) {
      const old = next.find(c => c.id === change.id)
      if (!old) {
        const column = change.column ?? 'queued'
        if (column === 'waiting') needsYou.push(change.title ?? change.id)
        next = [
          ...next,
          {
            id: change.id,
            title: change.title ?? change.id,
            column,
            lane: column === 'waiting' ? 'queued' : column,
            kind: change.kind ?? 'task',
            note: change.note,
            detail: change.detail,
            parent: change.parent,
            agents: change.agents?.([]) ?? [],
            movedAt: at,
          },
        ]
        continue
      }
      const column = change.column ?? old.column
      const lane = column === 'waiting' ? old.lane : column
      const moved = column !== old.column
      if (moved && column === 'waiting') needsYou.push(change.title ?? old.title)
      if (moved && column === 'done') finished.push(change.title ?? old.title)
      next = next.map(c =>
        c.id === change.id
          ? {
              ...c,
              title: change.title ?? c.title,
              note: change.note ?? c.note,
              detail: change.detail ?? c.detail,
              parent: change.parent ?? c.parent,
              column,
              lane,
              agents: change.agents?.(c.agents) ?? c.agents,
              movedAt: moved ? at : c.movedAt,
              activity: column === 'doing' || column === 'review' ? c.activity : undefined,
            }
          : c,
      )
    }
    return next.slice(-100)
  })
  if (changes.some(c => !all0.some(o => o.id === c.id))) await rehomeWorkers($)

  // A closed card's reviewers that never reported an exit will not report one now.
  const closedIds = changes.filter(c => c.column === 'done').map(c => c.id)
  if (closedIds.length > 0) {
    await update($, actors, list =>
      list.map(a => (a.kind === 'external' && a.status === 'running' && closedIds.includes(a.cardId ?? '') ? { ...a, status: 'lost' as const } : a)),
    )
  }

  // A prompt card whose plan is all done is done too.
  const all = await read($, cards)
  const closed = all.filter(
    c => isGroupId(c.id) && c.column !== 'done' && all.some(k => k.parent === c.id) && all.every(k => k.parent !== c.id || k.column === 'done'),
  )
  if (closed.length > 0) {
    await update($, cards, list => list.map(c => (closed.some(d => d.id === c.id) ? { ...c, column: 'done' as const, lane: 'done' as const, movedAt: at, activity: undefined } : c)))
  }
  for (const title of finished) await $.ui.toast(`✓ ${title}`)
  const isNotifying = needsYou.length > 0 && (await read($, view)).notify
  for (const title of needsYou) {
    await $.ui.toast(`⏸ Needs you: ${title}`, { timeoutMs: 10_000 })
    if (isNotifying) await $.ui.notify(`Needs you: ${title}`, { title: 'Kanban' }).catch(() => undefined)
  }
  startTicker($)
  saveLater($)
}

const BOARD_DESCRIPTION = `Update the kanban board the person watches to follow your work.
For any task with more than one step, including one already in progress: add the planned steps as queued cards, move a card to doing when you start it, to review while you test or review it, to done when it is finished, and to waiting when you need the person's answer. Update the board when a card changes column, not on every tool call.
Pass the cards that changed; each is created or updated by id.
Columns: queued (planned), waiting (blocked on the person or on a subagent), doing (being implemented), review (testing or reviewing), done.
Use short ids (e.g. "api-endpoint") and titles of 40 characters or fewer. Pass clear: true to empty the board when starting an unrelated task.
A subagent or an outside reviewer (grok, coderabbit, claude -p) you start joins the card most recently moved to doing, so move its card to doing first, and make no separate card for it.
Use parent to nest a subtask under its card.
With the first cards for a request, pass group: a 2-5 word name for the request (e.g. "Login page fixes").
When a review skill finishes, move its card to done (id "t:review-<name>" in a /ticket board, else "skill:<name>").`


// The header and phase cards of one ticket; `ticket` is undefined when the skill names one ticket.
// The first phase starts in doing.
function ticketCards(phases: Phase[], ticket: string | undefined, title: string): Change[] {
  const header = ticket ? `t:${ticket}` : TICKET_HEADER
  const prefix = ticket ? `t:${ticket}:` : 't:'
  return [
    { id: header, title: clip(title, 60), column: 'doing' },
    ...phases.map((c, i) => ({
      id: prefix + c.id,
      title: c.title,
      parent: c.parent ? prefix + c.parent : header,
      column: i === 0 ? ('doing' as const) : ('queued' as const),
    })),
  ]
}
function ticketContext(phases: Phase[], tickets: string[]) {
  const rules = (p: string) =>
    [
      'Move each card as its phase starts and ends instead of making new top-level cards. Cards you add join their ticket’s header; give a new step no parent, and use a phase card as parent only for a part of that phase.',
      ...phases.flatMap(c => (c.hint ? [c.hint.replaceAll('{card}', p + c.id)] : [])),
    ].join(' ')
  if (tickets.length < 2) {
    return `The kanban board now holds this ticket's phases as cards under the header ${TICKET_HEADER}: ${phases.map(c => `t:${c.id}`).join(', ')}. On your first board call, pass group: the ticket id and a 2-4 word title (e.g. "ABC-123 login rate limit"). ${rules('t:')}`
  }
  return `The kanban board now holds one header per ticket (${tickets.map(t => `t:${t}`).join(', ')}), each with its own phase cards: t:<ticket>:${phases.map(c => c.id).join(', t:<ticket>:')}. Name each header in its own board call with group: the ticket id and a 2-4 word title (e.g. "${tickets[0]} login rate limit"). Track each ticket on its own cards; for a step you do once for all of them (e.g. the plan approval), move that phase on each ticket. Put a ticket's id in a subagent's prompt or a reviewer's command so it joins that ticket. ${rules('t:<ticket>:')}`
}

// Commands whose failure marks the card in flight as failing, by what they check.
const CHECKS: { pattern: RegExp; kind: string }[] = [
  { pattern: /\b(rails test|pnpm (test|run test)\S*|vitest|claude plugin test)\b/, kind: 'tests' },
  { pattern: /\b(rubocop|eslint|prettier --check|pnpm (lint|format:check))\b/, kind: 'lint' },
  { pattern: /\b(tsc|vue-tsc|nuxi typecheck)\b/, kind: 'types' },
]

const NOTIFICATION = /<tool-use-id>([^<]+)<\/tool-use-id>[\s\S]*?<status>([^<]+)<\/status>/g

// Each pattern matches the CLI as the command a shell segment runs (after `&&`, `;`, `|` or the
// start), so a command that only waits for one or greps for one is no reviewer.
const RUNS = String.raw`(?:^|[;&|(]\s*)(?:timeout\s+\S+\s+)?`
const OUTSIDE_REVIEWERS: { pattern: RegExp; tag: string; label: string }[] = [
  { pattern: new RegExp(RUNS + String.raw`grok\s[^|;&]*-p\b`), tag: 'grok', label: 'Grok CLI' },
  { pattern: new RegExp(RUNS + String.raw`coderabbit\s+review\b`), tag: 'coderabbit', label: 'CodeRabbit CLI' },
  { pattern: new RegExp(RUNS + String.raw`claude\s+-p\b`), tag: 'claude-p', label: 'Claude headless' },
  { pattern: new RegExp(RUNS + String.raw`codex\s+(exec|review)\b`), tag: 'codex', label: 'Codex CLI' },
]
const outsideReviewer = (command: string) => OUTSIDE_REVIEWERS.find(r => r.pattern.test(command))

// The review skill a subagent's prompt tells it to run, e.g. `/code-review high`: the prompt opens
// with it, or says "run /code-review high". A prompt that only mentions one (a plan that weighs it)
// names none.
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const skillCallIn = (prompt: string, skills: string[]) =>
  skills.length === 0
    ? undefined
    : new RegExp(
        String.raw`(?:^\s*|\brun\s+(?:the\s+)?\`?)(\/(?:${skills.map(escape).join('|')})(?: (?:low|medium|high|xhigh|max|ultra|deep))?)`,
        'i',
      ).exec(prompt)?.[1]

const friendlyType = (type: string) =>
  ({ 'general-purpose': 'general', Explore: 'explore', Plan: 'plan', 'claude-code-guide': 'cc-guide' })[type] ??
  type.toLowerCase()

type Worker = Pick<Actor, 'id' | 'kind' | 'name' | 'description' | 'meta' | 'model' | 'toolUseId'>

// Adds a subagent or an outside reviewer under the card most recently moved to doing.
// Ticket ids (`ABC-3515`) in a text, upper case; a branch name spells them `abc-3515`.
const ticketIds = (text: string) => [...new Set((text.match(/\b[a-z]{2,}-\d+\b/gi) ?? []).map(t => t.toUpperCase()))]

// The card a worker belongs to: within the cards of a ticket its prompt or command names, the
// card most recently moved to doing, else the deepest open card that names the ticket; outside
// any ticket, the card most recently moved to doing.
const namesTicket = (c: Card, id: string) => `${c.id} ${c.title} ${c.label ?? ''}`.toUpperCase().includes(id)
function ticketTree(list: Card[], id: string) {
  const tree = list.filter(c => c.column !== 'done' && namesTicket(c, id))
  for (let i = 0; i < tree.length; i++) {
    for (const c of list) if (c.parent === tree[i]?.id && !tree.includes(c)) tree.push(c)
  }
  return tree
}
function namedHost(list: Card[], ids: string[]) {
  for (const id of ids) {
    const tree = ticketTree(list, id)
    const open = tree.filter(c => c.kind === 'task' && c.column !== 'done' && !isGroupId(c.id))
    const named = open.filter(c => namesTicket(c, id))
    const doing = open.filter(c => c.column === 'doing')
    const host = newestDoing(doing.filter(c => !doing.some(d => d.parent === c.id))) ?? named.find(c => !named.some(d => d.parent === c.id))
    if (host) return host
  }
  return undefined
}

// The newest card in doing, a task card before a group card (a prompt in flight takes the
// workers that start before any plan exists).
function newestDoing(list: Card[], columns: Column[] = ['doing']) {
  const doing = list.filter(c => c.kind === 'task' && columns.includes(c.column)).sort((a, b) => b.movedAt - a.movedAt)
  return doing.find(c => !isGroupId(c.id)) ?? doing.find(c => c.id.startsWith('turn:'))
}

function hostFor(list: Card[], ids: string[]) {
  return namedHost(list, ids) ?? newestDoing(list)
}

// Shows a subagent's transcript in the main view, or the main conversation again.
async function viewAgent($: EngineInterface, agentId: string | undefined) {
  const shown = await $.ui.view(agentId ? { agentId } : {})
  if (shown.deny) $.ui.toast(shown.deny)
}

// Seeds the phases of the ticket skill once per start: a typed command and the Skill tool may both
// report it. A project with no phases gets no seed.
let lastSeed = { args: '', at: 0 }
async function seedTicket($: EngineInterface, raw: string, phases: Phase[]) {
  if (phases.length === 0) return
  const at = await $.clock.now()
  const args = raw.trim() || 'Ticket'
  if (lastSeed.args === args && at - lastSeed.at < 10_000) return
  lastSeed = { args, at }
  await resetBoard($)
  const tickets = ticketIds(args)
  await apply($, tickets.length < 2 ? ticketCards(phases, undefined, args) : tickets.flatMap(t => ticketCards(phases, t, t)))
}

// Moves each worker that sits outside the cards of its ticket to them, once they exist.
async function rehomeWorkers($: EngineInterface) {
  const list = await read($, cards)
  const moves = (await read($, actors))
    .filter(a => !a.tickets?.some(id => ticketTree(list, id).some(c => c.id === a.cardId)))
    .map(a => ({ a, to: a.tickets ? namedHost(list, a.tickets) : undefined }))
    .filter((m): m is { a: Actor; to: Card } => m.to !== undefined && m.to.id !== m.a.cardId)
  if (moves.length === 0) return
  await update($, actors, all => all.map(a => ({ ...a, cardId: moves.find(m => m.a.id === a.id)?.to.id ?? a.cardId })))
  const running = moves.filter(m => m.a.status === 'running')
  await update($, cards, all =>
    all.map(c => ({
      ...c,
      agents: [
        ...c.agents.filter(id => !running.some(m => m.a.id === id)),
        ...running.filter(m => m.to.id === c.id).map(m => m.a.id),
      ],
    })),
  )
}

async function startWorker($: EngineInterface, worker: Worker, hint: string) {
  const at = await $.clock.now()
  const tickets = [...new Set([...ticketIds(worker.description), ...ticketIds(hint)])]
  const host = hostFor(await read($, cards), tickets)
  const cardId = host?.id ?? `agent:${worker.id}`
  if (host?.id.startsWith('turn:')) labelLater($, host.id)
  await update($, actors, list =>
    [...list.filter(a => a.id !== worker.id), { ...worker, tickets, cardId, status: 'running' as const, tools: 0, startedAt: at }].slice(-60),
  )
  await apply($, [
    host
      ? { id: host.id, agents: agents => [...agents, worker.id] }
      : {
          id: cardId,
          title: worker.description,
          column: /review|verif|audit/i.test(`${worker.description} ${worker.meta}`) ? 'review' : 'doing',
          kind: 'agent',
          agents: () => [worker.id],
        },
  ])
}

// Marks the card in flight as failing a check, or clears it when the same kind passes.
async function markCheck($: EngineInterface, kind: string, isFailed: boolean) {
  const host = (await read($, cards))
    .filter(c => c.kind === 'task' && (c.column === 'doing' || c.column === 'review'))
    .sort((a, b) => b.movedAt - a.movedAt)[0]
  if (!host || (!isFailed && host.failing !== kind)) return
  await update($, cards, list => list.map(c => (c.id === host.id ? { ...c, failing: isFailed ? kind : undefined } : c)))
  if (isFailed) await $.ui.toast(`✗ ${kind} failing · ${host.title}`)
  startTicker($)
  saveLater($)
}

const baseName = (path: unknown) => String(path ?? '').split('/').pop() ?? ''

// One short line for what a main-loop tool call does, or nothing for bookkeeping calls.
function describeCall(e: { tool: string } & Record<string, unknown>): string | undefined {
  const str = (key: string) => (typeof e[key] === 'string' ? (e[key] as string) : '')
  switch (e.tool) {
    case 'Bash':
      return clip(str('description') || str('command'))
    case 'Read':
      return `Reading ${baseName(e.file_path)}`
    case 'Edit':
    case 'MultiEdit':
      return `Editing ${baseName(e.file_path)}`
    case 'Write':
      return `Writing ${baseName(e.file_path)}`
    case 'Grep':
    case 'Glob':
      return `Searching ${clip(str('pattern'), 32)}`
    case 'Agent':
      return `Starting ${clip(str('description'), 40)}`
    case 'Skill':
      return `/${str('skill').replace(/^.*:/, '')}`
    case 'WebSearch':
      return `Searching the web: ${clip(str('query'), 32)}`
    case 'WebFetch':
      return `Reading ${clip(str('url'), 40)}`
    case 'AskUserQuestion':
      return 'Asking you a question'
    case 'ToolSearch':
    case 'mcp__kanban__board':
      return undefined
    default: {
      const mcp = /^mcp__(.+?)__(.+)$/.exec(e.tool)
      return mcp ? `${mcp[1]}: ${mcp[2]?.replace(/_/g, ' ')}` : e.tool
    }
  }
}

// Puts the activity on the card most recently moved to doing or review.
async function setActivity($: EngineInterface, doing: string) {
  const list = await read($, cards)
  const host = newestDoing(list, ['doing', 'review'])
  if (!host || host.activity === doing) return
  await update($, cards, all => all.map(c => (c.id === host.id ? { ...c, activity: doing } : c)))
}

const LABEL_MODEL = 'claude-haiku-5-5'

// Names a prompt card when the agent gave no group name: a Haiku summary of the prompt.
// It runs on a timer, so it outlives the dispatch that asked for it and never delays it.
function labelLater($: EngineInterface, id: string) {
  // A refused request leaves the clipped prompt as the name.
  $.clock.after(0, () => void labelPrompt($, id).catch(() => undefined))
}

async function labelPrompt($: EngineInterface, id: string) {
  const card = (await read($, cards)).find(c => c.id === id)
  if (!card || card.label) return
  const answer = await $.model.complete({
    model: LABEL_MODEL,
    system: 'You name requests for a kanban board.',
    prompt: `Name this request in 2 to 5 words, as a board heading in sentence case. Reply with the name only.\n\n${(card.detail ?? card.title).slice(0, 1500)}`,
  })
  const label = answer.isAnswered ? answer.text.trim().split('\n')[0]?.replace(/^["“'*]+|["”'.*]+$/g, '').trim() : undefined
  if (!label) return
  await update($, cards, all => all.map(c => (c.id === id && !c.label ? { ...c, label: clip(label, 40) } : c)))
  saveLater($)
}

// The state of the main loop for Herdr. Between turns, a background reviewer or agent of the
// board still works; an answer that stops on a question waits on the person. A worker that runs
// for longer than WORKER_MAX_MS lost its end, for example a subagent cut off by Esc: it does not
// keep the session at work. A background shell keeps it at work for SHELL_MAX_MS at most: a server
// that the agent leaves running never ends.
const WORKER_MAX_MS = 60 * 60_000
const SHELL_MAX_MS = 20 * 60_000
const backgroundShells = new Map<string, number>()
let isMainIdle = true
let endAsk = ''

// A reload of the plugin starts the module again, while the turn, the background jobs and the
// role of the session go on. This copy in the session state gives them back to the new module.
const turnState = atom({ plugin: 'kanban', key: 'turnState' } as const, { session: '' } as TurnState)
async function keepTurnState($: EngineInterface) {
  const kept: TurnState = {
    session: await read($, session),
    endAsk,
    shells: Object.fromEntries(backgroundShells),
    foreground: [...foregroundAgents],
    role,
    hasOpenedTicket,
  }
  await update($, turnState, () => kept)
}
async function restoreTurnState($: EngineInterface) {
  const kept = await read($, turnState)
  if (!kept.session || kept.session !== (await read($, session))) return
  endAsk = kept.endAsk ?? ''
  for (const [id, at] of Object.entries(kept.shells ?? {})) backgroundShells.set(id, at)
  for (const id of kept.foreground ?? []) foregroundAgents.add(id)
  role ??= kept.role
  hasOpenedTicket ||= kept.hasOpenedTicket ?? false
}

async function reportEnd($: EngineInterface) {
  if (!isMainIdle) return
  const at = await $.clock.now()
  for (const [id, start] of backgroundShells) if (at - start >= SHELL_MAX_MS) backgroundShells.delete(id)
  const isWorking =
    (await read($, actors)).some(a => a.status === 'running' && at - a.startedAt < WORKER_MAX_MS) ||
    [...backgroundShells.values()].some(start => at - start < SHELL_MAX_MS)
  // A turn can start while the reads wait: its working report wins.
  if (!isMainIdle) return
  // A question waits on the person also while a reviewer works.
  if (endAsk) return reportState($, 'blocked', endAsk)
  return reportState($, isWorking ? 'working' : 'idle')
}

// The subagents that the main loop runs in the foreground: each ends before the main turn does,
// so one still running at its end lost its end, for example to Esc. A background subagent, and a
// subagent of a subagent, can work on after it.
const foregroundAgents = new Set<string>()

async function finishWorker($: EngineInterface, id: string, isOk: boolean) {
  const worker = (await read($, actors)).find(a => a.id === id && a.status === 'running')
  if (!worker) return
  const at = await $.clock.now()
  await update($, actors, list =>
    list.map(a => (a.id === id ? { ...a, status: isOk ? ('ok' as const) : ('stopped' as const), endedAt: at } : a)),
  )
  const card = (await read($, cards)).find(c => c.agents.includes(id))
  if (card) {
    const rest = card.agents.filter(a => a !== id)
    await apply($, [{ id: card.id, agents: () => rest, column: card.kind === 'agent' && rest.length === 0 ? 'done' : undefined }])
  }
  startTicker($)
  saveLater($)
  await reportEnd($).catch(() => undefined)
}

// What the drawing reads; reading it here subscribes the drawing to each value.
async function boardState($: EngineInterface): Promise<BoardState> {
  return {
    list: await read($, cards),
    shown: await read($, view),
    openIds: await read($, expanded),
    actorList: await read($, actors),
    lastMainAt: await read($, lastMain),
    at: await read($, now),
    tickets: (await read($, tickets)).map(withDefaults),
    closed: await read($, closed),
  }
}

// A ticket held from an older version of the mod, before its reload, lacks the newer fields.
const withDefaults = (t: Partial<Ticket>) => ({ question: '', options: [], pane: '', branch: '', activeAt: 0, feed: [], idleReads: 0, ...t }) as Ticket

function boardActions($: EngineInterface): BoardActions {
  return {
    place: placement => void place($, placement),
    toggleNotify: () => void toggleNotify($),
    toggleCard: id => void toggleCard($, id),
    viewAgent: agentId => void viewAgent($, agentId),
    focusTab: tab => void focusTab($, tab).catch(() => undefined),
    answer: (t, choice) => void answer($, t, choice).catch(() => undefined),
    clearClosed: () => void clearClosed($),
  }
}

export const register: Register = (on, options) => {
  usePalette(String(options.palette ?? 'catppuccin'))

  // Registered first, so it sees every call, the board tool's included.
  on('tool.call', async ($, e, next) => {
    const actor = e.agentId ?? 'main'
    const at = await $.clock.now()
    lastToolAt = at
    if (at - lastBeat > BEAT_MS) {
      lastBeat = at
      saveLater($)
    }
    if (actor === 'main') await update($, lastMain, () => at)
    if (actor !== 'main') {
      await update($, actors, list => list.map(a => (a.id === actor ? { ...a, tools: a.tools + 1 } : a)))
    }
    if (actor === 'main') {
      const doing = describeCall(e as unknown as { tool: string } & Record<string, unknown>)
      if (doing) await setActivity($, doing)
    }

    const check = e.tool === 'Bash' && !e.run_in_background ? CHECKS.find(c => c.pattern.test(e.command)) : undefined
    if (check) {
      const ran = await next(e)
      await markCheck($, check.kind, Boolean(ran.isError) || /^Exit code [1-9]/m.test(ran.text ?? ''))
      return ran
    }

    const reviewer = e.tool === 'Bash' ? outsideReviewer(e.command) : undefined
    // Another background shell, for example a test run or a stack that starts, is no card: it only
    // keeps the session at work for Herdr until its notification.
    if (e.tool === 'Bash' && e.run_in_background && !reviewer) {
      const ran = await next(e)
      if (!ran.isError && !ran.deny) {
        backgroundShells.set(e.tool_use_id, await $.clock.now())
        await keepTurnState($).catch(() => undefined)
      }
      return ran
    }
    if (!reviewer || e.tool !== 'Bash') return next(e)

    const id = `ext:${e.tool_use_id}`
    await startWorker($, {
      id,
      kind: 'external',
      name: reviewer.tag,
      description: e.description ?? 'Outside review',
      meta: reviewer.label,
      toolUseId: e.tool_use_id,
    }, e.command)
    const ran = await next(e)
    // A background run reports later, through its task notification.
    if (!e.run_in_background || ran.isError || ran.deny) await finishWorker($, id, !ran.isError && !ran.deny)
    return ran
  })

  on('session.start', async ($, e, next) => {
    // The kept state comes back first, before a handler of this module saves its own.
    await syncSession($)
    await restoreTurnState($)
    await $.tool.register({
      name: 'board',
      description: BOARD_DESCRIPTION,
      isDeferred: false,
      inputSchema: {
        type: 'object',
        properties: {
          cards: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                column: { type: 'string', enum: ['queued', 'waiting', 'doing', 'review', 'done'] },
                note: { type: 'string', description: 'One short line of status' },
                detail: { type: 'string', description: 'Optional longer description, shown when the person expands the card' },
                parent: { type: 'string', description: 'The id of the card this one is a subtask of; drawn nested under it' },
              },
              required: ['id'],
            },
          },
          remove: { type: 'array', items: { type: 'string' } },
          group: { type: 'string', description: 'A 2-5 word name for the request in flight, shown as the header over its cards' },
          clear: { type: 'boolean' },
        },
      },
    })
    // The agent can open ticket tabs too, inside Herdr.
    if (await findPane($)) {
      await $.tool.register({
        name: 'open_ticket',
        description: OPEN_TICKET_DESCRIPTION,
        isDeferred: true,
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'The ticket id, for example ABC-123' },
            title: { type: 'string', description: 'The ticket title, as the tracker has it' },
            prompt: { type: 'string', description: 'Only when the person asked for something specific: the first prompt for the agent in the new tab. Leave it out for the project default.' },
            mode: { type: 'string', enum: ['auto', 'plan-gate'], description: "For a batch: the project's prompt to work with no plan gate (auto), or to wait for the approval of a plan (plan-gate). Leave it out for one ticket." },
          },
          required: ['id', 'title'],
        },
      })
      await $.tool.register({
        name: 'open_operation',
        description: OPEN_OPERATION_DESCRIPTION,
        isDeferred: true,
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'The name of the operation and of its workspace, for example "IBC batch 12-04 14:30"' },
            prompt: { type: 'string', description: 'The first prompt for the commander: all that it knows of the operation' },
          },
          required: ['name', 'prompt'],
        },
      })
      await $.tool.register({
        name: 'team',
        description: 'List the Claude sessions of this batch of Herdr ticket tabs: the session that opened the tabs, and the agent of each ticket tab, with the name to message each by (SendMessage to: the name), its agent state, branch and folder.',
        isDeferred: true,
        inputSchema: { type: 'object', properties: {} },
      })
    }
    await $.command.register({
      name: 'kanban',
      description: 'Show the kanban board of Claude’s work: /kanban band (above the prompt), /kanban pane (side pane), /kanban notify on|off, /kanban clear, /kanban open ABC-123 Title [-- prompt] (a Herdr tab for a ticket), /kanban commander [name|off] (only this tab shows the ticket tabs), /kanban operation Name [-- prompt] (a Herdr workspace with its own commander)',
      argumentHint: '[band|pane|notify|clear|open|commander|operation]',
    })
    // A reload drops the timer of a save not yet made.
    if ((await read($, cards)).length > 0) saveLater($)
    // A view saved before 0.18.0 can have timeline and log switches, which no longer exist.
    const { timeline: _t, log: _l, ...saved } = ((await $.store.get(VIEW_STORE_KEY)) ?? {}) as Partial<View> & { timeline?: boolean; log?: boolean }
    await update($, view, v => ({ ...v, ...saved }))
    // A pane left open from an earlier placement closes, so the board shows once.
    if ((await read($, view)).placement === 'pane') void $.ui.open({ id: PANE, title: 'Kanban' })
    else void $.ui.close({ id: PANE }).catch(() => undefined)
    startTicker($)
    resetNudge()
    // The first read now: the role of the session is in its system prompt, which waits for it.
    if (!poller && (await findPane($))) {
      poller = $.clock.every(TICKETS_MS, () => void pollTickets($))
      firstPoll = pollTickets($).catch(() => undefined)
      // The board file names this session at once: a ticket's agent finds its launcher by it.
      saveLater($)
    }
    void pruneBoards($).catch(() => undefined)

    return next(e)
  })

  // A save still waiting on its timer is made now, before the process can exit.
  on('session.end', async ($, e, next) => {
    await flushSave($).catch(() => undefined)
    return next(e)
  })

  // A typed /ticket runs as a command, not through the Skill tool.
  on('command.run', async ($, e, next) => {
    const flow = await readWorkflow($)
    if (e.command.replace(/^.*:/, '') === flow.ticketSkill) await seedTicket($, e.args, flow.ticketPhases)
    return next(e)
  })

  // The /ticket prompt carries the board's phase ids, however it started.
  on('skill.prompt', async ($, e, next) => {
    const ran = await next(e)
    const flow = await readWorkflow($)
    if (e.skill.replace(/^.*:/, '') !== flow.ticketSkill) return ran
    const headers = (await read($, cards)).filter(c => isTicketHeader(c.id) && c.column !== 'done')
    if (headers.length === 0) return ran
    return { text: `${ran.text}\n\n${ticketContext(flow.ticketPhases, headers.filter(h => h.id !== TICKET_HEADER).map(h => h.id.slice(2)))}` }
  })

  on('command.run', { command: 'kanban' }, async ($, e) => {
    if (e.args.trim() === 'clear') {
      await resetBoard($)
      await clearClosed($)
      await showStatus($)
      return { text: 'Kanban board cleared.' }
    }
    const arg = e.args.trim()
    const [word, value] = arg.split(/\s+/)
    if (word === 'open') return { text: await openCommand($, arg.slice(4).trim()) }
    if (word === 'operation') {
      const [name = '', ...rest] = arg.slice('operation'.length).split(/\s+--\s+|\s+--$/)
      return { text: await operationCommand($, name, rest.join(' -- ')) }
    }
    if (word === 'commander') {
      const isOff = value === 'off'
      const text = await markCommander($, !isOff, isOff ? '' : arg.slice('commander'.length).trim())
      await pollTickets($)
      return { text }
    }
    if (word === 'notify') {
      const isOn = value === 'on' ? true : value === 'off' ? false : !(await read($, view)).notify
      if (isOn !== (await read($, view)).notify) await toggleNotify($)
      return { text: isOn ? 'Kanban notifies you when a card waits on you.' : 'Kanban notifications off.' }
    }
    // A word the board does not know shows the usage, not a board that seems to ignore it.
    if (arg && arg !== 'pane' && arg !== 'band') return { text: KANBAN_USAGE }
    const placement = arg === 'pane' || arg === 'band' ? arg : (await read($, view)).placement
    await place($, placement)
    return { text: placement === 'pane' ? 'Kanban board in a side pane.' : 'Kanban board above the prompt.' }
  })

  on('tool.call', { tool: /^mcp__kanban__team$/ }, async $ => ({ result: teamText(await readTeam($, role?.kind === 'launcher').catch(() => undefined)) }))

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    // A Herdr that does not answer holds the prompt for FIRST_POLL_MAX_MS at most.
    if (!role && firstPoll) {
      await Promise.race([firstPoll, $.clock.sleep(FIRST_POLL_MAX_MS)])
      firstPoll = undefined
    }
    if (!role) return composed
    return { sections: [...composed.sections, { id: 'kanban:team', text: teamRules(role), scope: 'session' as const }] }
  })

  on('tool.call', { tool: /^mcp__kanban__open_operation$/ }, async ($, e) => {
    const input = e as unknown as { name?: string; prompt?: string }
    return { result: await operationCommand($, String(input.name ?? ''), String(input.prompt ?? '')) }
  })

  on('tool.call', { tool: /^mcp__kanban__open_ticket$/ }, async ($, e) => {
    const input = e as unknown as { id?: string; title?: string; prompt?: string; mode?: string }
    const mode = input.mode === 'auto' || input.mode === 'plan-gate' ? input.mode : undefined
    return { result: await openTicket($, String(input.id ?? ''), String(input.title ?? ''), String(input.prompt ?? ''), mode) }
  })

  on('tool.call', { tool: /^mcp__kanban__board$/ }, async ($, e) => {
    const input = e as unknown as { cards?: Change[]; remove?: string[]; clear?: boolean; group?: string }
    if (input.clear) await resetBoard($)
    // A new top-level card joins the open /ticket header of the ticket it names, else the one
    // in flight; with no header open, the prompt in flight. A card or batch for another ticket
    // stands apart, a named batch under a group header of its own.
    const existing = await read($, cards)
    const headers = existing.filter(c => isTicketHeader(c.id) && c.column !== 'done')
    const turnCard = existing.find(c => c.id.startsWith('turn:') && c.column === 'doing')
    const headerOf = (text: string) => headers.find(h => ticketIds(text).some(t => namesTicket(h, t)))
    const isForeign = (text: string) => headers.length > 0 && ticketIds(text).length > 0 && !headerOf(text)
    const inFlight =
      headers.length < 2
        ? headers[0]
        : headers.find(h => ticketTree(existing, ticketIds(h.title)[0] ?? '').some(c => c.id === newestDoing(existing)?.id)) ?? headers[0]
    const group = input.group?.trim()
    const isForeignBatch = isForeign(group ?? '')
    const batchHome = isForeignBatch ? `turn:${ticketIds(group ?? '')[0]}` : (headerOf(group ?? '') ?? inFlight ?? turnCard)?.id
    if (isForeignBatch && batchHome && !existing.some(c => c.id === batchHome)) {
      const name = clip(group ?? '', 40)
      await apply($, [{ id: batchHome, title: name, column: 'doing' }])
      await update($, cards, all => all.map(c => (c.id === batchHome ? { ...c, label: name } : c)))
    }
    await apply(
      $,
      (input.cards ?? []).map(({ id, title, column, note, detail, parent }) => ({
        id,
        title,
        column,
        note,
        detail,
        parent:
          parent ??
          (existing.some(c => c.id === id)
            ? undefined
            : isForeignBatch
              ? batchHome
              : isForeign(`${id} ${title ?? ''}`)
                ? undefined
                : (headerOf(`${id} ${title ?? ''}`)?.id ?? batchHome)),
      })),
      input.remove,
    )
    // The group names the header it heads: one ticket's header, or the prompt in flight.
    const home = isForeignBatch ? undefined : existing.find(c => c.id === batchHome)
    const isMixed = home !== undefined && isTicketHeader(home.id) && headers.length > 1 && ticketIds(group ?? '').length !== 1
    if (home && !isMixed) {
      if (group) await update($, cards, all => all.map(c => (c.id === home.id ? { ...c, label: clip(group, 40) } : c)))
      else if ((input.cards ?? []).length > 0 && !(isTicketHeader(home.id) && headers.length > 1)) labelLater($, home.id)
    }
    const list = await read($, cards)
    return {
      result: list.map(c => `${c.id}: ${c.column}`).join('\n') || 'Board is empty.',
    }
  })

  on('agent.spawn', async ($, e, next) => {
    const started = await next(e)
    const agentId = started.agentId
    if (!agentId) return started
    if (!e.background && !e.parentAgentId) {
      foregroundAgents.add(agentId)
      await keepTurnState($).catch(() => undefined)
    }

    const skill = skillCallIn(e.prompt, (await readWorkflow($)).reviewSkills)
    const model = prettyModel(started.model ?? e.model ?? '')
    await startWorker($, {
      id: agentId,
      kind: 'agent',
      name: skill?.split(' ')[0]?.slice(1) ?? friendlyType(e.subagentType),
      description: skill ? `${skill} · ${e.description}` : e.description,
      // The generic type says nothing; a specific one (Explore, Plan) does.
      meta: [e.subagentType === 'general-purpose' ? '' : e.subagentType, model].filter(Boolean).join(' · '),
      model,
      toolUseId: e.tool_use_id,
    }, e.prompt)
    return started
  })

  // Each typed prompt gets a card, so the board shows work even when the model never calls the tool.
  on('turn.start', async ($, e, next) => {
    await syncSession($)
    // A subagent's run starts a turn too, with its prompt as the text: no person typed it.
    if (e.agentId) return next(e)
    isMainIdle = false
    endAsk = ''
    await keepTurnState($).catch(() => undefined)
    void reportState($, 'working').catch(() => undefined)
    await setQuestion($, '')
    const text = typedPrompt(e.text)
    const started = await next(e)
    if (text === '') return started
    const firstLine = text.split('\n')[0] ?? text
    await apply($, [
      {
        id: `turn:${e.turnId}`,
        title: firstLine.length > 60 ? `${firstLine.slice(0, 59)}…` : firstLine,
        detail: text.length > firstLine.length ? text.slice(0, 600) : undefined,
        column: 'doing',
      },
    ])
    return started
  })

  on('turn.complete', async ($, e, next) => {
    if (!e.agentId) {
      // The main loop is idle now, so each prompt card still open ends here, this turn's and any
      // that an earlier turn left open (a message queued into a running turn has no end of its own).
      const list = await read($, cards)
      const workers = await read($, actors)
      const open = list.filter(c => c.id.startsWith('turn:') && c.column === 'doing')
      const isIdle = (id: string) => !list.some(c => c.parent === id) && !workers.some(a => a.cardId === id)
      // A prompt that needed no plan and no workers (a question) leaves no card.
      const idle = open.filter(c => isIdle(c.id)).map(c => c.id)
      if (idle.length > 0) await update($, cards, all => all.filter(c => !idle.includes(c.id)))
      const finished = open.filter(c => !isIdle(c.id) && !list.some(k => k.parent === c.id && k.column !== 'done'))
      if (finished.length > 0) {
        const stopped = (id: string) => (e.isAborted && id === `turn:${e.turnId}` ? 'stopped' : undefined)
        await apply($, finished.map(c => ({ id: c.id, column: 'done' as const, note: stopped(c.id) })))
      }
      await update($, cards, list => list.map(c => (c.activity ? { ...c, activity: undefined } : c)))
      // A turn that stops before its work is done mostly ends on a question to the person.
      await update($, question, () => (e.reason === 'answer' ? lastAsk(e.answer) : ''))
      await update($, choicesAtom, () => [])
      // The end of a long answer: a report ends on its outcome.
      const said = e.reason === 'answer' ? answerEnd(plainText(e.answer, Number.POSITIVE_INFINITY)) : ''
      if (said) {
        const at = await $.clock.now()
        await update($, feed, list => [...list, { at, text: said }].slice(-KEEP_FEED))
      }
      saveLater($)
      for (const a of await read($, actors)) {
        if (a.status === 'running' && foregroundAgents.has(a.id)) await finishWorker($, a.id, false)
      }
      foregroundAgents.clear()
      isMainIdle = true
      endAsk = e.reason === 'answer' ? closingAsk(e.answer) : ''
      await keepTurnState($).catch(() => undefined)
      void reportEnd($).catch(() => undefined)
    }
    if (e.agentId) {
      await finishWorker($, e.agentId, !e.isAborted)
    } else {
      // A review skill runs inside the main turn, so the turn's end is its end.
      const open = (await read($, cards)).filter(c => c.kind === 'skill' && c.column !== 'done')
      if (open.length > 0) await apply($, open.map(c => ({ id: c.id, column: 'done' as const })))
    }
    return next(e)
  })

  // An outside reviewer started in the background reports through a task notification.
  on('session.append', async ($, e, next) => {
    const text = JSON.stringify(e.message.content)
    if (text.includes('task-notification')) {
      for (const [, toolUseId, status] of text.matchAll(NOTIFICATION)) {
        const worker = (await read($, actors)).find(a => a.toolUseId === toolUseId && a.status === 'running')
        if (worker) await finishWorker($, worker.id, status === 'completed')
        else if (toolUseId && backgroundShells.delete(toolUseId)) {
          await keepTurnState($).catch(() => undefined)
          await reportEnd($).catch(() => undefined)
        }
      }
    }
    return next(e)
  })

  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    // A subagent's skill call is already its worker row under the card.
    if (e.agentId) return next(e)
    const input = e as unknown as { skill?: string; args?: string }
    const skill = String(input.skill ?? '').replace(/^.*:/, '')

    const flow = await readWorkflow($)
    if (skill === flow.ticketSkill) await seedTicket($, input.args ?? '', flow.ticketPhases)
    if (flow.reviewSkills.includes(skill)) {
      // The seeded card of the ticket the args name, else of the ticket in flight.
      const seededAll = (await read($, cards)).filter(c => c.id.startsWith('t:') && c.id.endsWith(`:review-${skill}`) && c.column !== 'done')
      const named = ticketIds(input.args ?? '')
      const seeded =
        seededAll.find(c => named.some(t => c.id === `t:${t}:review-${skill}`)) ??
        seededAll.sort((a, b) => b.movedAt - a.movedAt)[0] ??
        (await read($, cards)).find(c => c.id === `t:review-${skill}`)
      await apply($, [
        seeded ? { id: seeded.id, column: 'doing' } : { id: `skill:${skill}`, title: `/${skill}`, column: 'review', kind: 'skill' },
      ])
    }
    return next(e)
  })

  // The open question, while the person has not answered it.
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    if (e.agentId) return next(e)
    const asked = (e as unknown as { questions?: { question?: string; multiSelect?: boolean; options?: { label?: string }[] }[] }).questions ?? []
    // One key press answers one question of one choice; any other shape needs the tab.
    const only = asked.length === 1 && !asked[0]?.multiSelect ? asked[0] : undefined
    const choices = (only?.options ?? []).map(o => o.label ?? '').slice(0, 4)
    await setQuestion($, lastAsk(asked.map(q => q.question ?? '').join(' ')), choices)
    try {
      return await next(e)
    } finally {
      await setQuestion($, '')
    }
  })

  // "Waiting for 2 background agents to finish" gets a row that names them as the board does.
  on('ui.render', { component: 'TurnDuration' }, async ($, e, next) => {
    const waitingFor = e.props.waitingFor
    if (!waitingFor || e.props.isExpanded) return next(e)
    const all = await read($, actors)
    const names = waitingFor.agents.flatMap(a => {
      const worker = all.find(w => w.id === a.id || (a.tool_use_id !== undefined && w.toolUseId === a.tool_use_id))
      return worker ? [clip(worker.description, 40)] : []
    })
    if (names.length === 0) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const others = waitingFor.agents.length - names.length + waitingFor.workflows
    return (
      <Box flexDirection="column">
        {await next(e)}
        <Text wrap="truncate-end">
          <Text dimColor>  ⎿ </Text>
          <Text color={C.subtext}>{names.join(' · ')}</Text>
          {others > 0 && <Text dimColor> · +{others} more</Text>}
        </Text>
      </Box>
    )
  })

  // Above Claude's question: the card waiting on the person, else the card in flight.
  on('ui.render', { component: 'AskUserQuestion' }, async ($, e, next) => {
    const list = await read($, cards)
    const waiting = list.filter(c => c.column === 'waiting')
    const card = waiting[0] ?? newestDoing(list.filter(c => !isGroupId(c.id)))
    if (!card) return next(e)
    const parent = list.find(c => c.id === card.parent)
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        <Text wrap="truncate-end">
          <Text color={waiting.length > 0 ? C.peach : C.blue} weight="bold">
            {waiting.length > 0 ? '⏸ Needs you: ' : '◉ On: '}
          </Text>
          {parent && <Text color={C.subtext}>{clip(parent.label ?? parent.title, 30)} › </Text>}
          <Text color={C.text} weight="bold">{clip(card.title, 50)}</Text>
          {card.note && <Text color={C.subtext}> · {clip(card.note, 40)}</Text>}
          {waiting.length > 1 && <Text color={C.subtext}> · +{waiting.length - 1} more</Text>}
        </Text>
        {await next(e)}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => drawBoard($, e, false, await boardState($), boardActions($)))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const shown = await read($, view)
    const isEmpty = (await read($, cards)).length === 0 && (await read($, tickets)).length === 0 && (await read($, closed)).length === 0
    if (shown.placement !== 'band' || e.props.hasSurvey || isEmpty) return next(e)
    return drawBoard($, e as unknown as RenderInput<'Pane'>, true, await boardState($), boardActions($))
  })
}
