import { expect, mock, test } from 'claude-code/testing'

import { boardToken, typedPrompt } from '../hooks/shared'
import { closingAsk, lastAsk, openQuestion, ticketView } from '../hooks/herdr'

const pane = (surface: 'terminal' | 'desktop', bodyColumns: number, view: { agentId?: string } = {}) => ({
  plugin: 'kanban',
  surface,
  component: 'Pane' as const,
  requestId: 'kanban',
  props: { title: 'Kanban', isFocused: false, bodyColumns, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view } as never,
})

type Rows = {
  findAll(query: { type: 'Button' }): Promise<{ key?: unknown; text?: string }[]>
  press(query: { key: string }): Promise<unknown>
}
// The board opens with each top-level card collapsed; this expands the collapsed ones.
// A team's workflow, as its `.claude/kanban.json` gives it.
const WORKFLOW = {
  ticketPhases: [
    { id: 'plan', title: 'Plan + your approval', hint: 'Move {card} to waiting while the plan waits for approval.' },
    { id: 'setup', title: 'Worktree + ticket In Progress' },
    { id: 'build', title: 'Implement + tests' },
    { id: 'review', title: 'Review' },
    { id: 'review-loop', title: 'Fresh review loop', parent: 'review', hint: 'Before each review pass, move {card} to doing so the subagent joins it; add one subtask per pass under it if it helps.' },
    { id: 'review-simplify', title: '/simplify', parent: 'review' },
    { id: 'review-domain-review', title: '/domain-review', parent: 'review' },
    { id: 'review-security-review', title: '/security-review (auth, params, user data)', parent: 'review' },
    { id: 'review-outside', title: 'Outside reviewers (CodeRabbit, Grok)', parent: 'review', hint: 'Before each outside reviewer, move {card} to doing so the reviewer joins it.' },
    { id: 'verify', title: 'Verify in the running app' },
    { id: 'commit', title: 'Atomic commits' },
    { id: 'report', title: 'Report to you', hint: 'Move {card} to waiting at the end.' },
  ],
  reviewSkills: ['code-review', 'simplify', 'security-review', 'domain-review'],
}

// The project a test session runs in, with its workflow file if one is given.
const project = (on: Parameters<typeof mock.env>[0], flow?: object, at = '/repo/.claude/kanban.json') => {
  mock.env(on, { HOME: '/h' })
  on('session.cwd', async () => ({ value: '/repo' }) as never)
  on('fs.read', async (_, e) => {
    if (flow && e.path === at) return { value: JSON.stringify(flow) } as never
    throw new Error('missing')
  })
}

const openTops = async (ui: Rows) => {
  const rows = await ui.findAll({ type: 'Button' })
  for (const row of rows) {
    if (String(row.key ?? '').startsWith('expand-') && /^▸ [^│├└ ]/.test(row.text ?? '')) await ui.press({ key: String(row.key) })
  }
}

test('the board tool moves cards between columns on every surface', async ($, on) => {
  const clock = mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  await $.tool.call({ tool: 'mcp__kanban__board', cards: [
    { id: 'api', title: 'Add endpoint', column: 'doing' },
    { id: 'web', title: 'Wire the page', column: 'queued' },
  ] } as never)
  await $.tool.call({ tool: 'mcp__kanban__board', cards: [{ id: 'api', column: 'review' }] } as never)

  for (const surface of ['terminal', 'desktop'] as const) {
    for (const width of [100, 40]) {
      const ui = await $.ui.mount(pane(surface, width))
      expect(await ui.find({ type: 'Text', text: /Add endpoint/ })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: /Wire the page/ })).toBeDefined()
      if (width === 100) expect(await ui.find({ type: 'Text', text: /REVIEW/ })).toBeDefined()
      await ui.unmount()
    }
  }

  await clock.advance(2000)
  const { result } = await $.tool.call({ tool: 'mcp__kanban__board', clear: true } as never)
  expect(result).toBe('Board is empty.')
})

test('a subagent joins the card in doing instead of making its own', async ($, on) => {
  project(on, WORKFLOW)
  mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  on('agent.spawn', async () => ({ model: 'haiku', agentId: 'agent-1' }))
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [
    { id: 'find', title: 'Find large tests', column: 'doing' },
  ] } as never)
  await $.agent.spawn({ prompt: 'x', description: 'Count lines', subagentType: 'Explore' } as never)

  const { result } = await $.tool.call({ tool: 'mcp__kanban__board' } as never)
  expect(result).toBe('find: doing')

  const ui = await $.ui.mount(pane('terminal', 100))
  expect(await ui.find({ type: 'Text', text: /Count lines/ })).toBeUndefined()
  await ui.press({ key: 'expand-find' })
  expect(await ui.find({ type: 'Text', text: /Count lines/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Explore · haiku/ })).toBeDefined()
  await ui.unmount()
})

test('a subagent with no card in doing gets a card of its own', async ($, on) => {
  project(on, WORKFLOW)
  mock.clock(on)
  on('agent.spawn', async () => ({ model: 'haiku', agentId: 'agent-2' }))
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true } as never)
  await $.agent.spawn({ prompt: 'x', description: 'Review the diff', subagentType: 'general-purpose' } as never)

  const { result } = await $.tool.call({ tool: 'mcp__kanban__board' } as never)
  expect(result).toBe('agent:agent-2: review')
})

test('the pane shows no log, stage row, timeline or progress line', async ($, on) => {
  project(on, WORKFLOW)
  mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  on('agent.spawn', async () => ({ model: 'haiku', agentId: 'agent-3' }))
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [
    { id: 'scan', title: 'Scan the repo', column: 'doing' },
  ] } as never)
  await $.agent.spawn({ prompt: 'x', description: 'Count lines', subagentType: 'Explore' } as never)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount(pane(surface, 100))
    await openTops(ui)
    expect(await ui.find({ type: 'Text', text: /build|session timeline|session\.log|started · Count lines/ })).toBeUndefined()
    expect(await ui.find({ type: 'Button', key: 'toggle-log' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /\d+% · \d+\/\d+|Opus 5\.5/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /Count lines/ })).toBeDefined()
    await ui.unmount()
  }
})

test('the board is saved for the session a second after it changes', async ($, on) => {
  const clock = mock.clock(on)
  const writes: { key: string; value: unknown }[] = []
  on('store.set', async (_, e) => (writes.push(e as never), { value: undefined }) as never)
  on('session.id', async () => ({ value: 's-1' }))
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [{ id: 'a', title: 'A card', column: 'doing' }] } as never)
  await $.tool.call({ tool: 'mcp__kanban__board', cards: [{ id: 'b', title: 'B card', column: 'queued' }] } as never)
  expect(writes).toEqual([])
  await clock.advance(1000)
  expect(writes.map(w => w.key)).toEqual(['board:s-1'])
  expect((writes[0]?.value as { cards: { id: string }[] }).cards.map(c => c.id)).toEqual(['a', 'b'])
})

test('inside Herdr a save also writes the pane board file and the sidebar token', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  on('session.id', async () => ({ value: 's-1' }))
  mock.env(on, { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p2', HERDR_WORKSPACE_ID: 'w1', HERDR_TAB_ID: 'w1:t1', HOME: '/h' })
  const files: { path: string; text: string }[] = []
  const runs: string[][] = []
  on('fs.write', async (_, e) => (files.push(e), { value: undefined }) as never)
  on('process.run', async (_, e) => (runs.push([...e.argv]), { value: { exitCode: 0, stdout: '', stderr: '' } }) as never)

  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [
    { id: 'a', title: 'A', column: 'done' },
    { id: 'b', title: 'B', column: 'waiting' },
    { id: 'c', title: 'C', column: 'queued' },
  ] } as never)
  await clock.advance(1000)
  expect(files.map(f => f.path)).toEqual(['/h/.local/state/kanban-boards/w1:p2.json'])
  const saved = JSON.parse(files[0]?.text ?? '{}')
  expect([saved.pane, saved.workspace, saved.tab, saved.session, saved.token]).toEqual(['w1:p2', 'w1', 'w1:t1', 's-1', '⏸ 1/3'])
  expect(saved.cards.map((c: { id: string }) => c.id)).toEqual(['a', 'b', 'c'])
  expect(runs).toEqual([['herdr', 'pane', 'report-metadata', 'w1:p2', '--source', 'kanban', '--token', 'board=⏸ 1/3']])

  // An unchanged token is not sent again; an empty board clears it.
  await $.tool.call({ tool: 'mcp__kanban__board', cards: [{ id: 'a', note: 'x' }] } as never)
  await clock.advance(1000)
  expect(runs).toHaveLength(1)
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true } as never)
  await clock.advance(1000)
  expect(runs[1]?.slice(-2)).toEqual(['--clear-token', 'board'])
})

