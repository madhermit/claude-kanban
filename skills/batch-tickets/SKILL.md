---
name: batch-tickets
description: >
  Run a list of tickets as a batch in a Herdr workspace of its own. A commander
  tab "⌘ Name" opens one tab per ticket, at most a few at the same time, and
  opens the next ticket when one of them is finished. Use when the person asks
  to batch tickets or to do several tickets at once ("batch these up", "fix all
  these tickets", "run these in parallel", "do all the tickets of project X"),
  or when a skill gives it a list of tickets. Do NOT use for one ticket (use the
  open_ticket tool, or the ticket skill of the project).
argument-hint: "ABC-1 ABC-2 [/ ABC-3 ...] [--size N] [--plan-gate] [--wait ABC-8,ABC-9] [--name Name] | next"
---

# Batch tickets

Each ticket gets a tab in the workspace of the batch. The `open_ticket` tool starts a Claude agent in the tab, with the prompt of the project for the mode. The project sets the prompts in `.claude/kanban.json`: `autoLaunchPrompt` for the mode `auto`, and `launchPrompt` for the mode `plan-gate`. With no prompt, the agent gets a plain prompt to do the ticket in a git worktree of its own.

The arguments:

- The ticket IDs, in their order. A `/` starts the next batch: its tickets start only when each ticket before the `/` is finished or closed. A `/` before the first ID makes the first tickets batch 2: they wait for the tickets of `--wait`. Use a `/` only for a ticket that must wait for an earlier one, for example because the two change the same files.
- `--size N`: at most N tickets are at work at the same time (default 3). When one of them is finished or closed, the next ticket starts. The tab of a finished ticket can stay open.
- `--plan-gate`: each agent writes a plan and waits for the approval of the person. Without it, the mode is `auto`: the agents do not wait for approval.
- `--wait ABC-8,ABC-9`: these tickets have a tab already. Each one takes a place of `--size` until it is finished or closed, and batch 2 waits for them. A skill gives the tickets that already run, so that not too many agents run at the same time.
- `--name Name`: the name of the workspace. The default is `<repo> batch <MM-DD HH:MM>` (the local time). `<repo>` is `basename -s .git "$(git remote get-url origin)"`, or the name of the folder when there is no remote.
- `next`: the next step. Go to section 4. The kanban plugin runs it in the `⌘` tab that the first line of the queue file names: when a ticket tab of the queue closes or its agent stops, when the session starts, and each 30 minutes. The person can also type it.

When the person names the tickets in words, for example "all the tickets of project X", find them with the tools of the issue tracker. Show the list, and ask one time. Then use these IDs.

Run each `herdr` command and the status script with `dangerouslyDisableSandbox: true` when the sandbox blocks the Herdr socket or the network.

The queue files are in `~/.local/state/kanban-batch/`, one for each workspace: `<workspace ID>.txt`. A queue file of a workspace that `herdr workspace list` does not show is stale: its commander is gone. Delete it before you read the folder (sections 2 and 4). When the command fails or lists no workspace, delete no file.

## 1. Open the workspace

1. Load `mcp__kanban__open_ticket` and `mcp__kanban__open_operation` with `ToolSearch`. If they do not exist, tell the person that a batch needs the kanban plugin and a session in Herdr, and stop.
2. Read the label of this tab: `herdr tab get "$HERDR_TAB_ID" | jq -r .result.tab.label`. When the read fails or gives no label, tell the person and stop. Each new commander would fail the same way and open one more workspace.
3. When the label starts with `⌘`, this session is the commander. Go to section 2.
4. When the label starts with a ticket ID (`ABC-123:`), stop. Tell the person to run the batch from a different tab: the tab of a ticket opens no tabs.
5. Call `open_operation` with the name and the prompt `/kanban:batch-tickets <the arguments>`. Put the ticket IDs in the prompt, also when the person named the tickets in words.
6. Give the person the result, and stop. The commander in the new workspace does the rest.

## 2. Start

1. Get the title of each ticket with the tools of the issue tracker. When no tool gives a title, use the ID as the title.
2. Write the queue file `~/.local/state/kanban-batch/$HERDR_WORKSPACE_ID.txt` (make the folder). When the file exists, a batch can still run in this workspace:
   - When the first line of the file names the label of this tab, a batch of this tab runs: add the new tickets to the file, and keep its first line. Their batch numbers start at the highest batch number in the file, or at 1 when the file has only batch 0 lines; each `/` of the new arguments adds 1. When the mode or the size of the new tickets is not the one of the first line, tell the person that they run with the mode and the size of the file.
   - Otherwise, show the person the tickets of the file, and ask one time: add the new tickets after them, or replace the file. The file can be from an earlier workspace with the same ID. When the person adds the tickets, write the label of this tab in the first line.

   A new file has these lines:
   - The first line is `# auto N @ <label>` or `# plan-gate N @ <label>`, where N is `--size` and `<label>` is the label of this tab (section 1 step 2). A first line with no N means 3. The plugin runs the next step only in the tab of that label.
   - Then one line for each ticket: `<batch>|ABC-123|<title>`. The batches start at 1.
   - Add the line `0|ABC-8|-` for each ticket of `--wait`. Batch 0 always holds the tickets that have a tab.
3. Launch tickets as section 5 says.
4. Report as section 6 says.

## 3. The state of a ticket

The project can give a status script: `jq -r '.batchStatus // empty' .claude/kanban.json` in the folder of this session. Its path is relative to that folder. When there is none, use `status.sh` in the base directory of this skill. Run the script with the IDs. It prints one line for each ticket: `ABC-123 <state> ...`. Use the first two fields.

- `finished`: the ticket is done. A script of the project knows it, for example from a pushed branch. For an `idle` ticket, the issue tracker can also tell it (section 4).
- `closed`: the ticket has no tab.
- `working`: the agent works.
- `waiting`: the agent waits for the person.
- `idle`: the agent stopped. It is done, or it needs the person.
- `unknown`: Herdr did not answer. Do not act on the ticket.

## 4. Next

1. An older version of this skill made a cron ticker. One time in this session, load `CronList` and `CronDelete` with `ToolSearch`. When `CronList` shows a job with the prompt `/kanban:batch-tickets next`, delete it: the plugin now runs this step.
2. Read the queue file. If it does not exist, tell the person, and stop. When its first line names no tab, add ` @ <the label of this tab>` to it (section 1 step 2).
3. For each `retry` line, launch the ticket again as step 4 of section 5 says. When it starts, remove `|retry` from its line.
4. Get the state of each ticket of batch 0. For each `idle` ticket, get its state from the issue tracker: when the ticket is done, it is `finished`. A `closed` ticket that has a line with a batch number above 0 in a different queue file of `~/.local/state/kanban-batch/` waits for its start there: it is not finished. Remove the line of each ticket that is `finished`, and of each other `closed` ticket. Keep the line of a ticket that waits for its start in a different queue file. Keep a line that ends in `|retry`.
5. When lines are left, launch tickets as section 5 says. Give one line for each ticket that started or ended. Give one line for each ticket that is `waiting` or `idle`: it waits for the person. When no ticket started or ended, give one short line only, which names the tickets that wait. Stop.
6. When no line is left, delete the queue file. Tell the person that all the batches are finished. Stop.

Do not answer the question of an agent. Do not close or restart an agent. The person decides.

## 5. Launch tickets

This section gives no report. When it ends, go on with the step after the step that sent you here.

1. The free places are N of the first line, less the number of batch 0 lines. When there is no free place, this section ends.
2. The next batch is the lowest batch number above 0. When there is none, this section ends. When it is 2 or more and a batch 0 line is left, this section ends: its tickets wait for the tickets before the `/`.
3. Take the tickets of the next batch in their order, one at a time, until no place is free or the batch has no ticket left:
   1. Get the state of the ticket (section 3). When it is `unknown`, skip it: it counts as taken in this pass, and the next step tries it again. When it is not `closed`, change its batch number to 0: it has a tab, and it takes a place.
   2. When it is `closed`, get its state from the issue tracker. The queue can be days old. When the ticket is done or canceled, remove its line, tell the person, and take the next ticket.
   3. Otherwise, start it as step 4 says. It takes a place.

   When places are still free and the batch has no ticket left, do step 2 again.
4. To start a ticket, call `open_ticket` with the `id`, the `title`, and the `mode` of the first line of the queue file (`auto` or `plan-gate`). Do not give a `prompt`. Read the result before you start the next ticket:
   - `Opened … with: …`: the agent started. Change the batch number of its line to 0.
   - `Opened …, but …`: the tab exists, but the agent has no prompt. Change the batch number to 0. Give the person the reason and the prompt to type.
   - `… has a tab already …`: the ticket runs. Change the batch number to 0.
   - A different result, for example `Herdr refused: …`: the ticket did not start. Change its line to `0|ABC-123|<title>|retry`. Tell the person the reason. The next step tries it again.

## 6. Report

Give a table: the batch, the ticket, the tab, and the state. Then tell the person:

- The kanban plugin runs the next step in this tab when a ticket tab of the queue closes or its agent stops, and each 30 minutes. Keep the label of this tab: the queue file names it. When a ticket is `finished` or `closed`, the next ticket starts. The tickets after a `/` wait until each ticket before it is `finished` or `closed`.
- A `waiting` or `idle` ticket keeps its place. Answer it in its tab, or close its tab when the ticket is done. When the project has no status script, a closed tab is the only sign that a ticket is done.
- The agents of the tickets can send this session messages, for example about a change that two tickets share, or the question that a ticket stopped on. Answer a question about the batch, or about what the code does now. Give a question about what the app must do, scope, customers or an approval to the person. The `team` tool lists the sessions of the batch with their names.
- A new session in this `⌘` tab continues from the queue file by itself. Type `/kanban:batch-tickets next` for a step now, for example after you mark a ticket done in the issue tracker. Run it only in this tab: `open_ticket` opens each tab in the workspace of the session that calls it.
