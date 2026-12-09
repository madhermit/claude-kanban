import type { EngineInterface, RenderChildren, RenderInput } from 'claude-code'

import type { Actor, Card, ClosedTicket, Lane, Ticket, View } from '../types'
import { ACTOR_COLORS, C, LANES, laneIndex, mix, tint } from './palette'
import { FLASH_MS, SPINNER, STALE_MS, STALL_MS, TICK_MS, clip, isGroupId } from './shared'
import { ticketLabel, ticketView } from './herdr'

// The values the drawing reads, and what its buttons do.
export type BoardState = {
  list: Card[]
  shown: View
  openIds: string[]
  actorList: Actor[]
  lastMainAt: number
  at: number
  tickets: Ticket[]
  closed: ClosedTicket[]
}
export type BoardActions = {
  place: (placement: View['placement']) => void
  toggleNotify: () => void
  toggleCard: (id: string) => void
  viewAgent: (agentId: string | undefined) => void
  focusTab: (tab: string) => void
  answer: (ticket: Ticket, choice: number) => void
  clearClosed: () => void
}

// One drawing for both places; the band is tighter, with no blank rows.
export async function drawBoard(
  $: EngineInterface,
  e: RenderInput<'Pane'>,
  isBand: boolean,
  { list, shown, openIds, actorList, lastMainAt, at, tickets, closed }: BoardState,
  act: BoardActions,
) {
    const { Box, Text, Button } = $.ui.resolve(e)
    const step = Math.floor(at / TICK_MS)
    const frame = SPINNER[step % SPINNER.length] ?? '•'
    // One column of padding on each side of the pane; the band adds a border and two columns.
    const width = e.props.bodyColumns - (isBand ? 6 : 2)
    const gapY = isBand ? 0 : 1
    // The band holds at most maxRows; past that it folds harder rather than scroll.
    const maxRows = isBand ? ((e.props as unknown as { maxRows?: number }).maxRows ?? 20) : Number.POSITIVE_INFINITY
    // The band lists the newest closed tickets and counts the rest in one row.
    const KEEP_CLOSED_IN_BAND = 3
    const ticketRows =
      tickets.reduce((n, t) => n + 1 + (t.question ? 1 : 0) + (t.options.length > 0 ? 1 : 0), tickets.length > 0 ? 1 : 0) +
      (closed.length > 0 ? 1 + Math.min(closed.length, isBand ? KEEP_CLOSED_IN_BAND : closed.length) * 2 : 0) +
      (isBand && closed.length > KEEP_CLOSED_IN_BAND ? 1 : 0)
    const isCramped = isBand && list.length + ticketRows + actorList.filter(a => a.status === 'running').length > maxRows - 6

    if (list.length === 0 && tickets.length === 0 && closed.length === 0) {
      return <Text dimColor>No cards yet. Claude adds them as it plans and works.</Text>
    }

    // The rail spans 3 equal gaps, so it is 3k + 1 cells wide with a stop on each lane.
    const gap = Math.max(3, Math.min(8, Math.floor((width * 0.35 - 1) / 3)))
    const railWidth = gap * 3 + 1
    const stopAt = (lane: Lane) => laneIndex(lane) * gap
    const labelWidth = Math.max(8, width - railWidth - 3)

    const sinceMove = (card: Card) => at - card.movedAt
    const isFlashing = (card: Card) => sinceMove(card) < FLASH_MS
    const isRunning = (card: Card) =>
      card.agents.length > 0 || card.column === 'doing' || card.column === 'review'
    const isDim = (card: Card) => card.column === 'done' && !isFlashing(card)
    const colorOf = (card: Card) =>
      card.failing && card.column !== 'done'
        ? C.red
        : card.column === 'waiting'
          ? C.peach
          : (LANES[laneIndex(card.lane)]?.color ?? C.slate)

    type Span = { text: string; color?: string; dim?: boolean; bold?: boolean }

    const rail = (card: Card): Span[] => {
      const head = stopAt(card.lane)
      const color = isDim(card) ? mix(colorOf(card), C.track, 0.4) : colorOf(card)
      const cells: Span[] = []
      for (let x = 0; x < railWidth; x++) {
        const isStop = x % gap === 0
        if (x === head) {
          const glyph =
            card.column === 'waiting'
              ? '◉'
              : card.column === 'done'
                ? '●'
                : isRunning(card)
                  ? (['◉', '◎'][Math.floor(step / 4) % 2] ?? '◉')
                  : '◉'
          cells.push({ text: glyph, color, bold: true })
        } else if (x < head) {
          cells.push({ text: isStop ? '●' : '━', color })
        } else {
          cells.push({ text: isStop ? '○' : '╌', color: isStop ? C.muted : C.track })
        }
      }
      return cells
    }

    // Joins neighbouring cells of one style into one Text.
    const merge = (spans: Span[]) =>
      spans.reduce<Span[]>((out, span) => {
        const last = out[out.length - 1]
        if (last && last.color === span.color && last.dim === span.dim && last.bold === span.bold) {
          last.text += span.text
        } else {
          out.push({ ...span })
        }
        return out
      }, [])

    const spansView = (spans: Span[]) =>
      merge(spans).map(s => (
        <Text color={s.color} dimColor={s.dim} weight={s.bold ? 'bold' : undefined}>
          {s.text}
        </Text>
      ))

    // Each lane's name from its stop; the last one runs into the gutter.
    const headerWidth = railWidth + 3
    const header = () => {
      const cells: Span[] = Array.from({ length: headerWidth }, () => ({ text: ' ' }))
      LANES.forEach((lane, i) => {
        const name = gap < 8 ? (lane.label[0] ?? '') : lane.label.toUpperCase()
        const start = i * gap
        for (let j = 0; j < name.length; j++) {
          cells[start + j] = { text: name[j] ?? ' ', color: lane.color, bold: true }
        }
      })
      return cells
    }

    const badge = (card: Card) =>
      card.column === 'done'
        ? '✓'
        : card.column === 'waiting'
          ? '⏸'
          : card.failing
            ? '✗'
            : isRunning(card)
              ? frame
              : ' '

    const ago = (t: number, until = at) => {
      const s = Math.max(0, Math.floor((until - t) / 1000))
      return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h`
    }
    // A card with a running worker is never idle; otherwise the main loop's last tool call counts.
    const lastActivityFor = (card: Card) => (card.agents.length > 0 ? at : Math.max(card.movedAt, lastMainAt))

    const isActive = (card: Card) =>
      card.column === 'doing' || card.column === 'review' || card.column === 'waiting'

    const title = (card: Card) => (
      <Text
        color={isDim(card) ? C.muted : isFlashing(card) ? C.glow : C.text}
        weight={isFlashing(card) || isActive(card) ? 'bold' : undefined}
      >
        {card.kind === 'skill' ? '⌕ ' : ''}
        {card.title}
      </Text>
    )

    // A card row: its badge and title, plus only what needs the person's eye.
    // The rest (state, times, activity, note) is in the expanded box.
    const idleSinceOf = (card: Card) => {
      const since = lastActivityFor(card)
      return isActive(card) && card.column !== 'waiting' && at - since > STALL_MS ? since : undefined
    }
    const line = (card: Card) => {
      const idleSince = idleSinceOf(card)
      return (
        <Text wrap="truncate-end">
          <Text color={colorOf(card)} weight="bold">
            {badge(card)}{' '}
          </Text>
          {title(card)}
          {card.failing && card.column !== 'done' && <Text color={C.red} weight="bold"> ✗ {card.failing} failing</Text>}
          {idleSince !== undefined && <Text color={C.peach}> idle {ago(idleSince)}</Text>}
        </Text>
      )
    }

    // A prompt with no plan and no workers yet is the Now line, not a card.
    // The line shows only while no other card is open.
    const isBarePrompt = (c: Card) =>
      c.id.startsWith('turn:') && !list.some(k => k.parent === c.id) && !actorList.some(a => a.cardId === c.id)
    const tops = list.filter(c => (!c.parent || !list.some(p => p.id === c.parent)) && !isBarePrompt(c))
    const nowPrompt = tops.some(c => c.column !== 'done')
      ? undefined
      : list.filter(c => isBarePrompt(c) && c.column === 'doing').pop()


    const actorColor = (id: string) =>
      id === 'main'
        ? C.blue
        : (ACTOR_COLORS[Math.max(0, actorList.findIndex(a => a.id === id)) % ACTOR_COLORS.length] ?? C.teal)

    // A subagent counts its tool calls; an outside reviewer, its time.
    const workerStatus = (a: Actor) => {
      const color = actorColor(a.id)
      const amount = a.kind === 'external' ? ago(a.startedAt, a.endedAt ?? at) : `${a.tools} tools`
      return a.status === 'running' ? (
        <Text color={color}>
          {frame} {amount}
        </Text>
      ) : a.status === 'ok' ? (
        <Text color={C.green}>✓ {amount}</Text>
      ) : a.status === 'lost' ? (
        <Text color={C.muted}>· no exit seen</Text>
      ) : (
        <Text color={C.peach}>✗ stopped</Text>
      )
    }

    // What an expanded row shows under it, aligned with the labels and wrapped.
    // An expanded card: a framed box under its title, with only what the row cannot show.
    const detailView = (card: Card, indent: number) => {
      const color = colorOf(card)
      const workers = actorList.filter(a => a.cardId === card.id)
      const running = workers.filter(a => a.status === 'running').length
      const state = card.column === 'waiting' ? 'waiting on you' : card.column
      const facts = [
        `${state} for ${ago(card.movedAt)}`,
        workers.length > 0 ? `${workers.length} worker${workers.length === 1 ? '' : 's'}${running > 0 ? `, ${running} running` : ''}` : '',
        card.failing ? `${card.failing} failing` : '',
      ].filter(Boolean)
      return (
        <Box
          marginLeft={railWidth + 3 + 2 + indent}
          width={Math.max(20, labelWidth - 2 - indent)}
          flexDirection="column"
          borderStyle="round"
          borderColor={C.track}
          paddingX={1}
        >
            {card.title.length > 40 && (
              <Text color={C.text} wrap="wrap">
                {card.title}
              </Text>
            )}
            {card.detail && card.detail !== card.title && (
              <Text color={C.subtext} wrap="wrap">
                {card.detail}
              </Text>
            )}
            {card.note && (
              <Text color={C.subtext} wrap="wrap">
                {card.note}
              </Text>
            )}
            {card.activity && card.column !== 'done' && (
              <Text color={C.subtext} italic wrap="truncate-end">
                › {card.activity}
              </Text>
            )}
            <Text color={C.muted} wrap="truncate-end">
              <Text color={color}>{facts[0]}</Text>
              {facts.slice(1).map(f => ` · ${f}`).join('')}
            </Text>
        </Box>
      )
    }

    // ── The board as a tree: each card, then its workers and subtasks ──
    // A collapsed card lists its running workers and counts the finished ones in one row,
    // and only while it is open; an expanded card lists them all.
    // A top-level card starts collapsed: its row alone, with its subtasks and workers one press away.
    const isShut = (card: Card) => !openIds.includes(card.id) && tops.some(t => t.id === card.id)
    const workersOf = (card: Card) => {
      if (isShut(card)) return { shown: [] as Actor[], hidden: 0 }
      const all = actorList.filter(a => a.cardId === card.id)
      if (openIds.includes(card.id)) return { shown: all, hidden: 0 }
      const finished = all.filter(a => a.status !== 'running')
      const isCounted = (isActive(card) || isGroupId(card.id)) && card.column !== 'done'
      return { shown: all.filter(a => a.status === 'running'), hidden: isCounted ? finished.length : 0 }
    }
    // A card's subtasks: finished ones first, the older of them folded into one row, then the
    // open ones in the order they were made. An expanded card lists them all.
    const subtasksOf = (card: Card) => (isShut(card) ? [] : list.filter(c => c.parent === card.id))
    const KEEP_QUEUED = 3
    const childrenOf = (card: Card) => {
      const all = subtasksOf(card)
      if (openIds.includes(card.id)) return { foldedDone: [] as Card[], shown: all, moreQueued: 0 }
      const done = all.filter(c => c.column === 'done' && !isFlashing(c))
      const open = all.filter(c => !done.includes(c))
      const keepDone = isCramped ? 0 : 2
      const foldedDone = done.length - keepDone >= 2 ? done.slice(0, done.length - keepDone) : []
      const queued = open.filter(c => c.column === 'queued')
      const hiddenQueued = isCramped && queued.length > KEEP_QUEUED ? queued.slice(KEEP_QUEUED) : []
      return {
        foldedDone,
        shown: [...done.filter(c => !foldedDone.includes(c)), ...open.filter(c => !hiddenQueued.includes(c))],
        moreQueued: hiddenQueued.length,
      }
    }

    // A subagent's row opens its transcript in the main view; pressed again, it goes back.
    const viewed = (e.props as { view?: { agentId?: string } }).view?.agentId
    const workerLine = (a: Actor, branch: string, isDetailed: boolean) => (
      <Text wrap="truncate-end">
        <Text color={C.track}>{branch}</Text>
        <Text color={actorColor(a.id)} weight="bold">
          {viewed === a.id ? '◉ ' : a.kind === 'external' ? '◆ ' : '⚙ '}
        </Text>
        <Text color={a.status === 'running' ? C.text : C.subtext} weight={a.status === 'running' ? 'bold' : undefined}>
          {a.description}
        </Text>
        {isDetailed && a.meta && <Text color={C.muted}> · {a.meta}</Text>}
        <Text>  </Text>
        {workerStatus(a)}
      </Text>
    )
    const workerRow = (a: Actor, branch: string, isDetailed: boolean) => (
      <Box key={a.id} flexDirection="row" columnGap={3}>
        <Box width={railWidth} flexShrink={0}>
          <Text> </Text>
        </Box>
        <Box width={labelWidth} paddingLeft={2}>
          {a.kind === 'agent' ? (
            <Button key={`view-${a.id}`} plain onPress={() => act.viewAgent(viewed === a.id ? undefined : a.id)}>
              {workerLine(a, branch, isDetailed)}
            </Button>
          ) : (
            workerLine(a, branch, isDetailed)
          )}
        </Box>
      </Box>
    )

    // The finished workers a collapsed card does not list, by kind.
    const hiddenRow = (card: Card, count: number, branch: string) => {
      const finished = actorList.filter(a => a.cardId === card.id && a.status !== 'running')
      const kinds = [...new Set(finished.slice(0, count).map(a => a.name))].slice(0, 4).join(', ')
      return summaryRow(`hidden-${card.id}`, branch, `✓ ${count} finished · ${kinds}`)
    }

    // One muted row in the tree that stands for rows it does not draw.
    const summaryRow = (key: string, branch: string, text: string) => {
      return (
        <Box key={key} flexDirection="row" columnGap={3}>
          <Box width={railWidth} flexShrink={0}>
            <Text> </Text>
          </Box>
          <Box width={labelWidth} paddingLeft={2}>
            <Text wrap="truncate-end">
              <Text color={C.track}>{branch}</Text>
              <Text color={C.muted}>{text}</Text>
            </Text>
          </Box>
        </Box>
      )
    }

    // A group card stands in the lane of its open work: doing while a subtask is in Doing, else the
    // furthest lane an open subtask reached. A subtask that waits on the person colours the group
    // but does not move it.
    const planOf = (card: Card) => list.filter(c => c.parent === card.id)
    const asLane = (card: Card): Card => {
      if (!isGroupId(card.id) || card.column === 'done') return card
      const open = planOf(card).filter(c => c.column !== 'done')
      const lead =
        open.find(c => c.column === 'doing') ??
        open.reduce<Card | undefined>((far, c) => (far && laneIndex(far.lane) >= laneIndex(c.lane) ? far : c), undefined)
      const lane = lead?.lane ?? card.lane
      const column = open.some(c => c.column === 'waiting') ? 'waiting' : lane === 'queued' ? card.column : lane
      return { ...card, column, lane }
    }
    const promptHeader = (card: Card) => {
      const plan = planOf(card)
      const done = plan.filter(c => c.column === 'done').length
      const isOpen = card.column !== 'done'
      const isWaiting = asLane(card).column === 'waiting'
      // Paused: open, but no tool call and no card move for STALL_MS, and no worker running.
      const lastMove = Math.max(card.movedAt, ...plan.map(c => c.movedAt))
      const isPaused =
        isOpen &&
        at - Math.max(lastMove, lastMainAt) > STALL_MS &&
        !actorList.some(a => a.status === 'running' && (a.cardId === card.id || plan.some(c => c.id === a.cardId)))
      return (
        <Text wrap="truncate-end">
          <Text color={isPaused || isWaiting ? C.peach : isOpen ? C.blue : C.green} weight="bold">
            {isWaiting ? '⏸' : isPaused ? '◌' : isOpen ? frame : '✓'}{' '}
          </Text>
          <Text color={isOpen ? C.text : C.subtext} weight={isOpen ? 'bold' : undefined} italic={!card.label}>
            {card.label ?? `“${clip(card.title, 48)}”`}
          </Text>
          {plan.length > 0 && (
            <Text color={C.muted}>
              {'  '}
              {done}/{plan.length} done
            </Text>
          )}
          {isPaused && <Text color={C.peach}> · paused {ago(Math.max(lastMove, lastMainAt))}</Text>}
        </Text>
      )
    }

    const cardRow = (card: Card, branch: string) => {
      const isOpen = openIds.includes(card.id)
      const isPrompt = isGroupId(card.id)
      return (
        <Box key={card.id} flexDirection="column">
          <Box flexDirection="row" columnGap={3}>
            <Box width={railWidth} flexShrink={0}>
              <Text>{spansView(rail(asLane(card)))}</Text>
            </Box>
            <Box
              width={labelWidth}
              flexDirection="row"
              backgroundColor={isActive(card) && card.column !== 'waiting' && !isPrompt ? tint(colorOf(card), isFlashing(card) ? 0.6 : 0.82) : undefined}
              paddingRight={1}
            >
              <Button key={`expand-${card.id}`} plain onPress={() => act.toggleCard(card.id)}>
                <Text wrap="truncate-end">
                  <Text dimColor={!isOpen}>{isOpen ? '▾ ' : '▸ '}</Text>
                  {branch !== '' && <Text color={C.track}>{branch}</Text>}
                  {isPrompt
                      ? promptHeader(card)
                      : line(card)}
                </Text>
              </Button>
            </Box>
          </Box>
          {isOpen && !isPrompt && detailView(card, branch.length)}
        </Box>
      )
    }

    // `prefix` carries the │ of open branches above; `branch` is this row's own ├─ or └─.
    const treeRows = (card: Card, prefix: string, branch: string): RenderChildren[] => {
      const below = prefix + (branch === '' ? '' : branch === '└─ ' ? '   ' : '│  ')
      const workers = workersOf(card)
      const children = childrenOf(card)
      const kids: ({ worker: Actor } | { card: Card } | { hidden: number; card: Card } | { summary: string; key: string })[] = [
        ...(workers.hidden > 0 ? [{ hidden: workers.hidden, card }] : []),
        ...workers.shown.map(worker => ({ worker })),
        ...(children.foldedDone.length > 0
          ? [{ key: `done-${card.id}`, summary: `✓ ${children.foldedDone.length} done · ${children.foldedDone.map(c => clip(c.title, 24)).join(', ')}` }]
          : []),
        ...children.shown.map(c => ({ card: c })),
        ...(children.moreQueued > 0 ? [{ key: `queued-${card.id}`, summary: `○ ${children.moreQueued} more queued` }] : []),
      ]
      return [
        cardRow(card, prefix + branch),
        ...kids.flatMap((kid, i) => {
          const own = i === kids.length - 1 ? '└─ ' : '├─ '
          if ('hidden' in kid) return [hiddenRow(kid.card, kid.hidden, below + own)]
          if ('summary' in kid) return [summaryRow(kid.key, below + own, kid.summary)]
          return 'worker' in kid ? [workerRow(kid.worker, below + own, openIds.includes(card.id))] : treeRows(kid.card, below, own)
        }),
      ]
    }

    // ── The ticket tabs of this Herdr workspace: one row each, its board one press away ──
    // The tickets that need the person first, then the ones at work, then the finished ones.
    const views = new Map(tickets.map(t => [t.tab, ticketView(t)]))
    const viewOf = (t: Ticket) => views.get(t.tab) ?? ticketView(t)
    const isStale = (t: Ticket) => t.status === 'working' && t.activeAt > 0 && at - t.activeAt > STALE_MS
    const rank = (t: Ticket) => {
      const { card } = viewOf(t)
      return card.column === 'waiting' ? 0 : isStale(t) ? 1 : t.status === 'working' ? 2 : card.lane === 'done' ? 4 : 3
    }
    const sorted = [...tickets].sort((x, y) => rank(x) - rank(y))
    const ticketMark = (t: Ticket, card: Card): Span =>
      card.column === 'waiting'
        ? { text: '⏸', color: C.peach }
        : isStale(t)
          ? { text: '◌', color: C.peach }
          : t.status === 'working'
            ? { text: frame, color: C.blue }
            : t.status === 'none'
              ? { text: '·', color: C.muted }
              : card.lane === 'done'
                ? { text: '✓', color: C.green }
                : { text: '○', color: C.muted }
    // What a ticket's row says of it, in the few cells after its id: what it waits on, works on,
    // or where its finished work is.
    const ticketState = (t: Ticket): Span => {
      const { card, lead, reason } = viewOf(t)
      if (card.column === 'waiting') return { text: reason ? `needs you · ${clip(reason, 32)}` : 'needs you', color: C.peach, bold: true }
      if (isStale(t)) return { text: `no progress ${ago(t.activeAt)}`, color: C.peach }
      if (t.status === 'none') return { text: 'no agent', color: C.muted }
      if (card.lane === 'done') return { text: t.branch ? `⎇ ${t.branch}` : 'finished', color: C.green }
      if (lead) return { text: `${clip(lead.title, 28)} ${ago(lead.movedAt)}`, color: C.subtext }
      return { text: t.status === 'idle' || t.status === 'done' ? 'ready' : t.status === 'unknown' ? 'starting' : t.status, color: C.subtext }
    }
    // The open steps of a ticket's board in tree order, at most KEEP_STEPS, its finished ones
    // counted in one row.
    const KEEP_STEPS = isCramped ? 4 : 8
    const ticketSteps = (t: Ticket, key: string) => {
      const cards = t.cards
      const isTop = (c: Card) => !c.parent || !cards.some(p => p.id === c.parent)
      const walk = (c: Card, depth: number): { card: Card; depth: number }[] => [
        ...(c.column === 'done' ? [] : [{ card: c, depth }]),
        ...cards.filter(k => k.parent === c.id).flatMap(k => walk(k, depth + 1)),
      ]
      const all = cards.filter(isTop).flatMap(c => walk(c, 0))
      const rows = all.slice(0, KEEP_STEPS)
      const done = cards.filter(c => c.column === 'done' && !isGroupId(c.id)).length
      const where = t.branch ? [summaryRow(`${key}-branch`, '   ', `⎇ ${t.branch}`)] : []
      if (rows.length === 0 && done === 0) return [...where, summaryRow(`${key}-empty`, '   ', 'no board yet')]
      return [
        ...where,
        ...(done > 0 ? [summaryRow(`${key}-done`, '   ', `✓ ${done} done`)] : []),
        ...rows.map(({ card, depth }) => (
          <Box key={`${key}-${card.id}`} flexDirection="row" columnGap={3}>
            <Box width={railWidth} flexShrink={0}>
              <Text>{spansView(rail(card))}</Text>
            </Box>
            <Box width={labelWidth} paddingLeft={2 + 3 * depth}>
              <Text wrap="truncate-end">
                <Text color={colorOf(card)} weight="bold">
                  {isGroupId(card.id) ? '' : `${badge(card)} `}
                </Text>
                <Text color={C.text} weight={isActive(card) ? 'bold' : undefined}>
                  {isGroupId(card.id) ? (card.label ?? clip(card.title, 48)) : card.title}
                </Text>
                {card.note && <Text color={C.subtext}> · {card.note}</Text>}
              </Text>
            </Box>
          </Box>
        )),
        ...(all.length > rows.length ? [summaryRow(`${key}-more`, '   ', `○ ${all.length - rows.length} more open`)] : []),
      ]
    }
    // A row under the ticket's, in the label column.
    const underRow = (key: string, child: RenderChildren) => (
      <Box key={key} flexDirection="row" columnGap={3}>
        <Box width={railWidth} flexShrink={0} />
        <Box width={labelWidth} paddingLeft={4} flexDirection="row" columnGap={1}>
          {child}
        </Box>
      </Box>
    )
    // The last answers of a ticket's agent, the newest last.
    const FEED_ROWS = isBand ? 3 : 5
    const ticketFeed = (t: Ticket, key: string) =>
      t.feed.slice(-FEED_ROWS).map((f, i) =>
        underRow(
          `${key}-feed-${i}`,
          // A cut keeps the end of the answer, where it says how it ended.
          [
            <Box key="at" flexShrink={0}>
              <Text color={C.muted}>{ago(f.at)}</Text>
            </Box>,
            <Text key="text" color={C.subtext} wrap={isBand ? 'truncate-start' : 'wrap'}>
              {f.text}
            </Text>,
          ],
        ),
      )
    // One row per ticket: its id, PR and progress first, so that a glance down the column reads
    // them; its title last, cut to fit. A closed ticket keeps the rail it reached and its last
    // answer, with no buttons: its tab is gone.
    const ticketRow = (t: Ticket, closedAt?: number) => {
      const isClosed = closedAt !== undefined
      // A closed ticket's tab id can belong to a live ticket now.
      const view = isClosed ? ticketView(t) : viewOf(t)
      const failing = isClosed ? undefined : view.failing
      const card = isClosed ? { ...view.card, id: `closed:${t.tab}:${closedAt}`, column: 'done' as const, movedAt: 0 } : view.card
      const isOpen = openIds.includes(card.id)
      const mark: Span = isClosed ? { text: '■', color: view.card.lane === 'done' ? C.green : C.muted } : ticketMark(t, card)
      const state: Span = isClosed
        ? { text: `closed ${ago(closedAt)}${view.lead ? ` · was on ${clip(view.lead.title, 24)}` : ''}`, color: C.muted }
        : ticketState(t)
      const { pr, id, title: name } = ticketLabel(t.label)
      const isWaiting = card.column === 'waiting'
      const last = t.feed.at(-1)
      return (
        <Box key={card.id} flexDirection="column">
          <Box flexDirection="row" columnGap={3}>
            <Box width={railWidth} flexShrink={0}>
              <Text>{spansView(rail(card))}</Text>
            </Box>
            <Box width={labelWidth} flexDirection="row" paddingRight={1}>
              <Box flexShrink={1}>
                <Button key={`expand-${card.id}`} plain onPress={() => act.toggleCard(card.id)}>
                  <Text wrap="truncate-end">
                    <Text dimColor={!isOpen}>{isOpen ? '▾ ' : '▸ '}</Text>
                    <Text color={mark.color} weight="bold">
                      {mark.text}{' '}
                    </Text>
                    <Text color={isClosed ? C.subtext : isWaiting ? C.peach : card.lane === 'done' ? C.green : C.text} weight="bold">
                      {id}
                    </Text>
                    {pr && <Text color={C.green} weight="bold"> #{pr}</Text>}
                    {t.token && <Text color={C.muted}>  {t.token.replace(/^\S+ /, '')}</Text>}
                    <Text color={state.color} weight={state.bold ? 'bold' : undefined}>  {state.text}</Text>
                    {failing && <Text color={C.red} weight="bold">  ✗ {failing}</Text>}
                    <Text color={C.muted}>  {name}</Text>
                  </Text>
                </Button>
              </Box>
              {!isClosed && (
                <Box flexShrink={0}>
                  <Button key={`focus-${card.id}`} plain onPress={() => act.focusTab(t.tab)}>
                    <Text color={C.blue}> ↗</Text>
                  </Button>
                </Box>
              )}
            </Box>
          </Box>
          {isClosed && !isOpen && last &&
            underRow(
              `${card.id}-last`,
              [
                <Box key="mark" flexShrink={0}>
                  <Text color={C.muted}>↳</Text>
                </Box>,
                <Text key="text" color={C.subtext} wrap="truncate-start">
                  {last.text}
                </Text>,
              ],
            )}
          {isWaiting && t.question !== '' &&
            underRow(
              `${card.id}-ask`,
              <Text color={C.text} wrap={isBand ? 'truncate-end' : 'wrap'}>
                <Text color={C.peach}>↳ </Text>
                {t.question}
              </Text>,
            )}
          {isWaiting && t.options.length > 0 && t.pane !== '' &&
            underRow(
              `${card.id}-options`,
              t.options.map((label, i) => (
                <Button key={`answer-${card.id}-${i}`} variant={i === 0 ? 'primary' : 'secondary'} onPress={() => act.answer(t, i)}>
                  {`${i + 1} ${clip(label, 24)}`}
                </Button>
              )),
            )}
          {isOpen && ticketFeed(t, card.id)}
          {isOpen && ticketSteps(t, card.id)}
        </Box>
      )
    }
    // The closed tickets under a line that counts them, with a button that clears them.
    const closedHeader = () => (
      <Box key="closed-header" flexDirection="row" columnGap={3} marginTop={tickets.length > 0 && !isBand ? 1 : 0}>
        <Box width={railWidth} flexShrink={0} />
        <Box width={labelWidth} flexDirection="row" columnGap={2}>
          <Text color={C.subtext} weight="bold">
            {closed.length} closed
          </Text>
          <Button key="clear-closed" plain onPress={() => act.clearClosed()}>
            <Text color={C.muted}>✕ clear</Text>
          </Button>
        </Box>
      </Box>
    )
    // One line over the tickets: how many, and how many need the person, work, or are finished.
    const ticketHeader = () => {
      const count = (test: (t: Ticket) => boolean) => tickets.filter(test).length
      const parts: Span[] = [
        { text: `${tickets.length} ticket${tickets.length === 1 ? '' : 's'}`, color: C.text, bold: true },
        ...[
          { n: count(t => viewOf(t).card.column === 'waiting'), text: '⏸ needs you', color: C.peach },
          { n: count(t => rank(t) === 1), text: '◌ no progress', color: C.peach },
          { n: count(t => rank(t) === 2), text: `${frame} working`, color: C.blue },
          { n: count(t => rank(t) === 4), text: '✓ finished', color: C.green },
        ]
          .filter(p => p.n > 0)
          .flatMap(p => [{ text: ' · ', color: C.muted }, { text: `${p.n} ${p.text}`, color: p.color }]),
      ]
      return (
        <Box key="ticket-header" flexDirection="row" columnGap={3}>
          <Box width={railWidth} flexShrink={0} />
          <Box width={labelWidth}>
            <Text wrap="truncate-end">{spansView(parts)}</Text>
          </Box>
        </Box>
      )
    }

    // A waiting ticket names its question, which its row may cut.
    const waiting = [
      ...list.filter(c => c.column === 'waiting'),
      ...tickets
        .filter(t => viewOf(t).card.column === 'waiting')
        .map(t => ({ ...viewOf(t).card, title: t.question ? `${ticketLabel(t.label).id}: ${t.question}` : t.label })),
    ]

    return (
      <Box
        flexDirection="column"
        paddingX={isBand ? 2 : 1}
        borderStyle={isBand ? 'round' : undefined}
        borderColor={isBand ? C.track : undefined}
      >
        {nowPrompt && (
          <Text wrap="truncate-end">
            <Text color={C.blue} weight="bold">
              {frame} Now{'  '}
            </Text>
            <Text color={C.text} italic>
              “{clip(nowPrompt.title, 60)}”
            </Text>
            {nowPrompt.activity && <Text color={C.subtext} italic> › {nowPrompt.activity}</Text>}
          </Text>
        )}
        {waiting.length > 0 && (
          <Box backgroundColor={tint(C.peach, 0.75)} paddingX={2} marginTop={nowPrompt ? gapY : 0}>
            <Text wrap="truncate-end">
              <Text color={C.peach} weight="bold">
                ⏸ Needs you:{' '}
              </Text>
              <Text color={C.text} weight="bold">
                {waiting[0]?.title}
              </Text>
              {waiting[0]?.note && <Text color={C.subtext}> · {waiting[0].note}</Text>}
              {waiting.length > 1 && <Text color={C.subtext}> · +{waiting.length - 1} more</Text>}
            </Text>
          </Box>
        )}
        {!isBand && (nowPrompt || waiting.length > 0) && <Box marginTop={1} />}
        <Box flexDirection="row" columnGap={1}>
          <Box flexGrow={1} flexShrink={1}>
            <Text wrap="truncate-end">
              {spansView(header())}
              <Text color={C.rule}>{'─'.repeat(Math.max(0, labelWidth))}</Text>
            </Text>
          </Box>
          <Box flexDirection="row" columnGap={1} flexShrink={0}>
            <Button key="toggle-placement" hotkey="p" dimColor onPress={() => act.place(isBand ? 'pane' : 'band')}>
              {isBand ? '▤ pane' : '▁ band'}
            </Button>
            <Button key="toggle-notify" hotkey="n" variant={shown.notify ? 'primary' : 'secondary'} dimColor={!shown.notify} onPress={() => act.toggleNotify()}>
              {shown.notify ? '● notify' : '○ notify'}
            </Button>
          </Box>
        </Box>
        {tickets.length > 0 && ticketHeader()}
        {sorted.map(t => ticketRow(t))}
        {closed.length > 0 && closedHeader()}
        {closed.slice(0, isBand ? KEEP_CLOSED_IN_BAND : closed.length).map(t => ticketRow(t, t.closedAt))}
        {isBand && closed.length > KEEP_CLOSED_IN_BAND && summaryRow('closed-more', '   ', `■ ${closed.length - KEEP_CLOSED_IN_BAND} more closed`)}
        {tickets.length + closed.length > 0 && tops.length > 0 && !isBand && <Box marginTop={1} />}
        {tops.map((card, i) => {
          const hasKids = (c: Card | undefined) => c !== undefined && workersOf(c).shown.length + workersOf(c).hidden + subtasksOf(c).length > 0
          const isSpaced = i > 0 && (hasKids(card) || hasKids(tops[i - 1]))
          return (
            <Box key={`group-${card.id}`} flexDirection="column" marginTop={isSpaced && !isBand ? 1 : 0}>
              {treeRows(card, '', '')}
            </Box>
          )
        })}
      </Box>
    )
}
