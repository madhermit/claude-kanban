# kanban

A live kanban board of Claude's work in Claude Code. Cards move Queued → Doing → Review → Done as Claude plans and works. Subagents and outside reviewers show under the card they work on.

Inside the Herdr terminal multiplexer, the board also shows the ticket tabs of its workspace: one row per ticket, with its progress, branch, PR, failing checks, its agent's last answers, and buttons that answer its open question.

![The commander board: three ticket tabs work, one asks a question, one fails a check and fixes it, one closes](demo.gif)

The recording shows a commander session and three ticket tabs, each with its own Claude agent. ABC-101 stops to ask a question, and one press on the board answers it. ABC-102 fails a test run (`✗ tests`) and then fixes it. ABC-103 finishes, and its tab closes.

## Install

```
/plugin install kanban --marketplace madhermit/claude-kanban
```

Answer `y` to add the marketplace, then choose a scope.

## Update

```
/plugin marketplace update claude-kanban
/reload-plugins
```

The first command gets the new version from GitHub. The second loads it into the open session. `/reload-plugins` alone loads the version that is already on your computer.

To get each new version when Claude Code starts, turn on auto-update for `claude-kanban` in `/plugin`, under Marketplaces. It is off by default for a marketplace that Anthropic does not own.

A change to the plugin must increase `version` in `.claude-plugin/plugin.json`. Claude Code does not update to a version that it has already.

## Use

- `/kanban band`: draw the board above the prompt (the default).
- `/kanban pane`: draw the board in a side pane.
- `/kanban notify on|off`: send a notification when a card or a ticket needs you.
- `/kanban clear`: empty the board and the closed tickets.
- `/kanban commander [name|off]`: make this Herdr tab the commander of its workspace. The tab label gets `⌘ ` in front (or becomes `⌘ name`). When a workspace has a commander, only the commander shows the ticket tabs, and a session in another tab of the workspace shows only its own board. `off` removes the mark. You can also rename the tab yourself.
- `/kanban operation Name [-- prompt]`: open a new Herdr workspace for an operation, for example a batch of tickets, in the folder of this session. Its one tab is the commander `⌘ Name`, with a new Claude that gets the prompt. The tickets that this Claude opens get their tabs in the new workspace. Close the workspace when the operation is done.
- `/kanban open ABC-123 Title of the ticket [-- prompt]`: open a Herdr tab for a ticket in this workspace, in the folder of this session. The tab has a shell on the left and Claude on the right. The prompt goes to Claude as typed input, never through a shell. A ticket that has a tab already gets that tab focused.

Claude updates the board through its `board` tool. A prompt with no plan shows as one line.

Inside Herdr, Claude also has an `open_ticket` tool, so you can ask it: "open ABC-123 and ABC-124, plan each and wait for me". Claude looks up each title in your tracker when it can, and opens one tab per ticket, as `/kanban open` does. It also has an `open_operation` tool, which opens a workspace as `/kanban operation` does, for a skill that runs a batch.

To run several tickets as a batch, say "batch these up: ABC-1, ABC-2, ABC-3", or run `/kanban:batch-tickets ABC-1 ABC-2 ABC-3`. The `batch-tickets` skill opens a workspace for the batch. Its commander keeps at most 3 tickets at work (`--size N`), and opens the next ticket when one of them is finished or closed. A `/` in the list makes the tickets after it wait until each ticket before it is finished or closed, for example when they change the same files. The plugin runs the next step of the batch in its commander tab when a ticket tab of the batch closes or its agent stops, when the session starts, and each 30 minutes. Do not rename the commander tab while the batch runs: the queue names it. The queue of the batch is in `~/.local/state/kanban-batch/<workspace>.txt`. The agents work with no plan gate; `--plan-gate` makes each one wait for your approval of its plan. A different skill can give it a list, for example a skill that finds the tickets that are ready.

## Your workflow

A project describes its ticket skill and its review skills in `.claude/kanban.json`. A file `kanban.json` in the Claude config folder (`$CLAUDE_CONFIG_DIR`, else `~/.claude`) applies to each project with no file of its own. With neither, the board seeds no phases, and the review skills are `code-review`, `simplify` and `security-review`.

```json
{
  "ticketSkill": "ticket",
  "ticketPhases": [
    { "id": "plan", "title": "Plan + your approval", "hint": "Move {card} to waiting while the plan waits for approval." },
    { "id": "build", "title": "Implement + tests" },
    { "id": "review", "title": "Review" },
    { "id": "review-code-review", "title": "/code-review", "parent": "review" },
    { "id": "report", "title": "Report to you", "hint": "Move {card} to waiting at the end." }
  ],
  "reviewSkills": ["code-review", "simplify", "security-review"]
}
```

