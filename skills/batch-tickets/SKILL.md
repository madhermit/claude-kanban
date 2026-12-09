---
name: batch-tickets
description: >
  Run a list of tickets as a batch in a Herdr workspace of its own. A commander
  tab "⌘ Name" opens one tab per ticket, a few tickets at a time, and opens the
  next tickets when the tabs before them are finished. Use when the person asks
  to batch tickets or to do several tickets at once ("batch these up", "fix all
  these tickets", "run these in parallel", "do all the tickets of project X"),
  or when a skill gives it a list of tickets. Do NOT use for one ticket (use the
  open_ticket tool, or the ticket skill of the project).
argument-hint: "ABC-1 ABC-2 [/ ABC-3 ...] [--size N] [--plan-gate] [--wait ABC-8,ABC-9] [--name Name] | next"
---

# Batch tickets

Each ticket gets a tab in the workspace of the batch. The `open_ticket` tool starts a Claude agent in the tab, with the prompt of the project for the mode. The project sets the prompts in `.claude/kanban.json`: `autoLaunchPrompt` for the mode `auto`, and `launchPrompt` for the mode `plan-gate`. With no prompt, the agent gets a plain prompt to do the ticket in a git worktree of its own.

The arguments:

- The ticket IDs, in their order. A `/` starts the next batch. With no `/`, each batch has `--size` tickets (default 3).
- `--plan-gate`: each agent writes a plan and waits for the approval of the person. Without it, the mode is `auto`: the agents do not wait for approval.
- `--wait ABC-8,ABC-9`: the first batch waits until these tickets are finished or closed. A skill gives the tickets that already run, so that not too many agents run at the same time.
- `--name Name`: the name of the workspace. The default is `<repo> batch <MM-DD HH:MM>` (the local time). `<repo>` is `basename -s .git "$(git remote get-url origin)"`, or the name of the folder when there is no remote.
- `next`: the ticker. Go to section 4.

When the person names the tickets in words, for example "all the tickets of project X", find them with the tools of the issue tracker. Show the list, and ask one time. Then use these IDs.

Run each `herdr` command and the status script with `dangerouslyDisableSandbox: true` when the sandbox blocks the Herdr socket or the network.

## 1. Open the workspace

1. Load `mcp__kanban__open_ticket` and `mcp__kanban__open_operation` with `ToolSearch`. If they do not exist, tell the person that a batch needs the kanban plugin and a session in Herdr, and stop.
2. Read the label of this tab: `herdr tab get "$HERDR_TAB_ID" | jq -r .result.tab.label`. When the read fails or gives no label, tell the person and stop. Each new commander would fail the same way and open one more workspace.
3. When the label starts with `⌘`, this session is the commander. Go to section 2.
4. When the label starts with a ticket ID (`ABC-123:`), stop. Tell the person to run the batch from a different tab: the tab of a ticket opens no tabs.
5. Call `open_operation` with the name and the prompt `/kanban:batch-tickets <the arguments>`. Put the ticket IDs in the prompt, also when the person named the tickets in words.
6. Give the person the result, and stop. The commander in the new workspace does the rest.

## 2. Start

1. Get the title of each ticket with the tools of the issue tracker. When no tool gives a title, use the ID as the title. Load `CronCreate`, `CronList`, and `CronDelete` with `ToolSearch`.
2. Write the queue file `~/.local/state/kanban-batch/$HERDR_WORKSPACE_ID.txt` (make the folder). When the file exists, a batch can still run in this workspace:
   - When `CronList` shows the job `/kanban:batch-tickets next`, add the new tickets after the last batch of the file, and keep its first line. When the mode of the new tickets is not the mode of that line, tell the person that they run in the mode of the file.
   - Otherwise, show the person the tickets of the file, and ask one time: add the new tickets after them, or replace the file. A file with no ticker can also be from an earlier workspace with the same ID.

   A new file has these lines:
   - The first line is `# auto` or `# plan-gate`.
   - Then one line for each ticket: `<batch>|ABC-123|<title>`. The batches start at 1.
   - Add the line `0|ABC-8|-` for each ticket of `--wait`. Batch 0 always holds the tickets that have a tab.
3. When there is no batch 0 line, launch batch 1 as section 5 says.
4. If `CronList` shows no job with the prompt `/kanban:batch-tickets next`, run `CronCreate` with `cron: "7,27,47 * * * *"`, `recurring: true`, and that prompt.
5. Report as section 6 says.

## 3. The state of a ticket

The project can give a status script: `jq -r '.batchStatus // empty' .claude/kanban.json` in the folder of this session. Its path is relative to that folder. When there is none, use `status.sh` in the base directory of this skill. Run the script with the IDs. It prints one line for each ticket: `ABC-123 <state> ...`. Use the first two fields.

- `finished`: the ticket is done. A script of the project knows it, for example from a pushed branch. For an `idle` ticket, the issue tracker can also tell it (section 4).
- `closed`: the ticket has no tab.
- `working`: the agent works.
- `waiting`: the agent waits for the person.
- `idle`: the agent stopped. It is done, or it needs the person.
- `unknown`: Herdr did not answer. Do not act on the ticket.

## 4. Next

1. Read the queue file. If it does not exist, delete the ticker with `CronDelete`, tell the person, and stop.
2. For each `retry` line, launch the ticket again as step 3 of section 5 says. When it starts, remove `|retry` from its line.
3. Get the state of each ticket of batch 0. For each `idle` ticket, get its state from the issue tracker: when the ticket is done, it is `finished`. A `closed` ticket that has a line with a batch number above 0 in a different queue file of `~/.local/state/kanban-batch/` waits for its start there: it is not finished. When a ticket is not `finished` and not `closed`, or its line still ends in `|retry`, the batch is not finished. Give one line for each ticket that is `waiting` or `idle`: it waits for the person. If there is no such ticket, give one line for the batch. Then go to step 6.
4. Remove the batch 0 lines. When lines are left, launch the batch with the lowest number as section 5 says, report it, and go to step 6.
5. When no line is left, delete the ticker with `CronDelete`, and delete the queue file. Tell the person that all the batches are finished. Stop.
6. If this session has no ticker, for example because the session is new, start it as step 4 of section 2 says.

Do not answer the question of an agent. Do not close or restart an agent. The person decides.

## 5. Launch a batch

1. Get the state of each ticket of the batch (section 3). Change the batch number of a ticket that is not `closed` to 0: it has a tab. Leave an `unknown` ticket as it is.
2. For each `closed` ticket, get its state from the issue tracker. The queue can be days old. When the ticket is done or canceled, remove its line, and tell the person.
3. For each `closed` ticket that is left, call `open_ticket` with the `id`, the `title`, and the `mode` of the first line of the queue file (`auto` or `plan-gate`). Do not give a `prompt`. Make one call at a time, and read each result before the next call:
   - `Opened … with: …`: the agent started. Change the batch number of its line to 0.
   - `Opened …, but …`: the tab exists, but the agent has no prompt. Change the batch number to 0. Give the person the reason and the prompt to type.
   - `… has a tab already …`: the ticket runs. Change the batch number to 0.
   - A different result, for example `Herdr refused: …`: the ticket did not start. Change its line to `0|ABC-123|<title>|retry`. Tell the person the reason. The next tick tries it again.

## 6. Report

Give a table: the batch, the ticket, the tab, and the state. Then tell the person:

- The ticker examines the batch every 20 minutes. The next batch starts when each ticket of the batch is `finished` or `closed`.
- A `waiting` or `idle` ticket blocks the next batch. Answer it in its tab, or close its tab when the ticket is done. When the project has no status script, a closed tab is the only sign that a ticket is done.
- The ticker lives only in this session. In a new session in this `⌘` tab, `/kanban:batch-tickets next` continues from the queue file. Run it only there: `open_ticket` opens each tab in the workspace of the session that calls it.