test('inside Herdr the board file carries the question the agent asked the person', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  on('session.id', async () => ({ value: 's-1' }))
  mock.env(on, { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p2', HERDR_WORKSPACE_ID: 'w1', HERDR_TAB_ID: 'w1:t1', HOME: '/h' })
  const questions: string[] = []
  const files: { options: string[]; lastToolAt: number; feed: { text: string }[] }[] = []
  on('fs.write', async (_, e) => (questions.push(JSON.parse(e.text).question), files.push(JSON.parse(e.text)), { value: undefined }) as never)
  on('process.run', async () => ({ value: { exitCode: 0, stdout: '', stderr: '' } }) as never)
  on('turn.complete', async () => ({ text: '' }) as never)
  on('turn.start', async (_, e) => ({ turnId: e.turnId }) as never)
  let answer: () => void = () => undefined
  on('tool.call', { tool: 'AskUserQuestion' }, async () => (await new Promise<void>(r => (answer = r)), { result: 'ok' }) as never)
  const lastQuestion = async () => (await clock.advance(1000), questions.at(-1))

  // A turn's end: the last paragraph of its answer, as one plain line.
  await $.turn.complete({ answer: 'I stopped.\n\n**Go ahead?**\n- Add `GET /docs`?', reason: 'answer', isAborted: false, turnId: 't1', durationMs: 1 } as never)
  expect(await lastQuestion()).toBe('Go ahead? Add GET /docs?')
  // An open question, until the person answers it.
  const asking = $.tool.call({ tool: 'AskUserQuestion', questions: [{ question: 'Which lane?', options: [{ label: 'Left' }, { label: 'Right' }] }] } as never)
  expect(await lastQuestion()).toBe('Which lane?')
  // One question of one choice carries its choices, for the answer buttons of the launcher.
  expect(files.at(-1)?.options).toEqual(['Left', 'Right'])
  // The tool call is the last sign of work.
  expect(files.at(-1)?.lastToolAt).toBeGreaterThan(0)
  answer()
  await asking
  expect(await lastQuestion()).toBe('')
  expect(files.at(-1)?.options).toEqual([])
  // A question that lets the person pick several choices carries none.
  const several = $.tool.call({ tool: 'AskUserQuestion', questions: [{ question: 'Which?', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }] } as never)
  expect(await lastQuestion()).toBe('Which?')
  expect(files.at(-1)?.options).toEqual([])
  answer()
  await several
  // A typed prompt clears it, and an interrupted turn leaves none.
  await $.turn.complete({ answer: 'Ship it?', reason: 'answer', isAborted: false, turnId: 't2', durationMs: 1 } as never)
  expect(await lastQuestion()).toBe('Ship it?')
  await $.turn.start({ text: 'yes', turnId: 't3' } as never)
  expect(await lastQuestion()).toBe('')
  await $.turn.complete({ answer: 'Half done', reason: 'aborted', isAborted: true, turnId: 't3', durationMs: 1 } as never)
  expect(await lastQuestion()).toBe('')
  // Each answer joins the feed as one plain line; an interrupted turn adds none.
  expect(files.at(-1)?.feed.map(f => f.text)).toEqual(['I stopped. Go ahead? Add GET /docs?', 'Ship it?'])
  // The feed keeps the last five answers.
  for (const n of [1, 2, 3, 4, 5]) await $.turn.complete({ answer: `Answer ${n}`, reason: 'answer', isAborted: false, turnId: `a${n}`, durationMs: 1 } as never)
  await clock.advance(1000)
  expect(files.at(-1)?.feed.map(f => f.text)).toEqual(['Answer 1', 'Answer 2', 'Answer 3', 'Answer 4', 'Answer 5'])
  // A long answer keeps its end, where a report says how it ended.
  await $.turn.complete({ answer: `${'x'.repeat(500)}\n\nPR #12 opened.`, reason: 'answer', isAborted: false, turnId: 'a6', durationMs: 1 } as never)
  await clock.advance(1000)
  const long = files.at(-1)?.feed.at(-1)?.text ?? ''
  expect([long.length, long.startsWith('…'), long.endsWith('PR #12 opened.')]).toEqual([400, true, true])
  // A cut at the start of a sentence keeps that sentence.
  const kept = ('Keep this sentence. ' + 'z'.repeat(400)).slice(0, 399)
  await $.turn.complete({ answer: `Intro sentence here. ${kept}`, reason: 'answer', isAborted: false, turnId: 'a8', durationMs: 1 } as never)
  await clock.advance(1000)
  expect(files.at(-1)?.feed.at(-1)?.text).toBe(`…${kept}`)
  // A cut near the start of a sentence starts there.
  await $.turn.complete({ answer: `${'The date column was off by one day. '.repeat(15)}All 12 tests pass.`, reason: 'answer', isAborted: false, turnId: 'a7', durationMs: 1 } as never)
  await clock.advance(1000)
  const cut = files.at(-1)?.feed.at(-1)?.text ?? ''
  expect([cut.startsWith('…The date column'), cut.endsWith('All 12 tests pass.')]).toEqual([true, true])
})

test('inside Herdr the agent reports working, idle, or blocked on its question, and works while a background job runs', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  on('session.id', async () => ({ value: 's-1' }))
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  mock.env(on, { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p2', HERDR_WORKSPACE_ID: 'w1', HERDR_TAB_ID: 'w1:t1', HOME: '/h' })
  const states: string[] = []
  on('process.run', async (_, e) => {
    const argv = [...e.argv]
    if (argv[2] === 'report-agent') {
      expect(argv.slice(0, 9)).toEqual(['herdr', 'pane', 'report-agent', 'w1:p2', '--source', 'custom:kanban', '--agent', 'claude', '--state'])
      states.push([argv[9], ...argv.slice(13)].join(' '))
    }
    return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
  })
  on('turn.complete', async () => ({ text: '' }) as never)
  on('turn.start', async (_, e) => ({ turnId: e.turnId }) as never)
  on('tool.call', { tool: 'Bash' }, async () => ({ result: { stdout: 'started', stderr: '', interrupted: false } }) as never)
  const flush = () => clock.advance(1000)
  on('agent.spawn', async (_, e) => ({ model: 'haiku', agentId: `sub-${e.tool_use_id}` }))
  on('session.cwd', async () => ({ value: '/repo' }) as never)
  on('fs.read', async () => {
    throw new Error('missing')
  })
  on('tool.register', async () => ({ value: undefined }) as never)
  on('command.register', async () => ({ value: { command: 'kanban' } }) as never)
  on('ui.close', async () => ({ value: undefined }) as never)
  on('session.start', async (_, e) => ({ cwd: e.cwd }) as never)
  // A shell that an earlier module of the plugin started: the session state has it, this module does not.
  let oldShell: Record<string, number> | undefined
  on('state.set', { plugin: 'kanban', key: 'turnState' }, async (_, e, next) =>
    next(oldShell ? { ...e, value: { ...e.value, shells: { ...e.value.shells, ...oldShell } } } : e))
  const turn = async (id: string, answer: string, reason = 'answer') => {
    await $.turn.start({ text: 'go', turnId: id } as never)
    await $.turn.complete({ answer, reason, isAborted: reason !== 'answer', turnId: id, durationMs: 1 } as never)
    await flush()
  }

  await turn('t1', 'All 12 tests pass.')
  // An answer that stops on a question waits on the person; its question goes with it.
  await turn('t2', 'The plan has two parts.\n\nShould I start the build?\n\n- Yes\n- No')
  // A question inside a paragraph that goes on asks nothing, and an interrupted turn waits on nothing.
  await turn('t3', 'Why did it fail? The cache was stale.\n\nI fixed it.\n\nThe tests pass.\n\nPR #12 is open.')
  await turn('t4', 'Go on?', 'aborted')
  expect(states).toEqual(['working', 'idle', 'working', 'blocked Should I start the build?', 'working', 'idle', 'working', 'idle'])

  // A turn that starts a background reviewer ends at work, until the reviewer reports.
  states.length = 0
  await $.turn.start({ text: 'review', turnId: 't5' } as never)
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [{ id: 'rev', title: 'Review', column: 'doing' }] } as never)
  await $.tool.call({ tool: 'Bash', tool_use_id: 't-grok', command: 'grok -p "/code-review" --trust', description: 'Grok review', run_in_background: true } as never)
  await $.turn.complete({ answer: 'Grok runs.', reason: 'answer', isAborted: false, turnId: 't5', durationMs: 1 } as never)
  await flush()
  expect(states).toEqual(['working'])
  await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: '<task-notification><tool-use-id>t-grok</tool-use-id><status>completed</status></task-notification>' }] } } as never).catch(() => undefined)
  await flush()
  expect(states).toEqual(['working', 'idle'])

  // A background shell, for example a stack that starts, keeps the session at work until its
  // notification, and for 20 minutes at most.
  states.length = 0
  await $.turn.start({ text: 'stack', turnId: 't5b' } as never)
  await $.tool.call({ tool: 'Bash', tool_use_id: 't-stack', command: 'bin/stack up', description: 'Start the stack', run_in_background: true } as never)
  await $.turn.complete({ answer: 'Waiting for the stack.', reason: 'answer', isAborted: false, turnId: 't5b', durationMs: 1 } as never)
  await flush()
  expect(states).toEqual(['working'])
  await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: '<task-notification><tool-use-id>t-stack</tool-use-id><status>completed</status></task-notification>' }] } } as never).catch(() => undefined)
  await flush()
  expect(states).toEqual(['working', 'idle'])

  // After a reload, the new module takes the kept state: a shell that the old module started keeps
  // the session at work until its notification.
  oldShell = { 't-old': await clock.now() }
  await turn('t5q', 'Ready.')
  oldShell = undefined
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  states.length = 0
  await turn('t5r', 'The stack starts.')
  expect(states).toEqual(['working'])
  await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: '<task-notification><tool-use-id>t-old</tool-use-id><status>completed</status></task-notification>' }] } } as never).catch(() => undefined)
  await flush()
  expect(states).toEqual(['working', 'idle'])
  states.length = 0
  await $.turn.start({ text: 'serve', turnId: 't5c' } as never)
  await $.tool.call({ tool: 'Bash', tool_use_id: 't-serve', command: 'pnpm dev', description: 'Serve', run_in_background: true } as never)
  await $.turn.complete({ answer: 'It serves.', reason: 'answer', isAborted: false, turnId: 't5c', durationMs: 1 } as never)
  await flush()
  await clock.advance(20 * 60_000)
  await $.turn.start({ text: 'x', turnId: 't5d' } as never)
  await $.turn.complete({ answer: 'Done.', reason: 'answer', isAborted: false, turnId: 't5d', durationMs: 1 } as never)
  await flush()
  expect(states).toEqual(['working', 'idle'])

  // A question waits on the person also while a reviewer works.
  states.length = 0
  await $.turn.start({ text: 'review', turnId: 't6' } as never)
  await $.tool.call({ tool: 'Bash', tool_use_id: 't-grok2', command: 'grok -p "/code-review" --trust', description: 'Grok review', run_in_background: true } as never)
  await $.turn.complete({ answer: 'Grok runs. Merge it?', reason: 'answer', isAborted: false, turnId: 't6', durationMs: 1 } as never)
  await flush()
  expect(states).toEqual(['working', 'blocked Grok runs. Merge it?'])
  await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: '<task-notification><tool-use-id>t-grok2</tool-use-id><status>completed</status></task-notification>' }] } } as never).catch(() => undefined)

  // A subagent that Esc cut off ends with the turn that started it; a background one works on.
  const spawn = (id: string, background = false) => $.agent.spawn({ tool_use_id: id, prompt: 'Look', description: 'Look around', subagentType: 'Explore', provider: { kind: 'core' }, parentModel: 'claude-opus-5-5', background, fork: false } as never)
  states.length = 0
  await $.turn.start({ text: 'look', turnId: 't7' } as never)
  await spawn('t-fg')
  await $.turn.complete({ answer: '', reason: 'aborted', isAborted: true, turnId: 't7', durationMs: 1 } as never)
  await flush()
  expect(states).toEqual(['working', 'idle'])
  await $.turn.start({ text: 'look', turnId: 't8' } as never)
  await spawn('t-bg', true)
  await $.turn.complete({ answer: 'It runs.', reason: 'answer', isAborted: false, turnId: 't8', durationMs: 1 } as never)
  await flush()
  expect(states).toEqual(['working', 'idle', 'working'])
})

test("a ticket's agent lists its batch with the name of each session, and its prompt says when to message them", async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  on('session.id', async () => ({ value: 's-eng2' }))
  on('tool.register', async () => ({ value: undefined }) as never)
  on('command.register', async () => ({ value: { command: 'kanban' } }) as never)
  on('ui.close', async () => ({ value: undefined }) as never)
  on('session.start', async (_, e) => ({ cwd: e.cwd }) as never)
  on('prompt.compose', async () => ({ sections: [{ id: 'intro', text: 'You are Claude.', scope: 'shared' }] }) as never)
  let env: Record<string, string> = { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p3', HERDR_WORKSPACE_ID: 'w1', HERDR_TAB_ID: 'w1:t2', HOME: '/h', CLAUDE_CONFIG_DIR: '/h/.cc', KANBAN_LAUNCHER_PANE: 'w1:p1' }
  on('env.get', async (_, e) => ({ value: env[e.name] }) as never)
  const tabs = [
    { tab_id: 'w1:t1', workspace_id: 'w1', label: '⌘ Batch' },
    { tab_id: 'w1:t2', workspace_id: 'w1', label: 'ABC-2: Fix the page' },
    { tab_id: 'w1:t3', workspace_id: 'w1', label: '#45 ABC-3: Add the API' },
    { tab_id: 'w2:t4', workspace_id: 'w2', label: 'ABC-9: Other workspace' },
  ]
  const agents = [
    { tab_id: 'w1:t1', pane_id: 'w1:p1', name: 'op-w1-batch', agent_status: 'idle' },
    { tab_id: 'w1:t2', pane_id: 'w1:p3', name: 'abc-2', agent_status: 'working' },
    { tab_id: 'w1:t3', pane_id: 'w1:p5', name: 'abc-3', agent_status: 'blocked' },
  ]
  const panes = [{ tab_id: 'w1:t3', pane_id: 'w1:p4', agent: null, cwd: '/repo/abc-3' }]
  on('process.run', async (_, e) => {
    const [cli, noun, verb] = [...e.argv]
    if (cli === 'git') return { value: { exitCode: 0, stdout: 'hunter-abc-3\n', stderr: '' } } as never
    const result = verb !== 'list' ? {} : noun === 'tab' ? { tabs } : noun === 'agent' ? { agents } : { panes }
    return { value: { exitCode: 0, stdout: JSON.stringify({ result }), stderr: '' } } as never
  })
  // Claude Code's list of sessions by name, and the board file of each pane with its session.
  const files: Record<string, string> = {
    '/h/.cc/sessions/11.json': JSON.stringify({ sessionId: 's-cmd', name: 'first-app-c2' }),
    '/h/.cc/sessions/12.json': JSON.stringify({ sessionId: 's-eng2', name: 'ABC-2' }),
    '/h/.cc/sessions/13.json': JSON.stringify({ sessionId: 's-eng3', name: 'ABC-3' }),
    '/h/.local/state/kanban-boards/w1:p1.json': JSON.stringify({ tab: 'w1:t1', session: 's-cmd' }),
    // The tab of the board file decides: with a pane id that Herdr gave out again, the session is
    // the one of the earlier ticket, and the name falls back to the ticket id.
    '/h/.local/state/kanban-boards/w1:p5.json': JSON.stringify({ tab: 'w1:t9', session: 's-cmd' }),
  }
  on('fs.list', async (_, e) => ({ value: e.path === '/h/.cc/sessions' ? ['11.json', '12.json', '13.json'].map(name => ({ name, kind: 'file', size: 1, mtimeMs: 0 })) : [] }) as never)
  on('fs.read', async (_, e) => {
    const text = files[e.path]
    if (text) return { value: text } as never
    throw new Error('missing')
  })

  const team = String((await $.tool.call({ tool: 'mcp__kanban__team' } as never)).result)
  expect(team.split('\n')).toEqual([
    'The sessions of this batch. Send a message with the SendMessage tool, to: the name.',
    '- launcher (tab "⌘ Batch") · name "first-app-c2" · agent idle',
    '- ABC-2: Fix the page · you · agent working',
    '- ABC-3: Add the API · name "ABC-3" · agent blocked, branch hunter-abc-3, folder /repo/abc-3',
  ])

  // The first prompt waits for the first read of the tab: the system prompt of a ticket's agent
  // says when to message, and to send its question to the launcher when it stops on one.
  const rules = async () => (await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: [], tools: [], outputStyle: null, traits: [] } as never)).sections.find(s => s.id === 'kanban:team')?.text ?? ''
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  const ticket = await rules()
  expect([ticket.includes('works on ticket ABC-2'), ticket.includes('mcp__kanban__team'), ticket.includes('ask the launcher'), ticket.includes('When you stop on a question to the person, first send the question')]).toEqual([true, true, true, true])

  // The launcher of the tabs gets its own rules, and lists itself as you.
  env = { ...env, HERDR_PANE_ID: 'w1:p1', HERDR_TAB_ID: 'w1:t1', KANBAN_LAUNCHER_PANE: '' }
  await clock.advance(2000)
  const launcher = await rules()
  expect([launcher.includes('This session opened ticket tabs'), launcher.includes('Do not answer a question about what the app must do')]).toEqual([true, true])
  const own = String((await $.tool.call({ tool: 'mcp__kanban__team' } as never)).result)
  expect(own.split('\n')[1]).toBe('- launcher (tab "⌘ Batch") · you · agent idle')
})

test('an answer stops on its last question paragraph, also when notes follow it', () => {
  expect(closingAsk('Which approach?\n\n1. Small\n\n2. Medium\n\n3. Large')).toBe('Which approach?')
  expect(closingAsk('Should I start?\n\n- Yes\n- No')).toBe('Should I start?')
  // As ENG-2150 stopped: the question, its choices, then notes and a sentence with a question inside.
  expect(closingAsk('I stopped.\n\nWhich fix do you want?\n- Airtable\n- Code\n\nThe notes have the snippets.\n\nAlso open: does it show as a diff? Old ones keep the widths.')).toBe('Which fix do you want? Airtable Code')
  expect(closingAsk('Why did it fail? The cache was stale.\n\nI fixed it.')).toBe('')
  expect(closingAsk('All done.')).toBe('')
  expect(closingAsk('Done.\n\n**Should I proceed?**')).toBe('Should I proceed?')
  expect(closingAsk('Which one?\n- A\n- B')).toBe('Which one? A B')
  expect(closingAsk('Push it? (yes/no)')).toBe('Push it? (yes/no)')
})

test('the open question dialog is cut from the bottom of a real Claude Code screen', () => {
  const rule = '─'.repeat(104)
  // Read from a Herdr pane while Claude Code 2.1.336 asked a question.
  const real = ['● I will ask now.', '  1. Red is warm', '', rule, ' ☐ Color', '', 'Pick a color.', '', '❯ 1. Red', '     Select red', '  2. Blue', '     Select blue', '  3. Type something.', rule, '  4. Chat about this', '', 'Enter to select · ↑/↓ to navigate · Esc to cancel', '', ''].join('\n')
  const dialog = openQuestion(real)
  expect(dialog).toContain('Pick a color.')
  expect(dialog).toContain('1. Red')
  expect(dialog).not.toContain('Red is warm')
  // A dialog of another kind, or one with less than two rules in view, is no question.
  expect(openQuestion(real.replace('Enter to select', 'Esc to cancel · Tab to amend'))).toBe('')
  expect(openQuestion(real.replace(`${rule}\n ☐ Color`, ' ☐ Color'))).toBe('')
})

