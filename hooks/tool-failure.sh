#!/bin/bash
# PostToolUseFailure hook: has this error been seen before?
#
# Sends the failure to the server, which fingerprints it the way the
# extractor does and looks for a matching lesson (this project, then
# other projects' toolchain knowledge). Default mode is "observe": the
# server logs what it would have shown and this hook prints nothing.
# With WATCHTOWER_FAILURE_RECALL=inform on the server, a factual note is
# added next to the failed tool result, once per lesson per session.

INPUT=$(cat)
command -v jq >/dev/null 2>&1 || exit 0
[ "${WATCHTOWER_RECALL:-1}" = "0" ] && exit 0

SESSION_ID=$(printf '%s' "$INPUT" | jq -r '.session_id // .sessionId // ""' 2>/dev/null)
DIRECTORY=$(printf '%s' "$INPUT" | jq -r '.cwd // ""' 2>/dev/null)
TOOL=$(printf '%s' "$INPUT" | jq -r '.tool_name // .toolName // ""' 2>/dev/null)
TOOL_INPUT=$(printf '%s' "$INPUT" | jq -r '(.tool_input.command // .tool_input.file_path // (.tool_input | tostring)) // "" | .[0:300]' 2>/dev/null)
ERROR=$(printf '%s' "$INPUT" | jq -r '(.error // .tool_response.error // .tool_response.stderr // .tool_response.output // (.tool_response | tostring)) // "" | tostring | .[0:4000]' 2>/dev/null)
[ -n "$ERROR" ] && [ "$ERROR" != "null" ] || exit 0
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

PAYLOAD=$(jq -n -c --arg p "$PROJECT_SLUG" --arg k "${SESSION_KEY:-}" --arg t "$TOOL" --arg i "$TOOL_INPUT" --arg e "$ERROR" --arg h "${WATCHTOWER_SOURCE_COLUMN:-claude_code}" \
  '{project: $p, tool: $t, input: $i, error: $e, harness: $h} + (if $k == "" then {} else {session_key: $k} end)' 2>/dev/null)
[ -n "$PAYLOAD" ] || exit 0
NOTE=$(printf '%s' "$PAYLOAD" | watchtower_curl -X POST "$BASE/api/hook/tool-failure" -H "Content-Type: application/json" \
  --data-binary @- --connect-timeout 1 --max-time "${WATCHTOWER_RECALL_TIMEOUT:-3}" 2>/dev/null | jq -r '.text // ""' 2>/dev/null)

if [ -n "$NOTE" ]; then
  jq -n -c --arg ctx "$NOTE" '{hookSpecificOutput: {hookEventName: "PostToolUseFailure", additionalContext: $ctx}}'
fi
exit 0
