#!/bin/bash
# SessionStart hook: record the session, and hand the agent its brief.
#
# The brief is what past sessions on this project learned (errors that
# came back, attempts that failed, what worked, what the human told the
# agent not to do). It is printed as SessionStart additionalContext, so
# the agent reads it before the first prompt. Nothing is printed when
# there is nothing to say or the server does not answer in time.
#
# Env: WATCHTOWER_SESSION_START_URL (default http://localhost:5003/webhooks/session-start)
#      WATCHTOWER_API_TOKEN         (sent as Bearer when set)
#      WATCHTOWER_RECALL            (default 1; 0 tracks only, prints nothing)
#      WATCHTOWER_RECALL_TIMEOUT    (seconds, default 3)
#      WATCHTOWER_RECALL_MAX_CHARS  (default 6000; Claude Code caps hook context at 10,000)

INPUT=$(cat)

SESSION_ID=""
DIRECTORY=""
REASON="startup"
if command -v jq >/dev/null 2>&1; then
  SESSION_ID=$(printf '%s' "$INPUT" | jq -r '.sessionId // .session_id // ""' 2>/dev/null)
  DIRECTORY=$(printf '%s' "$INPUT" | jq -r '.cwd // .directory // ""' 2>/dev/null)
  REASON=$(printf '%s' "$INPUT" | jq -r '.source // "startup"' 2>/dev/null)
  # The model this session runs, when the harness says (it can be absent).
  MODEL=$(printf '%s' "$INPUT" | jq -r '.model | if type == "object" then (.id // .name // "") elif type == "string" then . else "" end' 2>/dev/null)
fi
[ -n "$DIRECTORY" ] || DIRECTORY=$(pwd)

if [ -z "$SESSION_ID" ] || ! command -v jq >/dev/null 2>&1; then
  exit 0
fi

HOOK_LIB="$(cd "$(dirname "$0")" && pwd)/lib"
if [ ! -f "$HOOK_LIB/refuse-hosted.sh" ]; then
  echo "watchtower: $HOOK_LIB/refuse-hosted.sh is missing; reinstall with npm run install-hooks." >&2
  exit 0
fi
# shellcheck source=lib/refuse-hosted.sh
. "$HOOK_LIB/refuse-hosted.sh"
# shellcheck source=lib/session-key.sh
. "$HOOK_LIB/session-key.sh"
# shellcheck source=lib/http.sh
. "$HOOK_LIB/http.sh"

WEBHOOK_URL="${WATCHTOWER_SESSION_START_URL:-$(watchtower_base_url)/webhooks/session-start}"
if watchtower_is_braintied_production "$WEBHOOK_URL"; then
  echo "watchtower: refusing to POST SessionStart to Braintied production." >&2
  exit 0
fi

# Same key the Stop hook writes, so start and stop land on one row.
watchtower_resolve_session_key || true
KEY="${SESSION_KEY:-claude:${SESSION_ID}}"
SOURCE="${WATCHTOWER_SOURCE_COLUMN:-claude_code}"

PROJECT_SLUG=$(basename "$DIRECTORY")
if [ -x "$HOOK_LIB/project-slug.sh" ]; then
  RESOLVED=$("$HOOK_LIB/project-slug.sh" "$DIRECTORY" 2>/dev/null || true)
  [ -n "$RESOLVED" ] && PROJECT_SLUG="$RESOLVED"
fi

RECALL=true
[ "${WATCHTOWER_RECALL:-1}" = "0" ] && RECALL=false