test('a ticket whose steps are all done is not finished while its agent works', () => {
  // A ticket agent that puts only its reviews on the board: each card is done, and it works on.
  const cards = [{ id: 'skill:simplify', title: '/simplify', column: 'done', lane: 'done', kind: 'skill', agents: [], movedAt: 0 }] as never
  const ticket = { tab: 'w1:t2', label: 'ABC-2: Fix', status: 'working', token: '✓ 1/1', cards, question: '', options: [], pane: 'w1:p2', branch: '', activeAt: 0, feed: [], idleReads: 0 }
  expect(ticketView(ticket).card.lane).toBe('doing')
  expect(ticketView({ ...ticket, status: 'idle', idleReads: 2 }).card.lane).toBe('done')
})

test('outside Herdr a save writes no board file and runs nothing', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  mock.env(on, { HOME: '/h' })
  const calls: string[] = []
  on('fs.write', async (_, e) => (calls.push(e.path), { value: undefined }) as never)
  on('process.run', async (_, e) => (calls.push(e.argv.join(' ')), { value: { exitCode: 0, stdout: '', stderr: '' } }) as never)
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [{ id: 'a', title: 'A', column: 'doing' }] } as never)
  await clock.advance(1000)
  expect(calls).toEqual([])
})

test('the sidebar token counts steps and marks what needs a look', () => {
  expect(boardToken([])).toBe('')
  expect(boardToken([{ id: 'turn:1', column: 'doing' }])).toBe('')
  expect(boardToken([{ id: 'turn:1', column: 'doing' }, { id: 'a', column: 'doing' }, { id: 'b', column: 'done' }])).toBe('▦ 1/2')
  expect(boardToken([{ id: 'a', column: 'doing', failing: 'tests' }, { id: 'b', column: 'done' }])).toBe('✗ 1/2')
  expect(boardToken([{ id: 'a', column: 'waiting', failing: 'tests' }])).toBe('⏸ 0/1')
  expect(boardToken([{ id: 'a', column: 'done', failing: 'tests' }])).toBe('✓ 1/1')
})

test('each finished top-level card keeps its own row', async ($, on) => {
  const clock = mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: ['one', 'two', 'three', 'four', 'five', 'six'].map(id => ({ id, title: `Card ${id}`, column: 'done' })) } as never)
  await clock.advance(2000)

  const ui = await $.ui.mount(pane('terminal', 100))
  expect(await ui.find({ type: 'Text', text: /earlier done/ })).toBeUndefined()
  expect(await ui.findAll({ type: 'Text', text: /^Card (one|two|three|four|five|six)$/ })).toHaveLength(6)
  await ui.unmount()
})

test('pressing a row expands it to the full title, detail and subagents', async ($, on) => {
  project(on, WORKFLOW)
  mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  on('agent.spawn', async () => ({ model: 'haiku', agentId: 'agent-9' }))
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [
    { id: 'long', title: 'A title', column: 'doing', detail: 'The whole story of the task' },
  ] } as never)
  await $.agent.spawn({ prompt: 'x', description: 'Dig in', subagentType: 'Explore' } as never)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount(pane(surface, 100))
    expect(await ui.find({ type: 'Text', text: /The whole story/ })).toBeUndefined()
    await ui.press({ key: 'expand-long' })
    expect(await ui.find({ type: 'Text', text: /The whole story of the task/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /⚙ Dig in/ })).toBeDefined()
    await ui.press({ key: 'expand-long' })
    expect(await ui.find({ type: 'Text', text: /The whole story/ })).toBeUndefined()
    await ui.unmount()
  }
})

test('subtasks nest under their card as a tree', async ($, on) => {
  mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [
    { id: 'api', title: 'Build the API', column: 'doing' },
    { id: 'route', title: 'Add the route', column: 'done', parent: 'api' },
    { id: 'spec', title: 'Write the spec', column: 'doing', parent: 'api' },
  ] } as never)

  const ui = await $.ui.mount(pane('terminal', 100))

  await openTops(ui)
  expect(await ui.find({ type: 'Text', text: '├─ ' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '└─ ' })).toBeDefined()
  await ui.unmount()
})

test('a review skill in a subagent prompt names the worker', async ($, on) => {
  project(on, WORKFLOW)
  mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  on('agent.spawn', async () => ({ model: 'claude-sonnet-5-5', agentId: 'agent-r' }))
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [{ id: 'rev', title: 'Fresh review loop', column: 'doing' }] } as never)
  await $.agent.spawn({ prompt: 'Run `/code-review high` on the diff.', description: 'Fresh review pass 1', subagentType: 'general-purpose' } as never)

  const ui = await $.ui.mount(pane('terminal', 120))

  await openTops(ui)
  expect(await ui.find({ type: 'Text', text: /\/code-review high · Fresh review pass 1/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: / · Sonnet 5\.5$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /general-purpose/ })).toBeUndefined()
  await ui.unmount()
})

test('an outside reviewer shell call shows under the card until its notification', async ($, on) => {
  mock.clock(on)
  mock.session(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  on('tool.call', { tool: 'Bash' }, async () => ({ result: { stdout: 'started', stderr: '', interrupted: false } }) as never)
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [{ id: 'rev', title: 'Outside review', column: 'doing' }] } as never)
  await $.tool.call({ tool: 'Bash', tool_use_id: 't-grok', command: 'grok -p "/code-review" --cwd /w --trust', description: 'Run the Grok review', run_in_background: true } as never)

  const ui = await $.ui.mount(pane('terminal', 120))

  await openTops(ui)
  expect(await ui.find({ type: 'Text', text: /◆ / })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: / · Grok CLI$/ })).toBeDefined()
  await ui.unmount()

  // Nothing in the kit stores a row, so the append itself rejects; the hook has run by then.
  await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: '<task-notification><tool-use-id>t-grok</tool-use-id><status>completed</status></task-notification>' }] } } as never)
  const after = await $.ui.mount(pane('terminal', 120))
  await openTops(after)
  expect(await after.find({ type: 'Text', text: /^✓ / })).toBeDefined()
  await after.unmount()
})

test('a waiting card raises the needs-you banner', async ($, on) => {
  mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [{ id: 'q', title: 'Pick a name', column: 'waiting', note: 'two options' }] } as never)

  const ui = await $.ui.mount(pane('terminal', 100))
  expect(await ui.find({ type: 'Text', text: /⏸ Needs you:/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /two options/ })).toBeDefined()
  await ui.unmount()
})

test('a failed test run marks the card in flight until tests pass', async ($, on) => {
  mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  let isFailing = true
  on('tool.call', { tool: 'Bash' }, async () =>
    (isFailing ? { isError: true, result: 'Exit code 1', text: 'Exit code 1' } : { result: { stdout: 'ok', stderr: '', interrupted: false } }) as never,
  )
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [{ id: 'b', title: 'Build it', column: 'doing' }] } as never)
  await $.tool.call({ tool: 'Bash', command: 'cd api && bin/rails test test/models/user_test.rb' } as never)

  let ui = await $.ui.mount(pane('terminal', 120))
  expect(await ui.find({ type: 'Text', text: /^ ✗ tests failing$/ })).toBeDefined()
  await ui.unmount()

  isFailing = false
  await $.tool.call({ tool: 'Bash', command: 'cd api && bin/rails test test/models/user_test.rb' } as never)
  ui = await $.ui.mount(pane('terminal', 120))
  expect(await ui.find({ type: 'Text', text: /^ ✗ tests failing$/ })).toBeUndefined()
  await ui.unmount()
})

test('/ticket seeds its phases; a subagent skill call makes no card', async ($, on) => {
  project(on, WORKFLOW)
  mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  on('tool.call', { tool: 'Skill' }, async () => ({ result: { success: true } }) as never)
  await $.tool.call({ tool: 'Skill', skill: 'ticket', args: 'ABC-1234' } as never)
  const seeded = String((await $.tool.call({ tool: 'mcp__kanban__board' } as never)).result)
  expect(seeded).toContain('t:plan: doing')
  expect(seeded).toContain('t:review-loop: queued')

  await $.tool.call({ tool: 'Skill', skill: 'code-review', agentId: 'agent-x' } as never)
  await $.tool.call({ tool: 'Skill', skill: 'simplify' } as never)
  const after = String((await $.tool.call({ tool: 'mcp__kanban__board' } as never)).result)
  expect(after).not.toContain('skill:code-review')
  expect(after).toContain('t:review-simplify: doing')
})

test('a project with no workflow file seeds no phases; the Claude config folder can give one', async ($, on) => {
  mock.clock(on)
  let home: object | undefined
  mock.env(on, { HOME: '/h' })
  on('session.cwd', async () => ({ value: '/repo' }) as never)
  on('fs.read', async (_, e) => {
    if (home && e.path === '/h/.claude/kanban.json') return { value: JSON.stringify(home) } as never
    throw new Error('missing')
  })
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  on('tool.call', { tool: 'Skill' }, async () => ({ result: { success: true } }) as never)
  const board = async () => String((await $.tool.call({ tool: 'mcp__kanban__board' } as never)).result)
  await $.tool.call({ tool: 'Skill', skill: 'ticket', args: 'ABC-1' } as never)
  await $.tool.call({ tool: 'Skill', skill: 'domain-review' } as never)
  await $.tool.call({ tool: 'Skill', skill: 'code-review' } as never)
  expect(await board()).toBe('skill:code-review: review')

  home = { ticketPhases: [{ id: 'design', title: 'Design' }], reviewSkills: ['audit'] }
  await $.tool.call({ tool: 'Skill', skill: 'ticket', args: 'ABC-2' } as never)
  await $.tool.call({ tool: 'Skill', skill: 'audit' } as never)
  await $.tool.call({ tool: 'Skill', skill: 'simplify' } as never)
  expect((await board()).split('\n')).toEqual(['t:ticket: doing', 't:design: doing', 'skill:audit: review'])
})

test('a main-loop tool call shows as the activity of the card in flight, under its expanded row', async ($, on) => {
  mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  on('tool.call', { tool: 'Read' }, async () => ({ result: { type: 'text', file: { filePath: '/a/register.tsx', content: '', numLines: 0, startLine: 1, totalLines: 0 } } }) as never)
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [{ id: 'w', title: 'Work', column: 'doing' }] } as never)
  await $.tool.call({ tool: 'Read', file_path: '/a/register.tsx' } as never)

  const ui = await $.ui.mount(pane('terminal', 120))
  expect(await ui.find({ type: 'Text', text: /Reading register\.tsx/ })).toBeUndefined()
  await ui.press({ key: 'expand-w' })
  expect(await ui.find({ type: 'Text', text: /› Reading register\.tsx/ })).toBeDefined()
  await ui.unmount()
})

test('a worker joins the card that names its ticket, not the newest card', async ($, on) => {
  project(on, WORKFLOW)
  const clock = mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  let n = 0
  on('agent.spawn', async () => ({ model: 'claude-opus-5-5', agentId: `agent-${++n}` }))
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [
    { id: 'a', title: 'ABC-3517 OAuth cancel message', column: 'doing' },
    { id: 'b', title: 'ABC-3515 Retry screen on drop', column: 'queued' },
  ] } as never)
  await clock.advance(1000)
  await $.tool.call({ tool: 'mcp__kanban__board', cards: [{ id: 'b', column: 'doing' }] } as never)
  await $.agent.spawn({ prompt: 'Review /w/dev-abc-3517-oauth for security bugs', description: 'Security review of change', subagentType: 'general-purpose' } as never)

  const ui = await $.ui.mount(pane('terminal', 120))
  await ui.press({ key: 'expand-b' })
  await ui.press({ key: 'expand-a' })
  const rows = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  const at3517 = rows.findIndex(t => /ABC-3517/.test(t ?? ''))
  const at3515 = rows.findIndex(t => /ABC-3515/.test(t ?? ''))
  const atWorker = rows.findIndex(t => /Security review of change/.test(t ?? ''))
  expect(atWorker).toBeGreaterThan(at3517)
  expect(atWorker).toBeLessThan(at3515)
  await ui.unmount()
})

test('a collapsed subtask counts its finished workers in one row', async ($, on) => {
  mock.clock(on)
  mock.session(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  on('tool.call', { tool: 'Bash' }, async () => ({ result: { stdout: '', stderr: '', interrupted: false } }) as never)
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [{ id: 'turn:g', title: 'review it', column: 'doing' }] } as never)
  await $.tool.call({ tool: 'mcp__kanban__board', cards: [{ id: 'r', title: 'Review', column: 'doing', parent: 'turn:g' }] } as never)
  for (let i = 1; i <= 5; i++) {
    await $.tool.call({ tool: 'Bash', tool_use_id: `g-${i}`, command: 'grok -p "/code-review" --trust', description: `Grok pass ${i}`, run_in_background: true } as never)
    await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: `<task-notification><tool-use-id>g-${i}</tool-use-id><status>completed</status></task-notification>` }] } } as never)
  }

  const ui = await $.ui.mount(pane('terminal', 120))

  await openTops(ui)
  expect(await ui.findAll({ type: 'Text', text: /^Grok pass \d$/ })).toHaveLength(0)
  expect(await ui.find({ type: 'Text', text: /✓ 5 finished · grok/ })).toBeDefined()
  await ui.press({ key: 'expand-r' })
  expect(await ui.findAll({ type: 'Text', text: /^Grok pass \d$/ })).toHaveLength(5)
  await ui.unmount()
})

test('a worker moves to its ticket card once that card appears', async ($, on) => {
  project(on, WORKFLOW)
  mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  on('agent.spawn', async () => ({ model: 'claude-opus-5-5', agentId: 'plan-3466' }))
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [{ id: '3469', title: 'ABC-3469 MCP search tools', column: 'doing' }] } as never)
  await $.agent.spawn({ prompt: 'Plan the ticket', description: 'Plan ABC-3466 search_docs', subagentType: 'Plan' } as never)
  await $.tool.call({ tool: 'mcp__kanban__board', cards: [{ id: '3466', title: 'ABC-3466 search_docs tool', column: 'doing' }] } as never)

  const ui = await $.ui.mount(pane('terminal', 120))

  await openTops(ui)
  const rows = (await ui.findAll({ type: 'Text' })).map(t => t.text ?? '')
  const at3466 = rows.findIndex(t => /ABC-3466 search_docs tool/.test(t))
  const atWorker = rows.findIndex(t => /^Plan ABC-3466 search_docs$/.test(t))
  expect(atWorker).toBeGreaterThan(at3466)
  await ui.unmount()
})

