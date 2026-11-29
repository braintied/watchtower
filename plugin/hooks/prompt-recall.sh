#!/bin/bash
# UserPromptSubmit hook (opt-in): recall lessons related to this prompt.
#
# Installed only with `npm run install-hooks -- --prompt-recall`. Prints
# nothing unless a past lesson matches the prompt, so most prompts cost
# one local HTTP round trip and no context.
#
# Env: WATCHTOWER_URL / WATCHTOWER_SESSION_WEBHOOK_URL (server), WATCHTOWER_API_TOKEN,
#      WATCHTOWER_PROMPT_RECALL_TIMEOUT (seconds, default 2),
#      WATCHTOWER_PROMPT_RECALL_MAX_CHARS (default 2500)

INPUT=$(cat)
command -v jq >/dev/null 2>&1 || exit 0
# As a plugin hook it is always registered; the plugin option turns it on.
if [ -n "${CLAUDE_PLUGIN_ROOT:-}" ] && [ "${CLAUDE_PLUGIN_OPTION_PROMPT_RECALL:-false}" != "true" ]; then
  exit 0
fi

PROMPT=$(printf '%s' "$INPUT" | jq -r '.prompt // ""' 2>/dev/null)
SESSION_ID=$(printf '%s' "$INPUT" | jq -r '.session_id // .sessionId // ""' 2>/dev/null)
DIRECTORY=$(printf '%s' "$INPUT" | jq -r '.cwd // ""' 2>/dev/null)
[ -n "$DIRECTORY" ] || DIRECTORY=$(pwd)
# Short prompts ("yes", "go on") carry no signal worth a lookup.
[ "${#PROMPT}" -ge 20 ] || exit 0

HOOK_LIB="$(cd "$(dirname "$0")" && pwd)/lib"
[ -f "$HOOK_LIB/refuse-hosted.sh" ] || exit 0
# shellcheck source=lib/refuse-hosted.sh
. "$HOOK_LIB/refuse-hosted.sh"
# shellcheck source=lib/http.sh
. "$HOOK_LIB/http.sh"
# shellcheck source=lib/session-key.sh
[ -f "$HOOK_LIB/session-key.sh" ] && . "$HOOK_LIB/session-key.sh" && watchtower_resolve_session_key || true
BASE=$(watchtower_base_url)
watchtower_is_braintied_production "$BASE" && exit 0

PROJECT_SLUG=$(basename "$DIRECTORY")
if [ -x "$HOOK_LIB/project-slug.sh" ]; then
  RESOLVED=$("$HOOK_LIB/project-slug.sh" "$DIRECTORY" 2>/dev/null || true)
  [ -n "$RESOLVED" ] && PROJECT_SLUG="$RESOLVED"
fi

# Files the prompt names ("fix auth.spec.ts") rank their lessons first.
FILES=$(printf '%s' "${PROMPT:0:4000}" | grep -oE '[A-Za-z0-9_@./-]+\.(tsx?|jsx?|mjs|py|rs|go|java|rb|php|cs|swift|sql|sh|json|ya?ml|toml|vue|css|md)\b' 2>/dev/null | head -20 | paste -sd, - 2>/dev/null)

BRIEF=$(watchtower_curl -G "$BASE/api/brief" \
  --data-urlencode "files=${FILES}" \
  --data-urlencode "session_key=${SESSION_KEY:-}" \
  --data-urlencode "project=$PROJECT_SLUG" \
  --data-urlencode "q=${PROMPT:0:2000}" \
  --data-urlencode "reason=prompt" \
  --data-urlencode "limit=5" \
  --data-urlencode "max_chars=${WATCHTOWER_PROMPT_RECALL_MAX_CHARS:-2500}" \
  -f --connect-timeout 1 --max-time "${WATCHTOWER_PROMPT_RECALL_TIMEOUT:-2}" 2>/dev/null)

if [ -n "$BRIEF" ]; then
  jq -n -c --arg ctx "$BRIEF" '{hookSpecificOutput: {hookEventName: "UserPromptSubmit", additionalContext: $ctx}}'
fi
exit 0
