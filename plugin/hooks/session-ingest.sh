#!/bin/bash
# OSS Stop hook — webhook only. Synced from @braintied/watchtower 9.0.0.
# The fleet hook that writes to Braintied's hosted store is not in this tree.
#
# Env: WATCHTOWER_SESSION_WEBHOOK_URL (default http://localhost:5003/webhooks/session)
#      WATCHTOWER_API_TOKEN            (sent as Bearer when set)
#      WATCHTOWER_CAPTURE_TOOL_ERRORS  (default 1; 0 keeps only conversation text)

INPUT=$(cat)

SESSION_ID=""
DIRECTORY=""
TRANSCRIPT_PATH=""
if command -v jq >/dev/null 2>&1; then
  SESSION_ID=$(printf '%s' "$INPUT" | jq -r '.sessionId // .session_id // ""' 2>/dev/null)
  DIRECTORY=$(printf '%s' "$INPUT" | jq -r '.cwd // .workspaceRoot // .directory // ""' 2>/dev/null)
  TRANSCRIPT_PATH=$(printf '%s' "$INPUT" | jq -r '.transcript_path // .transcriptPath // ""' 2>/dev/null)
fi
[ -n "$DIRECTORY" ] || DIRECTORY=$(pwd)
if [ -z "$SESSION_ID" ]; then
  echo '{"continue": true}'
  exit 0
fi

HOOK_LIB="$(cd "$(dirname "$0")" && pwd)/lib"
# The refusal below is a guard, not an option: without its library the
# hook does not post at all.
if [ ! -f "$HOOK_LIB/refuse-hosted.sh" ]; then
  echo "watchtower: $HOOK_LIB/refuse-hosted.sh is missing; reinstall with npm run install-hooks." >&2
  echo '{"continue": true}'
  exit 0
fi
# shellcheck source=lib/refuse-hosted.sh
. "$HOOK_LIB/refuse-hosted.sh"
# shellcheck source=lib/session-key.sh
. "$HOOK_LIB/session-key.sh"
# shellcheck source=lib/http.sh
. "$HOOK_LIB/http.sh"
watchtower_resolve_session_key || true

WEBHOOK_URL="${WATCHTOWER_SESSION_WEBHOOK_URL:-$(watchtower_base_url)/webhooks/session}"
if watchtower_is_braintied_production "$WEBHOOK_URL"; then
  echo "watchtower: refusing to POST to Braintied production ($WEBHOOK_URL)." >&2
  echo "watchtower: this client is code you run. Point WATCHTOWER_SESSION_WEBHOOK_URL at a host you control." >&2
  echo '{"continue": true}'
  exit 0
fi
PROJECT_SLUG=$(basename "$DIRECTORY")
if [ -x "$HOOK_LIB/project-slug.sh" ]; then
  RESOLVED=$("$HOOK_LIB/project-slug.sh" "$DIRECTORY" 2>/dev/null || true)
  [ -n "$RESOLVED" ] && PROJECT_SLUG="$RESOLVED"
fi
CWD_IS_REPO=false
GIT_HEAD=""
if git -C "$DIRECTORY" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  CWD_IS_REPO=true
  GIT_HEAD=$(git -C "$DIRECTORY" rev-parse HEAD 2>/dev/null || true)
fi

SOURCE="${WATCHTOWER_SOURCE_COLUMN:-claude_code}"
KEY="${SESSION_KEY:-claude:${SESSION_ID}}"

# Find the transcript. Claude's Stop input names it in transcript_path; that is
# the answer whenever it is present. Without it, search by session id under
# ${CLAUDE_CONFIG_DIR:-~/.claude}/projects. The encoded directory name is not
# rebuilt from cwd: Claude replaces every non-alphanumeric and hashes long paths.
TRANSCRIPT=""
if [ -n "$TRANSCRIPT_PATH" ] && [ -f "$TRANSCRIPT_PATH" ]; then
  TRANSCRIPT="$TRANSCRIPT_PATH"
else
  for CANDIDATE in "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"/*/"$SESSION_ID".jsonl; do
    if [ -f "$CANDIDATE" ]; then
      TRANSCRIPT="$CANDIDATE"
      break
    fi
  done
fi

# Main transcript plus subagents/*.jsonl, which live in <transcript minus .jsonl>/.
TRANSCRIPT_FILES=()
if [ -n "$TRANSCRIPT" ]; then
  TRANSCRIPT_FILES+=("$TRANSCRIPT")
  for SUB in "${TRANSCRIPT%.jsonl}"/subagents/*.jsonl; do
    [ -f "$SUB" ] && TRANSCRIPT_FILES+=("$SUB")
  done
fi
if [ "${#TRANSCRIPT_FILES[@]}" -eq 0 ] || ! command -v jq >/dev/null 2>&1; then
  echo '{"continue": true}'
  exit 0
fi

ERRORS=true
[ "${WATCHTOWER_CAPTURE_TOOL_ERRORS:-1}" = "0" ] && ERRORS=false

# Streamed line by line (a transcript can run to hundreds of MB) through a
# reducer that keeps only text and FAILED tool calls, then aggregated. A
# newline after each file keeps a torn last line from gluing onto the next
# file; fromjson? skips it. Successful tool output never leaves this machine.
EXTRACTED=$(for TF in "${TRANSCRIPT_FILES[@]}"; do cat "$TF" 2>/dev/null; echo; done \
  | jq -R -c -f "$HOOK_LIB/transcript-line.jq" 2>/dev/null \
  | jq -s -c --argjson errors "$ERRORS" --argjson max 50000 -f "$HOOK_LIB/transcript.jq" 2>/dev/null)
[ -n "$EXTRACTED" ] || EXTRACTED='{}'

PAYLOAD=$(printf '%s' "$EXTRACTED" | jq -c \
  --arg session_key "$KEY" \
  --arg source "$SOURCE" \
  --arg project_slug "$PROJECT_SLUG" \
  --arg cwd "$DIRECTORY" \
  --argjson cwd_is_repo "$CWD_IS_REPO" \
  --arg transcript_path "$TRANSCRIPT" \
  --arg git_head "$GIT_HEAD" \
  '{
    session_key: $session_key,
    source: $source,
    project_slug: $project_slug,
    cwd: $cwd,
    cwd_is_repo: $cwd_is_repo,
    message_count: (.message_count // 0),
    tools_used: (.tools_used // []),
    files_touched: (.files_touched // []),
    metadata: {
      raw_content: (if (.raw_content // "") == "" then null else .raw_content end),
      source_hook: "oss-session-ingest",
      transcript_path: $transcript_path
    }
  }
  + (if .started_at then { session_started_at: .started_at } else {} end)
  + (if .model then { model: .model } else {} end)
  + (if $git_head != "" then { git_head: $git_head } else {} end)
  + (if .ended_at then { session_ended_at: .ended_at } else {} end)' 2>/dev/null)

if [ -n "$PAYLOAD" ]; then
  # --data-binary @- keeps the payload out of the process list.
  printf '%s' "$PAYLOAD" | watchtower_curl -X POST "$WEBHOOK_URL" \
    -H "Content-Type: application/json" \
    --data-binary @- \
    --connect-timeout 5 --max-time 30 >/dev/null 2>&1 &
fi

echo '{"continue": true}'
exit 0