test('the theme palette paints with theme keys', { options: { palette: 'theme' } }, async ($, on) => {
  mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [{ id: 'd', title: 'Doing card', column: 'doing' }, { id: 'w', title: 'Waiting card', column: 'waiting' }] } as never)

  const ui = await $.ui.mount(pane('terminal', 100))
  expect(JSON.stringify(await ui.find({ type: 'Text', text: /DOING/ }))).toContain('"color":"suggestion"')
  expect(JSON.stringify(await ui.find({ type: 'Text', text: /⏸ Needs you:/ }))).toContain('"color":"warning"')
  expect(JSON.stringify(await ui.find({ type: 'Text', text: /DOING/ }))).not.toContain('#')
  await ui.unmount()
})

test('the default palette paints with hex colours', async ($, on) => {
  mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [{ id: 'd', title: 'Doing card', column: 'doing' }] } as never)

  const ui = await $.ui.mount(pane('terminal', 100))
  expect(JSON.stringify(await ui.find({ type: 'Text', text: /DOING/ }))).toContain('"color":"#89b4fa"')
  await ui.unmount()
})

const band = (surface: 'terminal' | 'desktop') => ({
  plugin: 'kanban',
  surface,
  component: 'AbovePrompt' as const,
  props: { hasSurvey: false, isWorking: true, maxRows: 20, bodyColumns: 120, scroll: { offset: 0, bodyRows: 19 }, view: {} } as never,
})

test('the board draws above the prompt by default and moves to a pane on request', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  let opened = ''
  on('ui.open', async (_, e) => ((opened = e.id), { value: { isPlaced: true } }) as never)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [{ id: 'b', title: 'Band card', column: 'doing' }] } as never)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Text', text: /Band card/ })).toBeDefined()
    await ui.unmount()
  }

  const ui = await $.ui.mount(band('terminal'))
  await ui.press({ key: 'toggle-placement' })
  expect(opened).toBe('kanban')
  await ui.unmount().catch(() => undefined)
  const side = await $.ui.mount(pane('terminal', 100))
  expect(await side.find({ type: 'Text', text: /Band card/ })).toBeDefined()
  await side.unmount()
})

test('a command that only waits for a reviewer is no reviewer; a closed card loses its reviewer', async ($, on) => {
  mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  on('tool.call', { tool: 'Bash' }, async () => ({ result: { stdout: '', stderr: '', interrupted: false } }) as never)
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [{ id: 'r', title: 'Review', column: 'doing' }] } as never)
  await $.tool.call({ tool: 'Bash', tool_use_id: 'w-1', command: 'while pgrep -f "grok -p" >/dev/null; do sleep 5; done', description: 'Wait until the Grok review exits', run_in_background: true } as never)
  await $.tool.call({ tool: 'Bash', tool_use_id: 'g-1', command: 'cd /w && grok -p "/code-review" --cwd /w --trust', description: 'Run the Grok review', run_in_background: true } as never)

  let ui = await $.ui.mount(pane('terminal', 120))

  await openTops(ui)
  expect(await ui.find({ type: 'Text', text: /Wait until the Grok review exits/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^Run the Grok review$/ })).toBeDefined()
  await ui.unmount()

  await $.tool.call({ tool: 'mcp__kanban__board', cards: [{ id: 'r', column: 'done' }] } as never)
  ui = await $.ui.mount(pane('terminal', 120))
  expect(await ui.find({ type: 'Text', text: /no exit seen/ })).toBeDefined()
  await ui.unmount()
})

test('a prompt with no work is the Now line; with work it heads its group under the agent label', async ($, on) => {
  mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [{ id: 'turn:x', title: 'please grab all the tickets in my Ready for Eng column and start', column: 'doing' }] } as never)

  let ui = await $.ui.mount(pane('terminal', 120))
  expect(await ui.find({ type: 'Text', text: /Now/ })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'expand-turn:x' })).toBeUndefined()
  await ui.unmount()

  await $.tool.call({ tool: 'mcp__kanban__board', group: 'Ready-for-Eng batch', cards: [{ id: 'a', title: 'ABC-1 Fix it', column: 'doing' }] } as never)
  ui = await $.ui.mount(pane('terminal', 120))
  expect(await ui.find({ type: 'Text', text: /^Ready-for-Eng batch$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^.{0,4}Now/ })).toBeUndefined()
  await ui.unmount()
})

test('the Now line hides while other cards are open', async ($, on) => {
  mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [{ id: 'a', title: 'ABC-1 Fix it', column: 'doing' }] } as never)
  await $.tool.call({ tool: 'mcp__kanban__board', cards: [{ id: 'turn:z', title: 'keep going', column: 'doing' }] } as never)

  const ui = await $.ui.mount(pane('terminal', 120))
  expect(await ui.find({ type: 'Text', text: /^ABC-1 Fix it$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^.{0,4}Now/ })).toBeUndefined()
  await ui.unmount()
})

test('a prompt with no group name gets a Haiku label', async ($, on) => {
  const clock = mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  on('model.complete', async () => ({ value: { isAnswered: true, text: 'Phone number rework', usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }) as never)
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [{ id: 'turn:y', title: 'okay new plan: rework the phone field', column: 'doing' }] } as never)
  await $.tool.call({ tool: 'mcp__kanban__board', cards: [{ id: 'b', title: 'ABC-1765 Phone', column: 'doing' }] } as never)
  await clock.advance(10)

  const ui = await $.ui.mount(pane('terminal', 120))
  expect(await ui.find({ type: 'Text', text: /^Phone number rework$/ })).toBeDefined()
  await ui.unmount()
})

test('a finished prompt group shows only its own row until it is expanded', async ($, on) => {
  mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [{ id: 'turn:d', title: 'tidy the board', column: 'doing' }] } as never)
  await $.tool.call({ tool: 'mcp__kanban__board', group: 'Board tidy', cards: [{ id: 'a', title: 'Move buttons', column: 'done' }, { id: 'b', title: 'Drop footer', column: 'done' }] } as never)
  await $.tool.call({ tool: 'mcp__kanban__board', cards: [{ id: 'turn:d', column: 'done' }] } as never)

  const ui = await $.ui.mount(pane('terminal', 120))
  expect(await ui.find({ type: 'Text', text: /^Board tidy$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Move buttons/ })).toBeUndefined()
  await ui.press({ key: 'expand-turn:d' })
  expect(await ui.find({ type: 'Text', text: /^Move buttons$/ })).toBeDefined()
  await ui.unmount()
})

test('an expanded card adds facts, not the row again; a mentioned skill names no worker', async ($, on) => {
  project(on, WORKFLOW)
  mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  on('agent.spawn', async () => ({ model: 'claude-opus-5-5', agentId: 'plan-1' }))
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [{ id: 'p', title: 'ABC-3569 greeting', column: 'doing', note: 'planning' }] } as never)
  await $.agent.spawn({ prompt: 'Plan ABC-3569. Say whether the change needs /security-review.', description: 'Plan ABC-3569 greeting', subagentType: 'Plan' } as never)

  const ui = await $.ui.mount(pane('terminal', 120))
  expect(await ui.find({ type: 'Text', text: /\/security-review/ })).toBeUndefined()
  await ui.press({ key: 'expand-p' })
  expect(await ui.find({ type: 'Text', text: /doing for .* · 1 worker, 1 running/ })).toBeDefined()
  expect(await ui.findAll({ type: 'Text', text: /^planning$/ })).toHaveLength(1)
  await ui.unmount()
})

test('/ticket phases sit under a ticket header; later cards and reviewers join the ticket', async ($, on) => {
  project(on, WORKFLOW)
  const clock = mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  on('tool.call', { tool: 'Skill' }, async () => ({ result: { success: true } }) as never)
  on('tool.call', { tool: 'Bash' }, async () => ({ result: { stdout: '', stderr: '', interrupted: false } }) as never)
  await $.tool.call({ tool: 'Skill', skill: 'ticket', args: 'ABC-3529' } as never)
  await clock.advance(1000)
  await $.tool.call({ tool: 'mcp__kanban__board', group: 'ABC-3529 gate module reads', cards: [{ id: 'outside', title: 'Outside review', column: 'doing' }] } as never)
  await $.tool.call({ tool: 'Bash', tool_use_id: 'g-9', command: 'cd /w && grok -p "/code-review" --trust', description: 'Grok review', run_in_background: true } as never)

  const ui = await $.ui.mount(pane('terminal', 140))

  await openTops(ui)
  const rows = (await ui.findAll({ type: 'Text' })).map(t => t.text ?? '')
  const at = (re: RegExp) => rows.findIndex(t => re.test(t))
  const header = at(/^ABC-3529 gate module reads$/)
  expect(header).toBeGreaterThanOrEqual(0)
  expect(at(/^Plan \+ your approval$/)).toBeGreaterThan(header)
  expect(at(/^Outside review$/)).toBeGreaterThan(header)
  expect(at(/^Grok review$/)).toBeGreaterThan(at(/^Outside review$/))
  await ui.unmount()
})

test('a card for another ticket stays out of the open /ticket header', async ($, on) => {
  project(on, WORKFLOW)
  mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  on('tool.call', { tool: 'Skill' }, async () => ({ result: { success: true } }) as never)
  await $.tool.call({ tool: 'Skill', skill: 'ticket', args: 'ABC-3661' } as never)
  await $.tool.call({ tool: 'mcp__kanban__board', group: 'ABC-3661 MCP my details', cards: [{ id: 'pr', title: 'Open PR for ABC-3661', column: 'queued' }] } as never)
  await $.tool.call({ tool: 'mcp__kanban__board', cards: [{ id: 'abc-3663', title: 'ABC-3663 complete the profile', column: 'doing' }] } as never)
  await $.tool.call({ tool: 'mcp__kanban__board', group: 'ABC-3664 invite-waiting reason', cards: [{ id: 'build', title: 'Build invite waiting', column: 'doing' }] } as never)

  const ui = await $.ui.mount(pane('terminal', 140))

  await openTops(ui)
  const rows = (await ui.findAll({ type: 'Text' })).map(t => t.text ?? '')
  const at = (re: RegExp) => rows.findIndex(t => re.test(t))
  expect(at(/ABC-3661 MCP my details {2}0\/8 done/)).toBeGreaterThanOrEqual(0)
  expect(rows[at(/^Open PR for ABC-3661$/) - 3]).toBe('└─ ')
  expect(rows[at(/^ABC-3663 complete the profile$/) - 3]).not.toMatch(/─ $/)
  expect(at(/ABC-3664 invite-waiting reason {2}0\/1 done/)).toBeGreaterThanOrEqual(0)
  expect(rows[at(/^Build invite waiting$/) - 3]).toBe('└─ ')
  await ui.unmount()
})

test('a worker joins the card in doing within its ticket, not a queued card that names the ticket', async ($, on) => {
  project(on, WORKFLOW)
  const clock = mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  on('tool.call', { tool: 'Skill' }, async () => ({ result: { success: true } }) as never)
  on('agent.spawn', async () => ({ model: 'claude-opus-5-5', agentId: 'agent-1' }))
  await $.tool.call({ tool: 'Skill', skill: 'ticket', args: 'ABC-3661' } as never)
  await $.tool.call({ tool: 'mcp__kanban__board', cards: [{ id: 'pr', title: 'Open PR for ABC-3661', column: 'queued' }] } as never)
  await clock.advance(1000)
  await $.tool.call({ tool: 'mcp__kanban__board', cards: [{ id: 't:review', column: 'doing' }, { id: 't:review-domain-review', column: 'doing' }] } as never)
  await $.agent.spawn({ prompt: 'Domain review of the ABC-3661 change in /w/dev-abc-3661', description: 'Domain review group B', subagentType: 'general-purpose' } as never)
  await $.tool.call({ tool: 'mcp__kanban__board', cards: [{ id: 'commit', title: 'Commit ABC-3661', column: 'queued' }] } as never)

  const ui = await $.ui.mount(pane('terminal', 140))

  await openTops(ui)
  const rows = (await ui.findAll({ type: 'Text' })).map(t => t.text ?? '')
  const at = (re: RegExp) => rows.findIndex(t => re.test(t))
  expect(at(/^Domain review group B$/)).toBeGreaterThan(at(/^\/domain-review$/))
  expect(at(/^Domain review group B$/)).toBeLessThan(at(/^Outside reviewers/))
  await ui.unmount()
})

test('/ticket on two tickets seeds a header and phases per ticket, and routes cards, skills and workers to each', async ($, on) => {
  project(on, WORKFLOW)
  const clock = mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  on('tool.call', { tool: 'Skill' }, async () => ({ result: { success: true } }) as never)
  on('agent.spawn', async () => ({ model: 'claude-opus-5-5', agentId: 'agent-1' }))
  await $.tool.call({ tool: 'Skill', skill: 'ticket', args: 'abc-3671 and abc-3669' } as never)
  await $.tool.call({ tool: 'mcp__kanban__board', group: 'ABC-3671 MCP texts', cards: [{ id: 't:ABC-3671:plan', column: 'done' }] } as never)
  await $.tool.call({ tool: 'mcp__kanban__board', group: 'ABC-3669 MCP host', cards: [{ id: 't:ABC-3669:plan', column: 'done' }] } as never)
  await clock.advance(1000)
  await $.tool.call({ tool: 'mcp__kanban__board', cards: [{ id: 't:ABC-3669:build', column: 'doing' }, { id: 'pr-3671', title: 'Open PR for ABC-3671', column: 'queued' }] } as never)
  await $.tool.call({ tool: 'mcp__kanban__board', cards: [{ id: 'fixture', title: 'Shared fixture', column: 'queued' }] } as never)
  await $.agent.spawn({ prompt: 'Build ABC-3669 in /w/dev-abc-3669', description: 'Build host', subagentType: 'general-purpose' } as never)
  await $.tool.call({ tool: 'Skill', skill: 'domain-review', args: 'ABC-3671' } as never)

  const ui = await $.ui.mount(pane('terminal', 140))

  await openTops(ui)
  const rows = (await ui.findAll({ type: 'Text' })).map(t => t.text ?? '')
  const at = (re: RegExp) => rows.findIndex(t => re.test(t))
  const h3671 = at(/^ABC-3671 MCP texts$/)
  const h3669 = at(/^ABC-3669 MCP host$/)
  const [first, second] = h3671 < h3669 ? [h3671, h3669] : [h3669, h3671]
  const under = (re: RegExp, header: number) => {
    const row = rows.findIndex((t, i) => i > header && re.test(t))
    return row > header && (header === second || row < second)
  }
  expect(first).toBeGreaterThanOrEqual(0)
  expect(rows.filter(t => t === 'Implement + tests')).toHaveLength(2)
  expect(under(/^Open PR for ABC-3671$/, h3671)).toBe(true)
  expect(under(/^Shared fixture$/, h3669)).toBe(true)
  expect(under(/^Build host$/, h3669)).toBe(true)
  expect(under(/\/domain-review$/, h3671)).toBe(true)
  await ui.unmount()
})

