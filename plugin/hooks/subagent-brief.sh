#!/bin/bash
# SubagentStart hook: a short brief for subagents.
#
# Subagents load CLAUDE.md and rules but not the main session's auto
# memory, and may not see its SessionStart context, so they start without
# what past sessions learned. This gives each one a compact brief (at most
# WATCHTOWER_SUBAGENT_MAX_CHARS, default 2500), gated per model like the
# main brief. Prints nothing when there is nothing relevant or the server
# does not answer quickly.

INPUT=$(cat)
command -v jq >/dev/null 2>&1 || exit 0
[ "${WATCHTOWER_RECALL:-1}" = "0" ] && exit 0

SESSION_ID=$(printf '%s' "$INPUT" | jq -r '.session_id // .sessionId // ""' 2>/dev/null)
DIRECTORY=$(printf '%s' "$INPUT" | jq -r '.cwd // ""' 2>/dev/null)
AGENT_TYPE=$(printf '%s' "$INPUT" | jq -r '.agent_type // .subagent_type // ""' 2>/dev/null)
[ -n "$DIRECTORY" ] || DIRECTORY=$(pwd)

HOOK_LIB="$(cd "$(dirname "$0")" && pwd)/lib"
[ -f "$HOOK_LIB/refuse-hosted.sh" ] || exit 0
# shellcheck source=lib/refuse-hosted.sh
. "$HOOK_LIB/refuse-hosted.sh"
# shellcheck source=lib/http.sh
. "$HOOK_LIB/http.sh"
# shellcheck source=lib/session-key.sh
[ -n "$SESSION_ID" ] && [ -f "$HOOK_LIB/session-key.sh" ] && . "$HOOK_LIB/session-key.sh" && watchtower_resolve_session_key || true
BASE=$(watchtower_base_url)
watchtower_is_braintied_production "$BASE" && exit 0

PROJECT_SLUG=$(basename "$DIRECTORY")
if [ -x "$HOOK_LIB/project-slug.sh" ]; then
  RESOLVED=$("$HOOK_LIB/project-slug.sh" "$DIRECTORY" 2>/dev/null || true)
  [ -n "$RESOLVED" ] && PROJECT_SLUG="$RESOLVED"
fi

BRIEF=$(watchtower_curl -G "$BASE/api/brief" \
  --data-urlencode "project=$PROJECT_SLUG" \
  --data-urlencode "reason=subagent" \
  --data-urlencode "limit=6" \
  --data-urlencode "max_chars=${WATCHTOWER_SUBAGENT_MAX_CHARS:-2500}" \
  --data-urlencode "session_key=${SESSION_KEY:-}" \
  --data-urlencode "agent_type=${AGENT_TYPE}" \
  -f --connect-timeout 1 --max-time "${WATCHTOWER_RECALL_TIMEOUT:-3}" 2>/dev/null)

if [ -n "$BRIEF" ]; then
  jq -n -c --arg ctx "$BRIEF" '{hookSpecificOutput: {hookEventName: "SubagentStart", additionalContext: $ctx}}'
fi
exit 0
