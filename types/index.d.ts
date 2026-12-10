export type Column = 'queued' | 'waiting' | 'doing' | 'review' | 'done'
export type Lane = Exclude<Column, 'waiting'>
export type CardKind = 'task' | 'agent' | 'skill'

export type Card = {
  id: string
  title: string
  column: Column
  /** The column the card is drawn in: a waiting card stays where it was. */
  lane: Lane
  kind: CardKind
  note?: string
  /** A longer description, shown when the card is expanded. */
  detail?: string
  /** A prompt card's short name for its group header, from the agent or a summary. */
  label?: string
  /** The card this one is a subtask of. */
  parent?: string
  /** What the last check run for this card failed (`tests`, `lint`, `types`), until one passes. */
  failing?: string
  /** What the main loop is doing for this card right now: `Reading register.tsx`. */
  activity?: string
  /** The subagents that run for this card. */
  agents: string[]
  movedAt: number
}

/** A subagent, or an outside reviewer run as a shell command (Grok, CodeRabbit, ...). */
export type Actor = {
  id: string
  kind?: 'agent' | 'external'
  /** A short tag: `code-review`, `grok`, `explore`. */
  name: string
  /** What it is doing: a skill call (`/code-review high`) or the task's description. */
  description: string
  /** Its type and model: `general-purpose · Sonnet 5.5`. */
  meta?: string
  /** The tool_use_id of an outside reviewer's shell call, to match its notification. */
  toolUseId?: string
  /** The ticket ids its description and prompt name, its own description's first. */
  tickets?: string[]
  model?: string
  /** The card it joined, if any. */
  cardId?: string
  /** `lost`: an outside reviewer whose exit was never seen (its card closed, or the session restarted). */
  status: 'running' | 'ok' | 'stopped' | 'lost'
  tools: number
  startedAt: number
  endedAt?: number
}

/** The part of a session in a batch of ticket tabs: a ticket's agent, or the launcher of the tabs. */
export type Role = { kind: 'ticket' | 'launcher'; id: string }

/** The state of the main loop that the Herdr report uses, for the session that `session` names. */
export type TurnState = {
  session: string
  /** The question that the last answer stopped on. */
  endAsk?: string
  /** Each background shell by its tool_use_id, with the time that it started. */
  shells?: Record<string, number>
  /** The subagents of the main loop that run in the foreground. */
  foreground?: string[]
  role?: Role
  hasOpenedTicket?: boolean
}

/** Where the board draws, and whether it notifies. */
export type View = { notify: boolean; placement: 'band' | 'pane' }

/** A Herdr tab of a ticket in this workspace, with the board its agent published. */
export type Ticket = {
  tab: string
  /** The tab label: `ABC-123: Title`. */
  label: string
  /** What Herdr says of its agent (working, idle, done, blocked, unknown), or `none`. */
  status: string
  /** The sidebar token of its board: `▦ 4/9`, or empty. */
  token: string
  cards: Card[]
  /** What its agent last asked the person, or empty. */
  question: string
  /** The choices of its open question, when one key press answers it; else empty. */
  options: string[]
  /** The pane of its agent, or empty. */
  pane: string
  /** The branch checked out in another pane of the tab (the worktree shell), or empty. */
  branch: string
  /** When its agent last made a tool call or changed its board; 0 when unknown. */
  activeAt: number
  /** The last answers of its agent, the oldest first. */
  feed: FeedItem[]
  /** How many reads in a row found its agent idle or done (a blocked agent counts as settled); 0 while it works. */
  idleReads: number
}

/** An answer of the agent at the end of a turn, as one plain line. */
export type FeedItem = { at: number; text: string }

/** A ticket whose tab closed, as the board last read it. */
export type ClosedTicket = Ticket & { closedAt: number }

declare module 'claude-code' {
  interface PluginState {
    kanban: {
      cards: Card[]
      now: number
      actors: Actor[]
      lastMain: number
      view: View
      expanded: string[]
      /** The session whose board the other values hold. */
      session: string
      /** The ticket tabs of this Herdr workspace, read every few seconds. */
      tickets: Ticket[]
      /** What this session last asked the person: an open question, or its last answer's end. */
      question: string
      /** The choices of the open question, when one key press answers it. */
      options: string[]
      /** The last answers of this session, for the board of the session that launched it. */
      feed: FeedItem[]
      /** The ticket tabs that closed, the newest first, until the person clears them. */
      closed: ClosedTicket[]
      /** The state of the main loop for Herdr, kept so that a reload of the plugin does not lose it. */
      turnState: TurnState
    }
  }
}