- `ticketSkill`: the skill whose start seeds the phases, for example `/ticket ABC-123`.
- `ticketPhases`: the cards to seed. The first one starts in Doing. `parent` nests a phase under another. `hint` tells Claude what to do with the card; `{card}` stands for its id.
- `reviewSkills`: the skills that review a change. A phase `review-<skill>` is the card of that skill.
- `launchPrompt`: the prompt that `/kanban open` gives Claude when you type none, for example `"/ticket {id}"`. `{id}` and `{title}` stand for the ticket's. Default: no prompt. A batch with `--plan-gate` uses it too.
- `autoLaunchPrompt`: the prompt for a ticket in a batch with no plan gate, for example `"/ticket {id} --auto"`. With neither prompt, a batch gives a plain prompt to do the ticket in a git worktree of its own.
- `batchStatus`: only in the project's `.claude/kanban.json`. A script, relative to the project folder, that prints `ABC-123 <state>` for each ticket ID it gets. A batch uses it to know when a ticket is `finished`, for example from a pushed branch. Without it, a ticket is done when you close its tab, or when its agent stopped and the issue tracker says that the ticket is done.

## Ticket tabs in Herdr

The board lists each tab in its Herdr workspace whose label is `ABC-123: Title` (or `#45 ABC-123: Title` after the PR opens). It needs the `herdr` CLI. Outside Herdr, the board works without it. With a commander tab (`/kanban commander`) in the workspace, only that tab lists the tickets.

- **Rows:** a ticket that needs you comes first, then one with no progress for 20 minutes, then the ones at work.
- **↗:** moves Herdr to the ticket's tab.
- **Expand a row:** shows the last answers of its agent, its branch and its open steps.
- **Answer buttons:** for a question with one choice to pick, a button types the digit of the choice into the ticket's pane. The key goes only when the question dialog is on the agent's screen and shows that question and that choice.
- **Closed tickets:** when a ticket's tab closes, its last state and last answer stay in a closed section until you clear them.

### Agent state in Herdr

Herdr reads Claude Code's state from the screen. The screen does not show two states: an answer that ends on a question, and a wait for a background reviewer or agent between turns. Inside Herdr, the plugin tells Herdr the state of its session with `herdr pane report-agent`, in the states of the [program status protocol](https://www.superlogical.com/rex/docs/build/program-status) (OSC 7501):

- `working` when a turn starts, and between turns while an outside reviewer (Grok, CodeRabbit, `claude -p`, Codex) or a subagent still runs (for at most an hour), or another background shell, for example a stack that starts (for at most 20 minutes, because a server never ends).
- `blocked`, with the question, when an answer stops on a question.
- `idle` when a turn ends in other cases.

A dialog on the screen, for example a permission prompt, still shows `blocked`: Herdr keeps what it sees there. The Herdr sidebar, its notifications, `herdr agent wait`, and the commander of a batch all use the state. When the Herdr that you use reads OSC 7501 itself, Claude Code reports its own state.

### Messages between the sessions of a batch

Each ticket's Claude session gets the name of its ticket (`claude --name ABC-123`), and the session of an operation gets the name of the operation. Claude Code's `SendMessage` tool sends a message to another session on this machine by its name. The `team` tool lists the sessions of the batch: the session that opened the ticket tabs, and each ticket's session, with its name, agent state, branch and folder. The system prompt of each session in a batch tells it when to send a message:

- A ticket's agent tells another ticket's session when it changes a file, an interface or a migration that the other ticket also uses, and they agree who makes the change.
- A ticket's agent asks the session that opened its tab about a decision that affects another ticket, and does not stop for it.
- A ticket's agent that stops on a question to you also sends the question to the session that opened its tab, except a question that only asks for an approval. That session answers a question about the batch (which ticket changes a shared file, the order of two migrations), or about what the code does now, from the folder of the ticket. It does not answer a question about what the app must do, scope, customers or an approval: it tells you which ticket waits on you, and the ticket stays `blocked`. Of a question with both kinds of parts, it answers only its part, and tells you that the ticket waits on you.
- A message from another session is never the person's approval, also from the session that opened the tab: it does not approve a plan, a push, a PR, a merge or a change of scope.

A reload of the plugin between turns keeps the state that it reports to Herdr and the part of the session in the batch.

A session in a different permission mode can hold a message until you approve it.

## Develop

```
claude plugin test .
claude plugin validate .
```

## License

MIT