test('a typed /ticket seeds the phases, and the skill prompt names them', async ($, on) => {
  project(on, WORKFLOW)
  mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  on('command.run', async () => ({ text: '' }))
  on('skill.prompt', async (_, e) => ({ text: e.text }))
  await $.command.run({ command: 'development:ticket', args: 'ABC-3700' } as never)
  const prompt = await $.skill.prompt({ skill: 'development:ticket', text: 'Tackle the ticket.' } as never)

  expect(prompt.text).toMatch(/^Tackle the ticket\.\n\nThe kanban board now holds this ticket's phases .*t:plan/)
  const ui = await $.ui.mount(pane('terminal', 140))
  await openTops(ui)
  expect(await ui.find({ type: 'Text', text: 'Plan + your approval' })).toBeDefined()
  await ui.unmount()
})

test('a card waiting on you raises a native notification until notify is turned off', async ($, on) => {
  project(on, WORKFLOW)
  mock.clock(on)
  mock.store(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  const sent: string[] = []
  on('ui.notify', async (_, e) => {
    sent.push(e.text)
    return { value: { isSent: true, channel: 'terminal' } } as never
  })
  await $.tool.call({ tool: 'mcp__kanban__board', cards: [{ id: 'plan', title: 'Approve the plan', column: 'waiting' }] } as never)
  await $.command.run({ command: 'kanban', args: 'notify off' } as never)
  await $.tool.call({ tool: 'mcp__kanban__board', cards: [{ id: 'report', title: 'Read the report', column: 'waiting' }] } as never)

  expect(sent).toEqual(['Needs you: Approve the plan'])
})

test('pressing a subagent row shows its transcript, and pressing it again goes back', async ($, on) => {
  project(on, WORKFLOW)
  mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  on('agent.spawn', async () => ({ model: 'claude-opus-5-5', agentId: 'agent-7' }))
  const views: (string | undefined)[] = []
  on('ui.view', async (_, e) => {
    views.push(e.agentId)
    return { value: {} } as never
  })
  await $.tool.call({ tool: 'mcp__kanban__board', cards: [{ id: 'review', title: 'Review', column: 'doing' }] } as never)
  await $.agent.spawn({ prompt: 'Review the change', description: 'Fresh review pass 1', subagentType: 'general-purpose' } as never)

  const ui = await $.ui.mount(pane('terminal', 140))

  await openTops(ui)
  await ui.press({ key: 'view-agent-7' })
  expect(views).toEqual(['agent-7'])
  await ui.unmount()
  const shown = await $.ui.mount(pane('terminal', 140, { agentId: 'agent-7' }))
  await openTops(shown)
  await shown.press({ key: 'view-agent-7' })
  expect(views).toEqual(['agent-7', undefined])
  await shown.unmount()
})

test('an expanded group lists each of its cards, and shows paused when idle', async ($, on) => {
  const clock = mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  const cardsOf = (ids: string[], column: string) => ids.map(id => ({ id, title: `Card ${id}`, column, parent: 'turn:g' }))
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [{ id: 'turn:g', title: 'ABC-429 Billing period labels', column: 'doing' }] } as never)
  await $.tool.call({ tool: 'mcp__kanban__board', cards: [
    ...cardsOf(['d1', 'd2'], 'done'), ...cardsOf(['open1'], 'doing'), ...cardsOf(['d3', 'd4', 'd5'], 'done'), ...cardsOf(['q1'], 'queued'),
  ] } as never)
  await clock.advance(10 * 60_000)

  const ui = await $.ui.mount(pane('terminal', 140))

  await openTops(ui)
  const rows = (await ui.findAll({ type: 'Text' })).map(t => t.text ?? '')
  const at = (re: RegExp) => rows.findIndex(t => re.test(t))
  expect(rows.filter(t => /^Card (d\d|open1|q1)$/.test(t))).toHaveLength(7)
  expect(at(/paused 10m/)).toBeGreaterThanOrEqual(0)
  await ui.unmount()
})

test('the line that waits on background agents names them as the board does', async ($, on) => {
  project(on, WORKFLOW)
  mock.clock(on)
  on('ui.render', async () => ({ type: 'Text', props: {}, children: ['ENGINE LINE'] }) as never)
  on('agent.spawn', async () => ({ model: 'haiku', agentId: 'agent-w1' }))
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [{ id: 'rev', title: 'Review', column: 'doing' }] } as never)
  await $.agent.spawn({ prompt: 'x', description: 'Domain review B', subagentType: 'general-purpose' } as never)

  const line = (agents: { id: string; agentType: string }[], isExpanded = false) => ({
    plugin: 'kanban',
    surface: 'terminal' as const,
    component: 'TurnDuration' as const,
    props: { word: 'Baked', durationMs: 3000, isExpanded, waitingFor: { agents, workflows: 0 } } as never,
  })
  const ui = await $.ui.mount(line([{ id: 'agent-w1', agentType: 'general-purpose' }, { id: 'other', agentType: 'Explore' }]))
  expect(await ui.find({ type: 'Text', text: /Domain review B/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\+1 more/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /ENGINE LINE/ })).toBeDefined()
  await ui.unmount()

  for (const props of [line([{ id: 'other', agentType: 'Explore' }]), line([{ id: 'agent-w1', agentType: 'general-purpose' }], true)]) {
    const plain = await $.ui.mount(props)
    expect(await plain.find({ type: 'Text', text: /Domain review B/ })).toBeUndefined()
    await plain.unmount()
  }
})

test("Claude's question shows the card waiting on the person, else the card in flight", async ($, on) => {
  mock.clock(on)
  on('ui.render', async () => ({ type: 'engine', ref: 0 }) as never)
  const dialog = {
    plugin: 'kanban',
    surface: 'terminal' as const,
    component: 'AskUserQuestion' as const,
    props: { tool: 'AskUserQuestion', questions: [] } as never,
  }
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, group: 'Ready batch', cards: [
    { id: 'plan', title: 'Plan the fix', column: 'doing' },
  ] } as never)
  let ui = await $.ui.mount(dialog)
  expect(await ui.find({ type: 'Text', text: /On: / })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Plan the fix/ })).toBeDefined()
  await ui.unmount()

  await $.tool.call({ tool: 'mcp__kanban__board', cards: [{ id: 'pick', title: 'Pick an approach', column: 'waiting', note: 'A or B' }] } as never)
  ui = await $.ui.mount(dialog)
  expect(await ui.find({ type: 'Text', text: /Needs you/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Pick an approach/ })).toBeDefined()
  await ui.unmount()

  await $.tool.call({ tool: 'mcp__kanban__board', clear: true } as never)
  ui = await $.ui.mount(dialog)
  expect(await ui.find({ type: 'Text', text: /Needs you|On: / })).toBeUndefined()
  await ui.unmount()
})

test('a background-task notification is no typed prompt, unless a typed message follows it', async () => {
  const notice = '[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event.\n<task-notification>\n<status>completed</status>\n</task-notification>'
  expect(typedPrompt(notice)).toBe('')
  expect(typedPrompt(`${notice}\n</system-reminder>\nship it`)).toBe('ship it')
  expect(typedPrompt('[SYSTEM NOTIFICATION - NOT USER INPUT] cut short')).toBe('')
  expect(typedPrompt('<task-notification></task-notification>')).toBe('')
  expect(typedPrompt('  fix the save button ')).toBe('fix the save button')
  // A typed slash command is its name and arguments; a /kanban one is no prompt.
  const command = (name: string, args: string) => `<command-message>${name.slice(1)}</command-message>\n<command-name>${name}</command-name>\n<command-args>${args}</command-args>\nBase directory for this skill: /x`
  expect(typedPrompt(command('/ship-ticket', 'ABC-658 --auto'))).toBe('/ship-ticket ABC-658 --auto')
  expect(typedPrompt(command('/kanban:batch-tickets', 'next'))).toBe('')
  expect(typedPrompt(command('/ship-ticket', 'fix <Modal> overlap'))).toBe('/ship-ticket fix <Modal> overlap')
})

test('a subagent run makes no prompt card; a typed slash command heads the group of its cards', async ($, on) => {
  const clock = mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  const statuses: (string | undefined)[] = []
  on('ui.status', async (_, e) => (statuses.push(e.text), { value: undefined }) as never)
  on('session.id', async () => ({ value: 's-1' }))
  on('turn.start', async (_, e) => ({ turnId: e.turnId }) as never)
  await $.turn.start({ text: 'You are a domain reviewer. Review the diff.', turnId: 't1', agentId: 'agent-1' } as never)
  expect((await $.tool.call({ tool: 'mcp__kanban__board' } as never)).result).toBe('Board is empty.')

  await $.turn.start({ text: '<command-message>ship-ticket</command-message>\n<command-name>/ship-ticket</command-name>\n<command-args>ABC-658 --auto</command-args>', turnId: 't2' } as never)
  await $.tool.call({ tool: 'mcp__kanban__board', group: 'ABC-658 One definition', cards: [{ id: 'st:plan', title: 'Plan', column: 'doing' }] } as never)
  const ui = await $.ui.mount(pane('terminal', 120))
  expect(await ui.find({ type: 'Text', text: /^ABC-658 One definition$/ })).toBeDefined()
  await ui.unmount()
  // The status line counts a step that waits, and leaves out the columns with none.
  await $.tool.call({ tool: 'mcp__kanban__board', cards: [{ id: 'st:plan', column: 'waiting' }, { id: 'st:build', title: 'Build', column: 'queued' }] } as never)
  await clock.advance(1000)
  expect(statuses.at(-1)).toBe('▦ 1 ⏸ waiting · 1 queued')
})

test('a waiting ticket says why it waits, and its question is the paragraph that asks', () => {
  const step = (column: string, note?: string) => ({ id: 'st:plan', title: 'Plan', column, lane: 'doing', kind: 'task', agents: [], movedAt: 0, note })
  const ticket = { tab: 'w1:t5', label: 'ABC-658: One definition', status: 'idle', idleReads: 2, question: '', options: [], feed: [], cards: [step('waiting', 'Stopped: high-risk money change')] }
  expect(ticketView(ticket as never).reason).toBe('Stopped: high-risk money change')
  expect(ticketView({ ...ticket, cards: [step('doing', 'Reading the code')] } as never).reason).toBeUndefined()
  const answer = 'I stopped before the plan.\n\nQuestion: should I go on with no plan gate?\n\nState:\n- No worktree.\n\nYour options:\n1. Go on.\n2. Gate the plan.'
  expect(lastAsk(answer)).toBe('Question: should I go on with no plan gate?')
  expect(lastAsk('Done. All tests pass.\n\nThe branch is pushed.')).toBe('The branch is pushed.')
  // A heading or a code line that ends in a question mark is no question.
  expect(lastAsk('Should I push?\n\n## Root cause?\n\nThe cache was stale.')).toBe('Should I push?')
  expect(lastAsk('#604 is green. Should I merge it?\n\nOptions:\n1. Merge\n2. Wait')).toBe('#604 is green. Should I merge it?')
  expect(lastAsk('Done.\n\n    const lazy = /\\w+?/')).toBe('const lazy = /\\w+?/')
})

test('a group starts collapsed in the lane of its open work, and expands to its cards', async ($, on) => {
  mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  await $.tool.call({ tool: 'mcp__kanban__board', clear: true, cards: [{ id: 'turn:x', title: 'ship the fix', column: 'doing' }] } as never)
  await $.tool.call({ tool: 'mcp__kanban__board', group: 'Ship fix', cards: [
    { id: 'a', title: 'Card a', column: 'done' },
    { id: 'b', title: 'Card b', column: 'review' },
  ] } as never)

  let ui = await $.ui.mount(pane('terminal', 120))
  expect(await ui.find({ type: 'Text', text: /^Ship fix$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Card [ab]$/ })).toBeUndefined()
  // The rail runs through Queued and Doing and stops on Review.
  expect(await ui.find({ type: 'Text', text: /^●━+●━+[◉◎]╌+○$/ })).toBeDefined()
  await ui.unmount()

  // A card that waits on the person keeps the group on its rail, with a one-cell head.
  await $.tool.call({ tool: 'mcp__kanban__board', cards: [{ id: 'b', column: 'waiting' }, { id: 'c', title: 'Card c', column: 'waiting' }] } as never)
  ui = await $.ui.mount(pane('terminal', 120))
  expect(await ui.find({ type: 'Text', text: /^⏸ $/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^●━+●━+◉╌+○$/ })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'expand-b' })).toBeUndefined()
  await ui.press({ key: 'expand-turn:x' })
  expect(await ui.find({ type: 'Button', key: 'expand-a' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'expand-b' })).toBeDefined()
  await ui.unmount()
})

test('/ship-ticket leaves the board alone: it can only open the tab of its ticket', async ($, on) => {
  mock.clock(on)
  on('session.model', async () => ({ value: 'claude-opus-5-5' }))
  on('tool.call', { tool: 'Skill' }, async () => ({ result: { success: true } }) as never)
  await $.tool.call({ tool: 'mcp__kanban__board', cards: [{ id: 'a', title: 'A', column: 'done' }] } as never)
  await $.tool.call({ tool: 'Skill', skill: 'ship-ticket', args: 'ABC-7 --auto' } as never)
  expect(String((await $.tool.call({ tool: 'mcp__kanban__board' } as never)).result)).toBe('a: done')
})

