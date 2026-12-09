import type { EngineInterface } from 'claude-code'

// How a project works, for the board: the phases its ticket skill goes through, and its review
// skills. A project keeps it in `.claude/kanban.json`; a person can keep one for all projects in
// `kanban.json` of the Claude config folder. With neither, the board seeds no phases.

/** A phase of the ticket skill, seeded as a card under the ticket's header. */
export type Phase = {
  id: string
  title: string
  /** The id of the phase this one is a part of. */
  parent?: string
  /** What the agent does with this card, for the skill's prompt; `{card}` stands for its id. */
  hint?: string
}

export type Workflow = {
  /** The skill whose start seeds the phases: `ticket` seeds them for `/ticket ABC-123`. */
  ticketSkill: string
  ticketPhases: Phase[]
  /** The skills that review a change. A phase `review-<skill>` is the card of each. */
  reviewSkills: string[]
  /** The prompt that `/kanban open` gives Claude in a ticket's tab when none is typed. `{id}` and `{title}` stand for the ticket's. */
  launchPrompt: string
  /** The prompt for a ticket that runs with no plan gate, for example in a batch. Default: a plain prompt to fix the ticket. */
  autoLaunchPrompt: string
}

const DEFAULT: Workflow = {
  ticketSkill: 'ticket',
  ticketPhases: [],
  reviewSkills: ['code-review', 'simplify', 'security-review'],
  launchPrompt: '',
  autoLaunchPrompt: '',
}

// Read again at each use, so that an edit to the file applies at once.
export async function readWorkflow($: EngineInterface): Promise<Workflow> {
  const cwd = await $.session.cwd()
  const home = (await $.env.get('CLAUDE_CONFIG_DIR')) || `${await $.env.get('HOME')}/.claude`
  for (const path of [`${cwd}/.claude/kanban.json`, `${home}/kanban.json`]) {
    const text = await $.fs.read(path).catch(() => undefined)
    if (text === undefined) continue
    try {
      const file = (JSON.parse(String(text)) ?? {}) as Partial<Workflow>
      // A value of the wrong type keeps its default.
      const isLike = (key: string, value: unknown) =>
        Object.hasOwn(DEFAULT, key) &&
        Array.isArray(value) === Array.isArray(DEFAULT[key as keyof Workflow]) &&
        typeof value === typeof DEFAULT[key as keyof Workflow]
      const keep = Object.fromEntries(Object.entries(file).filter(([key, value]) => isLike(key, value)))
      return { ...DEFAULT, ...keep }
    } catch {
      await $.ui.toast(`kanban: ${path} is not valid JSON`)
      return DEFAULT
    }
  }
  return DEFAULT
}
