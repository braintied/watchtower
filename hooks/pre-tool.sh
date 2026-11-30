#!/bin/bash
# PreToolUse hook: Watchtower guards.
#
# Asks the server whether an owner-approved, signed guard matches this
# tool call. Prints a PreToolUse decision only for "deny" or "ask"; an
# allowed call prints nothing (Watchtower never pre-approves anything).
# Fails open: no jq, no server, or no answer within
# WATCHTOWER_GUARD_TIMEOUT seconds (default 1.5) means the call goes ahead.
# WATCHTOWER_GUARDS=off lets the call through and logs the bypass.

INPUT=$(cat)
command -v jq >/dev/null 2>&1 || exit 0

SESSION_ID=$(printf '%s' "$INPUT" | jq -r '.session_id // .sessionId // ""' 2>/dev/null)
DIRECTORY=$(printf '%s' "$INPUT" | jq -r '.cwd // ""' 2>/dev/null)
TOOL=$(printf '%s' "$INPUT" | jq -r '.tool_name // .toolName // ""' 2>/dev/null)
[ -n "$TOOL" ] || exit 0
TOOL_INPUT=$(printf '%s' "$INPUT" | jq -c '.tool_input // .toolInput // {}' 2>/dev/null)
[ -n "$TOOL_INPUT" ] || TOOL_INPUT='{}'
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

BYPASS=false
[ "${WATCHTOWER_GUARDS:-on}" = "off" ] && BYPASS=true
PAYLOAD=$(jq -n -c --arg p "$PROJECT_SLUG" --arg k "${SESSION_KEY:-}" --arg t "$TOOL" --argjson i "$TOOL_INPUT" --arg h "${WATCHTOWER_SOURCE_COLUMN:-claude_code}" --argjson b "$BYPASS" \
  '{project: $p, tool: $t, input: $i, harness: $h, bypass: $b} + (if $k == "" then {} else {session_key: $k} end)' 2>/dev/null)
[ -n "$PAYLOAD" ] || exit 0
RES=$(printf '%s' "$PAYLOAD" | watchtower_curl -X POST "$BASE/api/hook/pre-tool" -H "Content-Type: application/json" \
  --data-binary @- --connect-timeout 1 --max-time "${WATCHTOWER_GUARD_TIMEOUT:-1.5}" 2>/dev/null)
[ "$BYPASS" = true ] && exit 0
DECISION=$(printf '%s' "$RES" | jq -r '.decision // "allow"' 2>/dev/null)
REASON=$(printf '%s' "$RES" | jq -r '.reason // ""' 2>/dev/null)
case "$DECISION" in
  deny|ask)
    [ -n "$REASON" ] || exit 0
    jq -n -c --arg d "$DECISION" --arg r "$REASON" '{hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: $d, permissionDecisionReason: $r}}'
    ;;
esac
exit 0