# What Claude Code's own auto memory will load this session (first 200
# lines of MEMORY.md and the notes' descriptions). Sent so the brief does
# not repeat it. Read only; Watchtower never writes Claude's memory.
NATIVE_JSON='[]'
TRANSCRIPT_PATH=$(printf '%s' "$INPUT" | jq -r '.transcript_path // ""' 2>/dev/null)
if [ -n "$TRANSCRIPT_PATH" ]; then
  MEMDIR="$(dirname "$TRANSCRIPT_PATH")/memory"
  if [ -d "$MEMDIR" ]; then
    NATIVE_JSON=$( { [ -f "$MEMDIR/MEMORY.md" ] && head -200 "$MEMDIR/MEMORY.md"; \
      for M in "$MEMDIR"/*.md; do [ -f "$M" ] && grep -m1 -E '^description:' "$M" | sed 's/^description:[[:space:]]*//'; done; } 2>/dev/null \
      | head -c 20000 | jq -R -s -c 'split("\n") | map(select(length >= 8) | .[0:300]) | .[0:300]' 2>/dev/null)
    [ -n "$NATIVE_JSON" ] || NATIVE_JSON='[]'
  fi
fi

# What is being changed right now: lessons about these files rank first.
# Paths only, never contents; at most 100; nothing outside a git repo.
FILES_JSON='[]'
BRANCH=""
if git -C "$DIRECTORY" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  FILES_JSON=$(git -C "$DIRECTORY" status --porcelain=v1 --untracked-files=all 2>/dev/null \
    | cut -c4- | sed 's/.* -> //' | head -100 | jq -R -s -c 'split("\n") | map(select(length > 0))' 2>/dev/null)
  [ -n "$FILES_JSON" ] || FILES_JSON='[]'
  BRANCH=$(git -C "$DIRECTORY" rev-parse --abbrev-ref HEAD 2>/dev/null || true)
fi

# Lessons already in this repo's rules files are loaded by the agent;
# send their ids so the brief does not repeat them.
RULE_IDS_JSON='[]'
RULE_FILES=()
for F in "$DIRECTORY/CLAUDE.md" "$DIRECTORY/.claude/CLAUDE.md" "$DIRECTORY/AGENTS.md" "$DIRECTORY/GEMINI.md" \
         "$DIRECTORY/.github/copilot-instructions.md" "$DIRECTORY"/.claude/rules/*.md "$DIRECTORY"/.cursor/rules/*.mdc; do
  [ -f "$F" ] && RULE_FILES+=("$F")
done
if [ "${#RULE_FILES[@]}" -gt 0 ]; then
  RULE_IDS_JSON=$(grep -ohE '\[wt:[0-9a-f]{8}\]' "${RULE_FILES[@]}" 2>/dev/null | cut -c5-12 | sort -u | head -500 \
    | jq -R -s -c 'split("\n") | map(select(length == 8))' 2>/dev/null)
  [ -n "$RULE_IDS_JSON" ] || RULE_IDS_JSON='[]'
fi

PAYLOAD=$(jq -n -c \
  --arg session_key "$KEY" \
  --arg source "$SOURCE" \
  --arg project_slug "$PROJECT_SLUG" \
  --arg directory "$DIRECTORY" \
  --arg started_at "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" \
  --arg reason "$REASON" \
  --argjson recall "$RECALL" \
  --argjson max_chars "${WATCHTOWER_RECALL_MAX_CHARS:-6000}" \
  --argjson files "$FILES_JSON" \
  --argjson rule_ids "$RULE_IDS_JSON" \
  --argjson native "$NATIVE_JSON" \
  --arg branch "$BRANCH" \
  --arg model "${MODEL:-}" \
  '{session_key: $session_key, source: $source, project_slug: $project_slug, directory: $directory,
    started_at: $started_at, reason: $reason, recall: $recall, max_chars: $max_chars, files: $files, rule_ids: $rule_ids, native_memory: $native}
   + (if $branch == "" then {} else {branch: $branch} end)
   + (if $model == "" then {} else {model: $model} end)' 2>/dev/null)
[ -n "$PAYLOAD" ] || exit 0

if [ "$RECALL" = "false" ]; then
  printf '%s' "$PAYLOAD" | watchtower_curl -X POST "$WEBHOOK_URL" -H "Content-Type: application/json" \
    --data-binary @- --connect-timeout 3 --max-time 5 >/dev/null 2>&1 &
  exit 0
fi

RESPONSE=$(printf '%s' "$PAYLOAD" | watchtower_curl -X POST "$WEBHOOK_URL" -H "Content-Type: application/json" \
  --data-binary @- --connect-timeout 2 --max-time "${WATCHTOWER_RECALL_TIMEOUT:-3}" 2>/dev/null)
BRIEF=$(printf '%s' "$RESPONSE" | jq -r '.brief // ""' 2>/dev/null)

if [ -n "$BRIEF" ]; then
  jq -n -c --arg ctx "$BRIEF" '{hookSpecificOutput: {hookEventName: "SessionStart", additionalContext: $ctx}}'
fi
exit 0
