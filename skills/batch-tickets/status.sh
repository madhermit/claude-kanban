#!/usr/bin/env bash
# Print the state of each ticket: "ABC-123 <state> <tab id> <agent status>".
# Usage: status.sh ABC-123 [ABC-456 ...]
#
# The tab of a ticket is the tab of the agent abc-123 (open_ticket gives that name), else the tab
# with the label "ABC-123: ..." (also after "#<PR number> "). <agent status> is what herdr says
# (working, idle, done, blocked, unknown), or "none".
#
# States:
#   closed    The ticket has no tab.
#   working   The agent works, or it waits for a background shell or a background agent.
#   waiting   The agent is blocked on the person.
#   idle      The agent does not work. It is done, or it needs the person. Only the person or a
#             status script of the project knows which.
#   unknown   herdr did not answer. Do not act on the ticket.
set -uo pipefail

# herdr can say idle while Claude waits for background work. Only two lines of the screen tell it:
# the last status line ("✻ Waiting for 2 background agents to finish", "✻ ... · 1 shell still
# running") and the footer ("⏵⏵ auto mode on · 1 shell"). Other text can quote these words.
waits_for_background() { # pane -> 0 when the agent waits for a background shell or agent
  local screen
  screen=$(herdr agent read "$1" --source visible 2>/dev/null)
  grep -E '^ *✻ ' <<<"$screen" | tail -n 1 |
    grep -qE 'Waiting for [0-9]+ background|[0-9]+ shells? still running' ||
    grep -E '^ *(-- [A-Z]+ -- )?⏵⏵ ' <<<"$screen" | tail -n 1 | grep -qE '· [0-9]+ shells?\b'
}

if ! tabs=$(herdr tab list) || ! agents=$(herdr agent list); then
  for id in "$@"; do echo "$id unknown - none"; done
  exit 1
fi

for id in "$@"; do
  name=$(tr '[:upper:]' '[:lower:]' <<<"$id")
  found=$(jq -rn --argjson agents "$agents" --argjson tabs "$tabs" --arg name "$name" --arg label "^(#[0-9]+ )?$id:" '
    $agents.result.agents as $all
    | first(
        ($all[] | select(.name == $name)),
        ($tabs.result.tabs[] | select((.label // "") | test($label)) | .tab_id as $tab
          | (first($all[] | select(.tab_id == $tab)) // {tab_id: $tab})),
        {})
    | "\(.tab_id // "-") \(.agent_status // "none") \(.pane_id // "-")"') || found="? none -"
  read -r tab status pane <<<"$found"

  case "$tab/$status" in
    \?/*) state=unknown tab=- ;;
    -/*) state=closed ;;
    */working) state=working ;;
    */blocked) state=waiting ;;
    *)
      if [ "$pane" != - ] && waits_for_background "$pane"; then state=working
      else state=idle; fi
      ;;
  esac
  echo "$id $state $tab $status"
done