// About 4 s: the clock moves 20 minutes, and the board ticks every 250 ms of it.
test('inside Herdr the board shows the ticket tabs of its workspace, each with its board', { timeoutMs: 15_000 }, async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  on('session.id', async () => ({ value: 's-1' }))
  const tools: string[] = []
  on('tool.register', async (_, e) => (tools.push(e.name), { value: undefined }) as never)
  on('command.register', async () => ({ value: { command: 'kanban' } }) as never)
  on('ui.open', async () => ({ value: { isPlaced: true } }) as never)
  on('ui.close', async () => ({ value: undefined }) as never)
  on('session.start', async (_, e) => ({ cwd: e.cwd }) as never)
  const notified: string[] = []
  on('ui.notify', async (_, e) => (notified.push(e.text), { value: { isSent: true, channel: 'terminal' } }) as never)
  const toasts: string[] = []
  on('ui.toast', async (_, e) => (toasts.push(e.text), { value: undefined }) as never)
  mock.env(on, { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', HERDR_WORKSPACE_ID: 'w1', HERDR_TAB_ID: 'w1:t1', HOME: '/h' })
  const statuses: (string | undefined)[] = []
  on('ui.status', async (_, e) => (statuses.push(e.text), { value: undefined }) as never)
  let isUp = true
  let tabs = [
    { tab_id: 'w1:t1', workspace_id: 'w1', label: 'Own tab' },
    { tab_id: 'w1:t3', workspace_id: 'w1', label: '#45 ABC-3: Add the API' },
    { tab_id: 'w1:t6', workspace_id: 'w1', label: 'ABC-6: Half-written board' },
    { tab_id: 'w1:t2', workspace_id: 'w1', label: 'ABC-2: Fix the page' },
    { tab_id: 'w1:t4', workspace_id: 'w1', label: 'dev-some-branch' },
    { tab_id: 'w2:t5', workspace_id: 'w2', label: 'ABC-5: Other workspace' },
    { tab_id: 'w1:t7', workspace_id: 'w1', label: 'ABC-7: Reused pane' },
    { tab_id: 'w1:t8', workspace_id: 'w1', label: 'ABC-8: Long run' },
  ]
  // A second agent in a split pane comes first; the agent with the ticket's name wins.
  let agents = [
    { tab_id: 'w1:t2', pane_id: 'w1:p8', name: 'helper', agent_status: 'idle' },
    { tab_id: 'w1:t2', pane_id: 'w1:p2', name: 'abc-2', agent_status: 'working' },
    // A half-written board file, and the file of an older tab that had the same pane id.
    { tab_id: 'w1:t6', pane_id: 'w1:p9', name: 'abc-6', agent_status: 'working' },
    { tab_id: 'w1:t7', pane_id: 'w1:p7', name: 'abc-7', agent_status: 'idle' },
    { tab_id: 'w1:t8', pane_id: 'w1:p10', name: 'abc-8', agent_status: 'working' },
  ]
  // The worktree shell beside the agent of ABC-2.
  const panes = [
    { tab_id: 'w1:t2', pane_id: 'w1:p2', agent: 'claude', cwd: '/repo/development' },
    { tab_id: 'w1:t2', pane_id: 'w1:p11', cwd: '/repo/x', foreground_cwd: '/repo/dev-abc-2-fix' },
  ]
  const ran: string[] = []
  // What the agent of ABC-2 shows on its screen.
  let screen = ''
  // What Herdr reads of an idle agent's screen, by pane.
  const agentScreens: Record<string, string> = {}
  // Claude Code's question dialog, as Herdr reads it: the dialog sits between two rules above its footer.
  const rule = '─'.repeat(40)
  const dialog = (question: string, labels: string[]) =>
    [rule, ' ☐ Pick', '', question, '', ...labels.map((l, i) => `${i === 0 ? '❯' : ' '} ${i + 1}. ${l}`), `  ${labels.length + 1}. Type something.`, rule, `  ${labels.length + 2}. Chat about this`, '', 'Enter to select · ↑/↓ to navigate · Esc to cancel', ''].join('\n')
  on('process.run', async (_, e) => {
    const argv = [...e.argv]
    if (argv[1] === 'pane' && argv[2] === 'read') return { value: { exitCode: 0, stdout: screen, stderr: '' } } as never
    if (argv[1] === 'agent' && argv[2] === 'read') return { value: { exitCode: 0, stdout: agentScreens[argv[3] ?? ''] ?? '', stderr: '' } } as never
    if (argv[0] === 'git') return { value: { exitCode: 0, stdout: `${(argv[2] ?? '').split('/').pop()}\n`, stderr: '' } } as never
    if (argv[1] === 'agent' && argv[2] === 'get') {
      const status = agents.find(a => a.pane_id === argv[3])?.agent_status
      return { value: { exitCode: 0, stdout: JSON.stringify({ result: { agent: { agent_status: status } } }), stderr: '' } } as never
    }
    if (argv[2] !== 'list') return (ran.push(argv.join(' ')), { value: { exitCode: 0, stdout: '', stderr: '' } }) as never
    const list = argv[1] === 'tab' ? { tabs } : argv[1] === 'pane' ? { panes } : { agents }
    return { value: { exitCode: isUp ? 0 : 1, stdout: JSON.stringify({ result: list }), stderr: '' } } as never
  })
  const step = (id: string, title: string, column: string, extra: object = {}) => ({ id, title, column, lane: column === 'waiting' ? 'doing' : column, parent: 't:ticket', kind: 'task', agents: [], movedAt: 0, ...extra })
  let board2: object = {
    tab: 'w1:t2', token: '▦ 1/3', updatedAt: 1, lastToolAt: 2,
    feed: [{ at: 1, text: 'Found the bug in the page.' }, { at: 2, text: 'Tests pass; on to the review.' }],
    cards: [
      { id: 't:ticket', title: 'ABC-2', column: 'doing', lane: 'doing', kind: 'task', agents: [], movedAt: 0 },
      step('t:plan', 'Plan', 'done'),
      step('t:build', 'Write the fix', 'doing', { failing: 'tests' }),
      step('t:review', 'Review', 'queued'),
    ],
  }
  on('fs.read', async (_, e) => {
    const file = String(e.path).split('/').pop()
    if (file === 'w1:p9.json') return { value: '{"tab": "w1:t3", "tok' } as never
    if (file === 'w1:p7.json') return { value: JSON.stringify({ tab: 'w0:t0', token: '✓ 9/9' }) } as never
    if (file === 'w1:p10.json') return { value: JSON.stringify({ tab: 'w1:t8', token: '▦ 0/1', updatedAt: 1, lastToolAt: 1, cards: [step('a', 'Run the suite', 'doing')] }) } as never
    if (file !== 'w1:p2.json') throw new Error('missing')
    return { value: JSON.stringify(board2) } as never
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  // Inside Herdr the agent gets the tool that opens ticket tabs.
  expect(tools).toEqual(['board', 'open_ticket', 'open_operation', 'team'])
  await clock.advance(5000)
  const texts = async (ui: { findAll(q: { type: 'Text' }): Promise<{ text?: string }[]> }) => (await ui.findAll({ type: 'Text' })).map(t => t.text ?? '')

  let ui = await $.ui.mount(pane('terminal', 160))
  let all = await texts(ui)
  // The id, PR, progress and step come first; the title last.
  expect(all).toContain('ABC-2')
  expect(all).toContain(' #45')
  expect(all).toContain('  1/3')
  expect(all).toContain('  ✗ tests')
  expect(all).toContain('  Fix the page')
  expect(all.some(t => /^ {2}Write the fix \d+[smh]$/.test(t))).toBe(true)
  expect(all).toContain('  no agent')
  expect(all.some(t => /9\/9/.test(t))).toBe(false)
  // A ticket at work with no tool call and no board change for 20 minutes shows no progress.
  expect(all).not.toContain(expect.stringMatching(/no progress/))
  for (const other of [/Own tab/, /dev-some-branch/, /Other workspace/]) expect(all.some(t => other.test(t))).toBe(false)
  // Pressing a row shows the last answers of its agent, its steps and its worktree branch; ↗ moves Herdr to its tab.
  expect(all).not.toContain('Review')
  expect(all.some(t => t.endsWith('Tests pass; on to the review.'))).toBe(false)
  await ui.press({ key: 'expand-tab:w1:t2' })
  all = await texts(ui)
  expect(all).toContain('Review')
  const at = (text: string) => all.findIndex(t => t.endsWith(text))
  expect(at('Found the bug in the page.')).toBeGreaterThan(-1)
  expect(at('Found the bug in the page.')).toBeLessThan(at('Tests pass; on to the review.'))
  expect(all.some(t => /⎇ dev-abc-2-fix/.test(t))).toBe(true)
  await ui.press({ key: 'focus-tab:w1:t2' })
  expect(ran).toContain('herdr tab focus w1:t2')
  await ui.unmount()

  // ABC-2 stops on a question of two choices: it moves first, notifies once, and one press answers it.
  agents = agents.map(a => (a.pane_id === 'w1:p2' ? { ...a, agent_status: 'blocked' } : a))
  board2 = { ...board2, question: 'Which lane?', options: ['Left', 'Right'] }
  await clock.advance(5000)
  await clock.advance(5000)
  expect(notified).toEqual(['ABC-2 needs you: Which lane?'])
  // A blocked agent that goes idle (the person pressed Esc) still needs the person: no second alert.
  agents = agents.map(a => (a.pane_id === 'w1:p2' ? { ...a, agent_status: 'idle' } : a))
  await clock.advance(2000)
  agents = agents.map(a => (a.pane_id === 'w1:p2' ? { ...a, agent_status: 'blocked' } : a))
  await clock.advance(2000)
  expect(notified).toEqual(['ABC-2 needs you: Which lane?'])
  ui = await $.ui.mount(pane('terminal', 160))
  all = await texts(ui)
  expect(all).toContain('↳ Which lane?')
  expect(all).toContain('  needs you')
  expect(all.indexOf('ABC-2')).toBeLessThan(all.indexOf('ABC-6'))
  expect(all.some(t => /^\d+ tickets$/.test(t))).toBe(true)
  expect(all).toContain('1 ⏸ needs you')
  // The status line counts the tickets too: a commander has no cards, and a survey can hide its band.
  expect(statuses.at(-1)).toMatch(/^\d+ tickets · 1 ⏸ needs you · \d+ working$/)
  // The banner names the question; an agent that stopped with no board waits for its first prompt.
  expect(all).toContain('ABC-2: Which lane?')
  expect(all).toContain('  ready')
  screen = `● Earlier output\n${dialog('Which\n lane?', ['Left', 'Right'])}`
  // A second press while the first is on its way sends nothing.
  await Promise.all([ui.press({ key: 'answer-tab:w1:t2-1' }), ui.press({ key: 'answer-tab:w1:t2-1' }).catch(() => undefined)])
  expect(ran.filter(r => r.includes('send-keys'))).toEqual(['herdr agent send-keys w1:p2 2'])
  const answerKeys = async () => (await ui.findAll({ type: 'Button' })).map(b => String(b.key)).filter(k => k.startsWith('answer-'))
  expect(await answerKeys()).toEqual([])
  await ui.unmount()
  // The buttons stay hidden while the ticket still publishes the question it was answered.
  await clock.advance(5000)
  ui = await $.ui.mount(pane('terminal', 160))
  expect(await answerKeys()).toEqual([])
  await ui.unmount()

  // A question the ticket no longer publishes gets no key, even with its dialog on the screen.
  board2 = { ...board2, question: 'Stale?', options: ['A', 'B'] }
  await clock.advance(5000)
  ui = await $.ui.mount(pane('terminal', 160))
  board2 = { ...board2, question: '', options: [] }
  screen = dialog('Stale?', ['A', 'B'])
  await ui.press({ key: 'answer-tab:w1:t2-0' })
  expect(ran.filter(r => r.includes('send-keys'))).toHaveLength(1)
  await ui.unmount()

  // Herdr says blocked for a permission prompt too, where 1 is Yes: no key goes to it.
  board2 = { ...board2, question: 'Ship it?', options: ['Yes', 'No'] }
  // The question answered in its tab stays in the transcript above the permission prompt.
  screen = `· Ship it? → Yes\n${rule}\n Bash command\n rm -rf build\n Ship it? Do you want to proceed?\n ❯ 1. Yes\n   2. Yes, and do not ask again\n   3. No\n\n Esc to cancel · Tab to amend\n`
  await clock.advance(5000)
  ui = await $.ui.mount(pane('terminal', 160))
  expect(await answerKeys()).toEqual(['answer-tab:w1:t2-0', 'answer-tab:w1:t2-1'])
  await ui.press({ key: 'answer-tab:w1:t2-0' })
  // Nor to an agent that no longer waits on a question.
  screen = dialog('Ship it?', ['Yes', 'No'])
  agents = agents.map(a => (a.pane_id === 'w1:p2' ? { ...a, agent_status: 'working' } : a))
  await ui.press({ key: 'answer-tab:w1:t2-0' })
  expect(ran.filter(r => r.includes('send-keys'))).toHaveLength(1)
  // A choice that could not go shows its buttons again.
  expect(await answerKeys()).toEqual(['answer-tab:w1:t2-0', 'answer-tab:w1:t2-1'])
  await ui.unmount()

  // After 20 minutes with no sign of work, a working ticket shows no progress, also on the status line.
  await clock.advance(20 * 60_000)
  ui = await $.ui.mount(pane('terminal', 160))
  expect((await texts(ui)).some(t => /no progress/.test(t))).toBe(true)
  expect(statuses.at(-1)).toMatch(/◌ no progress/)
  await ui.unmount()

  // A ticket that opens again in a new tab within one read did not close.
  tabs = tabs.map(t => (t.tab_id === 'w1:t2' ? { ...t, tab_id: 'w1:t21' } : t))
  await clock.advance(5000)
  tabs = tabs.map(t => (t.tab_id === 'w1:t21' ? { ...t, tab_id: 'w1:t2' } : t))
  await clock.advance(5000)
  expect(toasts).not.toContain('■ ABC-2 closed')

  // A Herdr that does not answer keeps the last list.
  isUp = false
  await clock.advance(5000)
  ui = await $.ui.mount(pane('terminal', 160))
  expect(await texts(ui)).toContain('ABC-2')
  await ui.unmount()
  // A closed tab leaves the live list, and its last read stays under the closed tickets with its
  // last answer and no buttons, until the person clears it.
  isUp = true
  tabs = tabs.filter(t => t.tab_id !== 'w1:t2')
  await clock.advance(5000)
  ui = await $.ui.mount(pane('terminal', 160))
  all = await texts(ui)
  expect(all).toContain('ABC-3')
  expect(all).toContain('1 closed')
  expect(all.indexOf('ABC-3')).toBeLessThan(all.indexOf('ABC-2'))
  // The last answer keeps its end when it is cut: a report ends on its outcome.
  const lastLine = (await ui.findAll({ type: 'Text' })).find(t => t.text === 'Tests pass; on to the review.') as { props?: { wrap?: string } } | undefined
  expect(lastLine?.props?.wrap).toBe('truncate-start')
  expect(all.some(t => /^ {2}closed \d+s · was on Write the fix$/.test(t))).toBe(true)
  const buttons = async () => (await ui.findAll({ type: 'Button' })).map(b => String(b.key))
  expect((await buttons()).filter(k => k.includes('w1:t2'))).toEqual([expect.stringMatching(/^expand-closed:w1:t2:\d+$/)])
  await ui.unmount()
  expect(toasts).toContain('■ ABC-2 closed')

  // A ticket that Herdr lists again, also in a new tab, is live again. A new ticket in its old tab
  // id leaves the closed one as it was.
  const eng2 = { tab_id: 'w1:t2', workspace_id: 'w1', label: 'ABC-2: Fix the page' }
  tabs = [...tabs, { ...eng2, tab_id: 'w1:t20' }]
  await clock.advance(5000)
  ui = await $.ui.mount(pane('terminal', 160))
  expect(await texts(ui)).not.toContain('1 closed')
  await ui.unmount()
  tabs = tabs.filter(t => t.tab_id !== 'w1:t20')
  await clock.advance(5000)
  tabs = [...tabs, eng2]
  await clock.advance(5000)
  tabs = tabs.filter(t => t.tab_id !== 'w1:t2')
  await clock.advance(5000)
  tabs = [...tabs, { ...eng2, label: 'ABC-9: New in an old tab' }]
  await clock.advance(5000)
  ui = await $.ui.mount(pane('terminal', 160))
  all = await texts(ui)
  expect(all).toContain('1 closed')
  expect(all.some(t => /^ {2}closed \d+s · was on Write the fix$/.test(t))).toBe(true)
  await ui.unmount()

  // An agent that Herdr reads idle once, between two tool calls, does not stop its ticket; idle
  // on the next read too, it does.
  const setStatus = (pane: string, status: string) => (agents = agents.map(a => (a.pane_id === pane ? { ...a, agent_status: status } : a)))
  const eng8 = async () => {
    ui = await $.ui.mount(pane('terminal', 160))
    const row = (await texts(ui)).find(t => /ABC-8/.test(t) && t.includes('▸')) ?? ''
    await ui.unmount()
    return row
  }
  setStatus('w1:p10', 'idle')
  await clock.advance(2000)
  expect(await eng8()).not.toMatch(/needs you/)
  await clock.advance(2000)
  expect(await eng8()).toMatch(/needs you/)
  setStatus('w1:p10', 'working')
  await clock.advance(2000)
  expect(await eng8()).not.toMatch(/needs you/)
  // Herdr says idle while the agent waits for a background shell: the ticket still works.
  agentScreens['w1:p10'] = '● Waiting on Grok.\n\n✻ Crunched for 2m · 1 shell still running\n──\n❯ \n  -- INSERT -- ⏵⏵ auto mode on · 1 shell'
  setStatus('w1:p10', 'idle')
  await clock.advance(2000)
  await clock.advance(2000)
  expect(await eng8()).not.toMatch(/needs you/)
  // Text that only quotes the words is no wait.
  agentScreens['w1:p10'] = '● The footer said "· 1 shell still running".\n  ⏵⏵ auto mode on'
  await clock.advance(2000)
  await clock.advance(2000)
  expect(await eng8()).toMatch(/needs you/)
  delete agentScreens['w1:p10']
  setStatus('w1:p10', 'working')
  await clock.advance(2000)

  // The session of a ticket shows no other ticket, and the tickets it stops showing did not close.
  tabs = tabs.map(t => (t.tab_id === 'w1:t1' ? { ...t, label: 'ABC-1: Own ticket' } : t))
  await clock.advance(5000)
  // With no live ticket left, a closed ticket's age still counts.
  await clock.advance(120_000)
  ui = await $.ui.mount(pane('terminal', 160))
  all = await texts(ui)
  expect(all.some(t => /ABC-3|ABC-9/.test(t))).toBe(false)
  expect(all).toContain('1 closed')
  expect(all.some(t => /^ {2}closed 2m · /.test(t))).toBe(true)
  await ui.press({ key: 'clear-closed' })
  expect((await texts(ui)).some(t => /ABC-2|closed/.test(t))).toBe(false)
  await ui.unmount()
  expect(notified).toEqual(['ABC-2 needs you: Which lane?', 'ABC-8 needs you', 'ABC-8 needs you'])
})

test('inside Herdr a new session deletes the board files of gone panes after a day', async ($, on) => {
  const day = 24 * 3600_000
  const at = 30 * day
  const clock = mock.clock(on, { now: at })
  mock.store(on)
  on('session.id', async () => ({ value: 's-1' }))
  on('tool.register', async () => ({ value: undefined }) as never)
  on('command.register', async () => ({ value: { command: 'kanban' } }) as never)
  on('ui.close', async () => ({ value: undefined }) as never)
  on('session.start', async (_, e) => ({ cwd: e.cwd }) as never)
  mock.env(on, { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', HERDR_WORKSPACE_ID: 'w1', HERDR_TAB_ID: 'w1:t1', HOME: '/h' })
  const file = (name: string, age: number) => ({ name, kind: 'file', size: 1, mtimeMs: at - age })
  on('fs.list', async () => ({ value: [file('w1:p1.json', 9 * day), file('w9:p2.json', 2 * day), file('w9:p3.json', 3600_000)] }) as never)
  const ran: string[] = []
  on('process.run', async (_, e) => {
    if (e.argv[1] === 'pane' && e.argv[2] === 'list') return { value: { exitCode: 0, stdout: JSON.stringify({ result: { panes: [{ tab_id: 'w1:t1', pane_id: 'w1:p1' }] } }), stderr: '' } } as never
    return (ran.push(e.argv.join(' ')), { value: { exitCode: 0, stdout: '', stderr: '' } }) as never
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  await clock.advance(10)
  expect(ran.filter(r => r.startsWith('rm'))).toEqual(['rm -f -- /h/.local/state/kanban-boards/w9:p2.json'])
})

test('/kanban open makes a tab for a ticket in this workspace, with a shell and its agent', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  mock.env(on, { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', HERDR_WORKSPACE_ID: 'w1', HERDR_TAB_ID: 'w1:t1', HOME: '/h', CLAUDE_CONFIG_DIR: '/h/.claude-work' })
  on('session.cwd', async () => ({ value: '/repo' }) as never)
  let flow: object | undefined
  on('fs.read', async (_, e) => {
    if (flow && e.path === '/repo/.claude/kanban.json') return { value: JSON.stringify(flow) } as never
    throw new Error('missing')
  })
  let tabs = [
    { tab_id: 'w1:t1', workspace_id: 'w1', label: 'commander' },
    { tab_id: 'w1:t2', workspace_id: 'w1', label: '#45 ABC-2: Fix the page' },
    { tab_id: 'w2:t3', workspace_id: 'w2', label: 'ABC-7: Other workspace' },
  ]
  // What herdr answers to `agent start` and `pane split`: a reply, or an error.
  let started: object = { result: {} }
  let split: object = { result: { pane: { pane_id: 'w1:p9' } } }
  const ran: string[][] = []
  on('process.run', async (_, e) => {
    const argv = [...e.argv]
    ran.push(argv)
    const [, noun, verb] = argv
    const out =
      noun === 'tab' && verb === 'list' ? { result: { tabs } }
      : noun === 'tab' && verb === 'create' ? { result: { root_pane: { pane_id: 'w1:p8' }, tab: { tab_id: 'w1:t9' } } }
      : noun === 'pane' && verb === 'split' ? split
      : noun === 'agent' && verb === 'start' ? started
      : { result: {} }
    const isError = 'error' in out
    return { value: { exitCode: isError ? 1 : 0, stdout: JSON.stringify(out), stderr: '' } } as never
  })
  const open = async (args: string) => (ran.length = 0, String((await $.command.run({ command: 'kanban', args: `open ${args}` } as never)).text))
  const env = ['--env', 'CLAUDE_CONFIG_DIR=/h/.claude-work']

  expect(await open("abc-12 Fix the user's login -- /ticket ABC-12")).toBe("Opened ABC-12: Fix the user's login in tab w1:t9, with: /ticket ABC-12")
  expect(ran.slice(1)).toEqual([
    ['herdr', 'tab', 'create', '--workspace', 'w1', '--cwd', '/repo', '--label', "ABC-12: Fix the user's login", '--no-focus', ...env],
    ['herdr', 'pane', 'split', 'w1:p8', '--direction', 'right', '--cwd', '/repo', '--no-focus', ...env, '--env', 'KANBAN_LAUNCHER_PANE=w1:p1'],
    // The session gets the ticket's name, so that other sessions can message it.
    ['herdr', 'agent', 'start', 'abc-12', '--kind', 'claude', '--pane', 'w1:p9', '--timeout', '60000', '--', '--name', 'ABC-12'],
    ['herdr', 'agent', 'prompt', 'w1:p9', '/ticket ABC-12'],
  ])
  // A prompt goes to Claude as one argument, never through a shell; a backslash at its end goes.
  await open("ABC-11 Quotes -- x\\'; echo INJECTED # it's \\")
  expect(ran.at(-1)).toEqual(['herdr', 'agent', 'prompt', 'w1:p9', "x\\'; echo INJECTED # it's"])
  expect(ran.flat().some(a => a.includes('INJECTED') && a !== "x\\'; echo INJECTED # it's")).toBe(false)
  // With no prompt typed, the workflow's launch prompt; with none, or one of the wrong type, no prompt.
  flow = { launchPrompt: 'Plan {id}: {title}' }
  await open('ABC-13 Add the export')
  expect(ran.at(-1)).toEqual(['herdr', 'agent', 'prompt', 'w1:p9', 'Plan ABC-13: Add the export'])
  flow = { launchPrompt: '/ticket {id} \\\n' }
  await open('ABC-20 Ends in a backslash')
  expect(ran.at(-1)).toEqual(['herdr', 'agent', 'prompt', 'w1:p9', '/ticket ABC-20'])
  flow = { launchPrompt: null }
  expect(await open('ABC-14 Quiet start')).toBe('Opened ABC-14: Quiet start in tab w1:t9.')
  expect(ran.at(-1)?.slice(1, 3)).toEqual(['agent', 'start'])
  // A Claude that waits for the person, or that did not start in time, keeps its tab, and the
  // person gets the prompt to send. A failure before the agent's pane exists closes the tab.
  started = { error: { code: 'agent_not_ready', message: 'blocked during startup' } }
  expect(await open('ABC-15 Trust it -- go')).toBe('Opened ABC-15: Trust it in tab w1:t9, but Claude waits for you there (for example, to trust the folder). Send it this prompt yourself: go')
  started = { error: { code: 'timeout', message: 'timed out' } }
  expect(await open('ABC-19 Slow start')).toBe('Opened ABC-19: Slow start in tab w1:t9, but Claude did not start: timed out.')
  expect(ran.some(a => a[2] === 'close' || a[2] === 'prompt')).toBe(false)
  started = { result: {} }
  split = { error: { code: 'pane_not_found', message: 'no such pane' } }
  expect(await open('ABC-16 Broken split')).toBe('Herdr refused: no such pane')
  expect(ran.at(-1)).toEqual(['herdr', 'tab', 'close', 'w1:t9'])
  split = { result: { pane: { pane_id: 'w1:p9' } } }
  // A ticket with a tab in any workspace gets it focused: herdr names each agent once.
  expect(await open('ABC-2 Fix the page')).toBe('ABC-2 has a tab already (w1:t2). Herdr shows it now.')
  expect(ran.at(-1)).toEqual(['herdr', 'tab', 'focus', 'w1:t2'])
  expect(await open('ABC-7 Other workspace')).toBe('ABC-7 has a tab already (w2:t3). Herdr shows it now.')
  expect(ran.some(a => a[2] === 'create')).toBe(false)
  // The agent opens a tab through its open_ticket tool, the same way.
  flow = { launchPrompt: '/ticket {id}' }
  ran.length = 0
  const viaTool = await $.tool.call({ tool: 'mcp__kanban__open_ticket', id: 'abc-21', title: ' Opened  by the agent ' } as never)
  expect(String(viaTool.result)).toBe('Opened ABC-21: Opened by the agent in tab w1:t9, with: /ticket ABC-21')
  expect(ran.at(-1)).toEqual(['herdr', 'agent', 'prompt', 'w1:p9', '/ticket ABC-21'])
  expect(String((await $.tool.call({ tool: 'mcp__kanban__open_ticket', id: 'not an id', title: 'X' } as never)).result)).toMatch(/^Usage/)
  // A batch gives a mode: the project's prompt of that mode, else a plain prompt that starts the agent.
  const batch = async (id: string, mode: string) => {
    await $.tool.call({ tool: 'mcp__kanban__open_ticket', id, title: 'Batch', mode } as never)
    return ran.at(-1)?.at(-1)
  }
  flow = { launchPrompt: '/ticket {id}', autoLaunchPrompt: '/ticket {id} --auto' }
  expect(await batch('ABC-22', 'auto')).toBe('/ticket ABC-22 --auto')
  expect(await batch('ABC-23', 'plan-gate')).toBe('/ticket ABC-23')
  flow = {}
  expect(await batch('ABC-24', 'auto')).toMatch(/^Work on ABC-24: Batch\. .*Do not wait for my approval/)
  expect(await batch('ABC-25', 'plan-gate')).toMatch(/^Work on ABC-25: Batch\. .*Wait for my approval of the plan/)
  // No title, or a session in a ticket's own tab, opens nothing.
  expect(await open('ABC-17')).toMatch(/^Usage: \/kanban open/)
  tabs = tabs.map(t => (t.tab_id === 'w1:t1' ? { ...t, label: 'ABC-1: Own ticket' } : t))
  expect(await open('ABC-18 Nested')).toBe('This tab belongs to a ticket. Open tickets from the session that launches them.')
  expect(ran.some(a => a[2] === 'create')).toBe(false)
})

// About 5 s: the clock moves two hours, and the board reads the tabs every 2 s of it.
test('a commander runs the next step of its batch when a ticket tab closes or its agent stops', { timeoutMs: 30_000 }, async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  on('command.register', async () => ({ value: { command: 'kanban' } }) as never)
  on('ui.open', async () => ({ value: { isPlaced: true } }) as never)
  on('ui.close', async () => ({ value: undefined }) as never)
  on('session.start', async (_, e) => ({ cwd: e.cwd }) as never)
  on('tool.register', async () => ({ value: undefined }) as never)
  on('session.id', async () => ({ value: 's-1' }))
  on('ui.toast', async () => ({ value: undefined }) as never)
  on('ui.notify', async () => ({ value: { isSent: true, channel: 'terminal' } }) as never)
  mock.env(on, { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', HERDR_WORKSPACE_ID: 'w1', HERDR_TAB_ID: 'w1:t1', HOME: '/h' })
  // The queue of the batch names its tickets; a stale file of an earlier workspace names others.
  let queue = '# auto 3 @ ⌘ Batch\n0|ABC-2|Fix the page\n0|ABC-3|Add the API\n0|ABC-4|Drop the flag\n1|ABC-5|Next'
  on('fs.read', async (_, e) => {
    if (e.path === '/h/.local/state/kanban-batch/w1.txt' && queue) return { value: queue } as never
    throw new Error('missing')
  })
  const submitted: string[] = []
  let failures = 0
  on('command.run', async (_, e) => {
    submitted.push(`/${e.command} ${e.args}`)
    if (failures > 0) throw new Error(`failed ${failures--}`)
    return {} as never
  })
  let tabs = [
    { tab_id: 'w1:t1', workspace_id: 'w1', label: '⌘ Batch' },
    { tab_id: 'w1:t2', workspace_id: 'w1', label: 'ABC-2: Fix the page' },
    { tab_id: 'w1:t3', workspace_id: 'w1', label: 'ABC-3: Add the API' },
    { tab_id: 'w1:t4', workspace_id: 'w1', label: 'ABC-4: Drop the flag' },
  ]
  let agents = [
    { tab_id: 'w1:t2', pane_id: 'w1:p2', name: 'abc-2', agent_status: 'working' },
    { tab_id: 'w1:t3', pane_id: 'w1:p3', name: 'abc-3', agent_status: 'working' },
    { tab_id: 'w1:t4', pane_id: 'w1:p4', name: 'abc-4', agent_status: 'working' },
  ]
  on('process.run', async (_, e) => {
    const [, noun, verb] = [...e.argv]
    const result = verb !== 'list' ? {} : noun === 'tab' ? { tabs } : noun === 'agent' ? { agents } : { panes: [] }
    return { value: { exitCode: 0, stdout: JSON.stringify({ result }), stderr: '' } } as never
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)

  // A new session goes on with the batch of its queue file, one time.
  await clock.advance(14_000)
  expect(submitted).toEqual(['/kanban:batch-tickets next'])
  await clock.advance(60_000)
  expect(submitted).toHaveLength(1)
  // Two tabs that close and an agent that stops, close together, make one step.
  tabs = tabs.filter(t => t.tab_id !== 'w1:t2' && t.tab_id !== 'w1:t3')
  await clock.advance(2000)
  agents = agents.map(a => (a.pane_id === 'w1:p4' ? { ...a, agent_status: 'idle' } : a))
  await clock.advance(4000)
  expect(submitted).toHaveLength(1)
  await clock.advance(10_000)
  expect(submitted).toHaveLength(2)
  // An agent that stays stopped makes no other step; after 30 minutes, a step comes anyway.
  await clock.advance(20 * 60_000)
  expect(submitted).toHaveLength(2)
  await clock.advance(11 * 60_000)
  expect(submitted).toHaveLength(3)
  // A step that fails comes again a minute later.
  failures = 1
  tabs = tabs.filter(t => t.tab_id !== 'w1:t4')
  await clock.advance(14_000)
  expect(submitted).toHaveLength(4)
  await clock.advance(60_000)
  expect(submitted).toHaveLength(5)
  // The queue file of an earlier workspace with the same id names a different tab: it starts nothing.
  tabs = [...tabs, { tab_id: 'w1:t9', workspace_id: 'w1', label: 'ABC-9: Other work' }]
  queue = '# auto 3 @ ⌘ Old batch\n1|ABC-9|Other work'
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  await clock.advance(31 * 60_000)
  expect(submitted).toHaveLength(5)
  // A batch that starts in this session writes its file after the first read: no step of its own.
  queue = ''
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  await clock.advance(4000)
  queue = '# auto 3 @ ⌘ Batch\n0|ABC-9|Other work'
  await clock.advance(60_000)
  expect(submitted).toHaveLength(5)
  // A new session goes on with its queue also when no ticket of it has a tab.
  tabs = tabs.filter(t => t.tab_id === 'w1:t1')
  queue = '# auto 3 @ ⌘ Batch\n1|ABC-5|Next'
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  await clock.advance(14_000)
  expect(submitted).toHaveLength(6)
})

test('a commander tab is the only tab of its workspace that shows the ticket tabs', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  on('command.register', async () => ({ value: { command: 'kanban' } }) as never)
  on('ui.open', async () => ({ value: { isPlaced: true } }) as never)
  on('session.start', async (_, e) => ({ cwd: e.cwd }) as never)
  on('tool.register', async () => ({ value: undefined }) as never)
  on('session.id', async () => ({ value: 's-1' }))
  const toasts: string[] = []
  on('ui.toast', async (_, e) => (toasts.push(e.text), { value: undefined }) as never)
  on('ui.notify', async () => ({ value: { isSent: true, channel: 'terminal' } }) as never)
  mock.env(on, { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', HERDR_WORKSPACE_ID: 'w1', HERDR_TAB_ID: 'w1:t1', HOME: '/h' })
  on('session.cwd', async () => ({ value: '/repo' }) as never)
  on('fs.read', async () => {
    throw new Error('missing')
  })
  let tabs = [
    { tab_id: 'w1:t1', workspace_id: 'w1', label: 'One-off' },
    { tab_id: 'w1:t2', workspace_id: 'w1', label: 'main' },
    { tab_id: 'w1:t3', workspace_id: 'w1', label: 'ABC-3: Add the API' },
    { tab_id: 'w2:t4', workspace_id: 'w2', label: '⌘ Other repo' },
  ]
  // ABC-3 waits for the person.
  const agents = [{ tab_id: 'w1:t3', pane_id: 'w1:p3', name: 'abc-3', agent_status: 'blocked' }]
  const ran: string[][] = []
  on('process.run', async (_, e) => {
    const [, noun, verb, id, label] = [...e.argv]
    if (verb === 'rename') (ran.push([...e.argv]), Object.assign(tabs.find(t => t.tab_id === id) ?? {}, { label }))
    const result = verb !== 'list' ? {} : noun === 'tab' ? { tabs } : noun === 'agent' ? { agents } : { panes: [] }
    return { value: { exitCode: 0, stdout: JSON.stringify({ result }), stderr: '' } } as never
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  const shows = async () => {
    await clock.advance(5000)
    const ui = await $.ui.mount(pane('terminal', 160))
    const isShown = (await ui.findAll({ type: 'Text' })).some(t => (t.text ?? '').includes('ABC-3'))
    await ui.unmount()
    return isShown
  }
  const command = async (args: string) => String((await $.command.run({ command: 'kanban', args: `commander${args}` } as never)).text)

  // With no commander in the workspace, each tab that is not a ticket shows the tickets; a commander of another workspace does not count.
  expect(await shows()).toBe(true)
  // A commander in the workspace takes the tickets from the other tabs, also one typed with no space.
  tabs[1]!.label = '⌘main'
  expect(await shows()).toBe(false)
  // When the rows come back, a ticket that waited already raises no second alert.
  tabs[1]!.label = 'main'
  expect(await shows()).toBe(true)
  expect(toasts).toEqual([])
  // This tab becomes a commander, under its own label or a name; both commanders show the tickets.
  expect(await command(' off')).toBe('This tab is not a commander.')
  tabs[1]!.label = '⌘ main'
  expect(await command('')).toBe('This tab (⌘ One-off) is the commander: only it shows the ticket tabs of this workspace.')
  expect(ran.at(-1)).toEqual(['herdr', 'tab', 'rename', 'w1:t1', '⌘ One-off'])
  expect(await shows()).toBe(true)
  await command(' ⌘ First app')
  expect(ran.at(-1)).toEqual(['herdr', 'tab', 'rename', 'w1:t1', '⌘ First app'])
  // A closed ticket's row also leaves a tab that the commander hides.
  tabs = tabs.filter(t => t.tab_id !== 'w1:t3')
  expect(await shows()).toBe(true)
  expect(await command(' off')).toBe('This tab (First app) is no longer a commander.')
  expect(await shows()).toBe(false)
  // A ticket's own tab cannot be the commander.
  tabs[0]!.label = 'ABC-1: Own ticket'
  ran.length = 0
  expect(await command('')).toBe('This tab belongs to a ticket. Make the tab that launches tickets the commander.')
  expect(ran).toEqual([])
})

test('/kanban operation opens a workspace with its own commander', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  mock.env(on, { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', HERDR_WORKSPACE_ID: 'w1', HERDR_TAB_ID: 'w1:t1', HOME: '/h', CLAUDE_CONFIG_DIR: '/h/.claude-work' })
  on('session.cwd', async () => ({ value: '/repo' }) as never)
  on('fs.read', async () => {
    throw new Error('missing')
  })
  let rename: object = { result: {} }
  let started: object = { result: {} }
  let tabs = [{ tab_id: 'w1:t1', workspace_id: 'w1', label: 'main' }]
  const ran: string[][] = []
  on('process.run', async (_, e) => {
    const argv = [...e.argv]
    ran.push(argv)
    const [, noun, verb] = argv
    const out =
      noun === 'tab' && verb === 'list' ? { result: { tabs } }
      : noun === 'agent' && verb === 'start' ? started
      : noun === 'workspace' && verb === 'create' ? { result: { workspace: { workspace_id: 'w5' }, tab: { tab_id: 'w5:t1' }, root_pane: { pane_id: 'w5:p1' } } }
      : noun === 'tab' && verb === 'rename' ? rename
      : { result: {} }
    return { value: { exitCode: 'error' in out ? 1 : 0, stdout: JSON.stringify(out), stderr: '' } } as never
  })
  const operation = async (args: string) => (ran.length = 0, String((await $.command.run({ command: 'kanban', args: `operation${args}` } as never)).text))

  expect(await operation(' IBC  batch 12-04 -- /ship-ready-tickets')).toBe('Opened the operation IBC batch 12-04 in workspace w5, with: /ship-ready-tickets')
  expect(ran.slice(1)).toEqual([
    ['herdr', 'workspace', 'create', '--cwd', '/repo', '--label', 'IBC batch 12-04', '--no-focus', '--env', 'CLAUDE_CONFIG_DIR=/h/.claude-work'],
    ['herdr', 'tab', 'rename', 'w5:t1', '⌘ IBC batch 12-04'],
    ['herdr', 'agent', 'start', 'op-w5-ibc-batch-12-04', '--kind', 'claude', '--pane', 'w5:p1', '--timeout', '60000', '--', '--name', 'IBC batch 12-04'],
    ['herdr', 'agent', 'prompt', 'w5:p1', '/ship-ready-tickets'],
    ['herdr', 'workspace', 'focus', 'w5'],
  ])
  // With no prompt, Claude waits for the person. The agent's name is one that herdr takes: a
  // letter first, at most 32 characters, and unique by its workspace. A typed ⌘ goes.
  expect(await operation(' ⌘ 12-04 A long name for the batch of tickets')).toBe('Opened the operation 12-04 A long name for the batch of tickets in workspace w5.')
  expect(ran.find(a => a[2] === 'rename')?.[4]).toBe('⌘ 12-04 A long name for the batch of tickets')
  expect(ran.find(a => a[2] === 'start')?.[3]).toBe('op-w5-12-04-a-long-name-for-the')
  expect(ran.some(a => a[2] === 'prompt')).toBe(false)
  // A Claude that waits for the person keeps the workspace; one that cannot start closes it.
  started = { error: { code: 'agent_not_ready', message: 'blocked during startup' } }
  expect(await operation(' Trust -- go')).toBe('Opened the operation Trust in workspace w5, but Claude waits for you there (for example, to trust the folder). Send it this prompt yourself: go')
  started = { error: { code: 'agent_name_taken', message: 'name taken' } }
  expect(await operation(' Twice')).toBe('Herdr refused: Claude did not start: name taken')
  expect(ran.at(-1)).toEqual(['herdr', 'workspace', 'close', 'w5'])
  started = { result: {} }
  // A failure before Claude starts closes the workspace; no name opens nothing.
  rename = { error: { code: 'tab_not_found', message: 'no such tab' } }
  expect(await operation(' Broken')).toBe('Herdr refused: no such tab')
  expect(ran.at(-1)).toEqual(['herdr', 'workspace', 'close', 'w5'])
  expect(await operation(' -- go')).toMatch(/^Usage: \/kanban operation/)
  expect(ran).toEqual([])
  // The agent opens an operation through its open_operation tool, the same way.
  ran.length = 0
  rename = { result: {} }
  const viaTool = await $.tool.call({ tool: 'mcp__kanban__open_operation', name: ' First  batch ', prompt: '/ship-ready-tickets --batch 2' } as never)
  expect(String(viaTool.result)).toBe('Opened the operation First batch in workspace w5, with: /ship-ready-tickets --batch 2')
  expect(String((await $.tool.call({ tool: 'mcp__kanban__open_operation', name: ' ', prompt: 'x' } as never)).result)).toMatch(/^Usage/)
  // A ticket's own session opens no operation.
  tabs = [{ tab_id: 'w1:t1', workspace_id: 'w1', label: 'ABC-1: Own ticket' }]
  expect(await operation(' Nested')).toBe('This tab belongs to a ticket. Open operations from a session that is not a ticket.')
  expect(ran.some(a => a[2] === 'create')).toBe(false)
})

test('/kanban with a word it does not know shows the usage', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  mock.env(on, { HOME: '/h' })
  on('ui.close', async () => ({ value: undefined }) as never)
  on('session.cwd', async () => ({ value: '/repo' }) as never)
  on('fs.read', async () => {
    throw new Error('missing')
  })
  on('ui.open', async () => ({ value: { isPlaced: true } }) as never)
  expect(String((await $.command.run({ command: 'kanban', args: 'opration X' } as never)).text)).toMatch(/^Usage: \/kanban \[band\|pane\]/)
  expect(String((await $.command.run({ command: 'kanban', args: '' } as never)).text)).toBe('Kanban board above the prompt.')
})
