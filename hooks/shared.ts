export const FLASH_MS = 1500
export const TICK_MS = 250
export const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
export const BATCH_MS = 60_000
/** An active card with no tool call for this long shows as idle. */
export const STALL_MS = 3 * 60_000
/** A ticket whose agent works with no tool call and no board change for this long shows no progress. */
export const STALE_MS = 20 * 60_000

// 'claude-opus-5-5' → 'Opus 5.5'; another id is shown as it is.
export const prettyModel = (id: string) => {
  const m = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(id)
  return m ? `${(m[1] ?? '').charAt(0).toUpperCase()}${(m[1] ?? '').slice(1)} ${m[2]}.${m[3]}` : id
}

// The words a person typed at the start of a turn, or '' when the turn has none: an empty or
// tagged turn, a /kanban command, or a background-task notification. A notification can come
// before a typed message in the same turn; then the typed message is the prompt. A typed slash
// command comes in tags; its prompt is the command and its arguments.
const NOTICE_START = '[SYSTEM NOTIFICATION'
const NOTICE_END = '</task-notification>'
const tag = (text: string, name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1]?.trim() ?? ''
export const typedPrompt = (raw: string) => {
  let text = raw.trim()
  if (text.startsWith(NOTICE_START)) {
    const end = text.lastIndexOf(NOTICE_END)
    text = end < 0 ? '' : text.slice(end + NOTICE_END.length).replace(/^\s*<\/system-reminder>/, '').trim()
  }
  const command = tag(text, 'command-name')
  if (/^<command-(name|message)>/.test(text) && command) text = `${command} ${tag(text, 'command-args')}`.trim()
  return text.startsWith('<') || text.startsWith('/kanban') ? '' : text
}

export const clip = (text: string, max = 48) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

// A group card heads other cards and takes no workers: a prompt card, or a /ticket header.
// /ticket on one ticket seeds `t:ticket` with `t:plan`…; on several, `t:ENG-1` with `t:ENG-1:plan`… each.
export const TICKET_HEADER = 't:ticket'
export const isTicketHeader = (id: string) => id === TICKET_HEADER || /^t:[A-Z][A-Z0-9]*-\d+$/.test(id)
export const isGroupId = (id: string) => id.startsWith('turn:') || isTicketHeader(id)

// The board in a few characters for the Herdr sidebar: steps done of all steps, marked by what
// needs a look first. Group cards are no steps. Empty when the board has no step.
export const boardToken = (list: { id: string; column: string; failing?: string }[]) => {
  const steps = list.filter(c => !isGroupId(c.id))
  if (steps.length === 0) return ''
  const done = steps.filter(c => c.column === 'done').length
  const mark = steps.some(c => c.column === 'waiting')
    ? '⏸'
    : steps.some(c => c.failing && c.column !== 'done')
      ? '✗'
      : done === steps.length
        ? '✓'
        : '▦'
  return `${mark} ${done}/${steps.length}`
}
