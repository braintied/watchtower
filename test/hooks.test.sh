#!/usr/bin/env bash
# Hook tests: run the real hooks against a stub server and check what
# they send and print. Needs node, jq, curl. No database.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'kill "${STUB_PID:-0}" 2>/dev/null || true; rm -rf "$TMP"' EXIT

PORT=$((20000 + RANDOM % 20000))
node "$ROOT/test/stub-server.mjs" "$PORT" "$TMP/requests.jsonl" &
STUB_PID=$!
for _ in $(seq 1 50); do curl -s "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && break; sleep 0.1; done

export HOME="$TMP/home"
mkdir -p "$HOME"
export WATCHTOWER_SESSION_WEBHOOK_URL="http://127.0.0.1:$PORT/webhooks/session"
export WATCHTOWER_SESSION_START_URL="http://127.0.0.1:$PORT/webhooks/session-start"
export WATCHTOWER_URL="http://127.0.0.1:$PORT"
export WATCHTOWER_API_TOKEN="test-token"
export WATCHTOWER_SLUG_CACHE_DIR="$TMP/slug-cache"

fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok - $*"; }
wait_for() { for _ in $(seq 1 50); do grep -qF "$1" "$TMP/requests.jsonl" 2>/dev/null && return 0; sleep 0.1; done; return 1; }

# --- Stop hook: posts failed tool calls, never successful tool output.
IN=$(jq -n -c --arg t "$ROOT/test/fixtures/claude-transcript.jsonl" --arg cwd "$TMP" '{session_id:"11111111-2222-3333-4444-555555555555", cwd:$cwd, transcript_path:$t}')
OUT=$(printf '%s' "$IN" | bash "$ROOT/hooks/session-ingest.sh")
[ "$OUT" = '{"continue": true}' ] || fail "Stop hook output: $OUT"
wait_for '/webhooks/session"' || fail "Stop hook did not POST"
REQ=$(grep '/webhooks/session"' "$TMP/requests.jsonl" | tail -1)
printf '%s' "$REQ" | jq -e '.auth == "Bearer test-token"' >/dev/null || fail "no bearer token"
printf '%s' "$REQ" | jq -e '.body.metadata.raw_content | test("\\[tool_error:Bash\\] Exit code 1")' >/dev/null || fail "tool error not captured"
printf '%s' "$REQ" | jq -e '.body.metadata.raw_content | test("SECRET FILE BODY") | not' >/dev/null || fail "successful tool output leaked"
printf '%s' "$REQ" | jq -e '.body.session_started_at == "2026-11-20T10:00:00Z" and .body.session_ended_at == "2026-11-20T10:09:00Z"' >/dev/null || fail "timestamps"
printf '%s' "$REQ" | jq -e '.body.session_key | startswith("claude:")' >/dev/null || fail "session key"
printf '%s' "$REQ" | jq -e '.body.cwd_is_repo == false' >/dev/null || fail "cwd_is_repo"
pass "Stop hook posts failed tool calls with the token, drops tool output"

# --- Stop hook opt-out.
: > "$TMP/requests.jsonl"
printf '%s' "$IN" | WATCHTOWER_CAPTURE_TOOL_ERRORS=0 bash "$ROOT/hooks/session-ingest.sh" >/dev/null
wait_for '/webhooks/session"' || fail "opt-out Stop hook did not POST"
grep '/webhooks/session"' "$TMP/requests.jsonl" | tail -1 | jq -e '.body.metadata.raw_content | test("tool_error") | not' >/dev/null || fail "opt-out still sent errors"
pass "WATCHTOWER_CAPTURE_TOOL_ERRORS=0 sends conversation only"

# --- SessionStart prints the brief as additionalContext, same key as Stop.
OUT=$(jq -n -c --arg cwd "$TMP" '{session_id:"11111111-2222-3333-4444-555555555555", cwd:$cwd, source:"startup"}' | bash "$ROOT/hooks/session-track.sh")
printf '%s' "$OUT" | jq -e '.hookSpecificOutput.hookEventName == "SessionStart" and (.hookSpecificOutput.additionalContext | test("STUB BRIEF"))' >/dev/null || fail "SessionStart output: $OUT"
grep '/webhooks/session-start"' "$TMP/requests.jsonl" | tail -1 | jq -e '.body.recall == true and (.body.session_key | startswith("claude:")) and .body.reason == "startup"' >/dev/null || fail "SessionStart payload"
pass "SessionStart injects the brief and uses the Stop hook's session key"

# --- SessionStart in a git repo sends the files being changed and the branch.
REPO="$TMP/repo"; mkdir -p "$REPO/src" && git -C "$REPO" init -q -b feature/x && echo a > "$REPO/src/db.ts" && echo b > "$REPO/README.md"
git -C "$REPO" -c user.email=t@t -c user.name=t add README.md && git -C "$REPO" -c user.email=t@t -c user.name=t commit -qm init && echo c >> "$REPO/README.md"
jq -n -c --arg cwd "$REPO" '{session_id:"repo-session", cwd:$cwd, source:"startup"}' | bash "$ROOT/hooks/session-track.sh" >/dev/null
grep '/webhooks/session-start"' "$TMP/requests.jsonl" | tail -1 | jq -e '(.body.files | index("README.md") != null and index("src/db.ts") != null) and .body.branch == "feature/x"' >/dev/null || fail "changed files not sent: $(grep '/webhooks/session-start"' "$TMP/requests.jsonl" | tail -1)"
pass "SessionStart sends changed files and branch"

# --- SessionStart sends what Claude Code's auto memory will load, so the brief skips it.
MEMP="$TMP/claude-projects/-r-app"; mkdir -p "$MEMP/memory"
printf -- '- Use pnpm, not npm, for installs\n' > "$MEMP/memory/MEMORY.md"
printf -- '---\ntype: feedback\ndescription: Run e2e with two workers on CI\n---\n' > "$MEMP/memory/ci.md"
jq -n -c --arg cwd "$TMP" --arg t "$MEMP/sess-1.jsonl" '{session_id:"mem-1", cwd:$cwd, source:"startup", transcript_path:$t}' | bash "$ROOT/hooks/session-track.sh" >/dev/null
grep '/webhooks/session-start"' "$TMP/requests.jsonl" | tail -1 | jq -e '.body.native_memory | (index("- Use pnpm, not npm, for installs") != null) and (index("Run e2e with two workers on CI") != null)' >/dev/null || fail "native memory not sent: $(grep '/webhooks/session-start"' "$TMP/requests.jsonl" | tail -1)"
pass "SessionStart sends the native memory Claude will load (read-only)"

# --- SessionStart with recall off prints nothing.
OUT=$(jq -n -c --arg cwd "$TMP" '{session_id:"abc", cwd:$cwd}' | WATCHTOWER_RECALL=0 bash "$ROOT/hooks/session-track.sh")
[ -z "$OUT" ] || fail "recall off printed: $OUT"
pass "WATCHTOWER_RECALL=0 prints nothing"

# --- SessionStart with the server down prints nothing and exits 0 quickly.
START=$(date +%s)
OUT=$(jq -n -c --arg cwd "$TMP" '{session_id:"abc", cwd:$cwd}' | WATCHTOWER_SESSION_START_URL="http://127.0.0.1:9/webhooks/session-start" bash "$ROOT/hooks/session-track.sh")
[ -z "$OUT" ] || fail "server down printed: $OUT"
[ $(( $(date +%s) - START )) -le 5 ] || fail "server down took too long"
pass "server down: no output, no hang"

# --- UserPromptSubmit: short prompts skip, long ones query.
OUT=$(jq -n -c '{prompt:"yes"}' | bash "$ROOT/hooks/prompt-recall.sh")
[ -z "$OUT" ] || fail "short prompt printed"
OUT=$(jq -n -c --arg cwd "$TMP" '{prompt:"why does the login TimeoutError keep happening on CI", cwd:$cwd}' | bash "$ROOT/hooks/prompt-recall.sh")
printf '%s' "$OUT" | jq -e '.hookSpecificOutput.hookEventName == "UserPromptSubmit"' >/dev/null || fail "prompt recall output: $OUT"
pass "UserPromptSubmit recall"

# --- Braintied's host is refused by every hook.
: > "$TMP/requests.jsonl"
ERR=$(printf '%s' "$IN" | WATCHTOWER_SESSION_WEBHOOK_URL="https://ora-watchtower.fly.dev/webhooks/session" bash "$ROOT/hooks/session-ingest.sh" 2>&1 >/dev/null)
printf '%s' "$ERR" | grep -q "refusing" || fail "hosted URL not refused"
ERR=$(jq -n -c '{session_id:"abc"}' | WATCHTOWER_SESSION_START_URL="https://ora-watchtower.fly.dev/webhooks/session-start" bash "$ROOT/hooks/session-track.sh" 2>&1 >/dev/null)
printf '%s' "$ERR" | grep -q "refusing" || fail "hosted start URL not refused"
pass "ora-watchtower.fly.dev refused"

# --- The Claude Code plugin's own copies, configured only through plugin options.
: > "$TMP/requests.jsonl"
PLUGIN_ENV=(env -u WATCHTOWER_URL -u WATCHTOWER_API_TOKEN -u WATCHTOWER_SESSION_WEBHOOK_URL -u WATCHTOWER_SESSION_START_URL
  CLAUDE_PLUGIN_ROOT="$ROOT/plugin" CLAUDE_PLUGIN_OPTION_SERVER_URL="http://127.0.0.1:$PORT" CLAUDE_PLUGIN_OPTION_API_TOKEN="plugin-token")
OUT=$(jq -n -c --arg cwd "$TMP" '{session_id:"plug-1", cwd:$cwd, source:"startup", model:"claude-opus-5-5"}' | "${PLUGIN_ENV[@]}" bash "$ROOT/plugin/hooks/session-track.sh")
printf '%s' "$OUT" | jq -e '.hookSpecificOutput.additionalContext | test("STUB BRIEF")' >/dev/null || fail "plugin SessionStart: $OUT"
grep '/webhooks/session-start"' "$TMP/requests.jsonl" | tail -1 | jq -e '.auth == "Bearer plugin-token" and .body.model == "claude-opus-5-5"' >/dev/null || fail "plugin options not used"
printf '%s' "$IN" | "${PLUGIN_ENV[@]}" bash "$ROOT/plugin/hooks/session-ingest.sh" >/dev/null
wait_for '/webhooks/session"' || fail "plugin Stop hook did not POST to the configured server"
OUT=$(jq -n -c --arg cwd "$TMP" '{session_id:"plug-1", cwd:$cwd, agent_type:"general-purpose"}' | "${PLUGIN_ENV[@]}" bash "$ROOT/plugin/hooks/subagent-brief.sh")
printf '%s' "$OUT" | jq -e '.hookSpecificOutput.hookEventName == "SubagentStart"' >/dev/null || fail "SubagentStart: $OUT"
grep '/api/brief' "$TMP/requests.jsonl" | tail -1 | jq -e '.url | test("reason=subagent")' >/dev/null || fail "subagent brief reason"
OUT=$(jq -n -c --arg cwd "$TMP" '{prompt:"why does the login TimeoutError keep happening on CI", cwd:$cwd}' | "${PLUGIN_ENV[@]}" bash "$ROOT/plugin/hooks/prompt-recall.sh")
[ -z "$OUT" ] || fail "plugin prompt recall ran without the option"
OUT=$(jq -n -c --arg cwd "$TMP" '{prompt:"why does the login TimeoutError keep happening on CI", cwd:$cwd}' | "${PLUGIN_ENV[@]}" CLAUDE_PLUGIN_OPTION_PROMPT_RECALL=true bash "$ROOT/plugin/hooks/prompt-recall.sh")
printf '%s' "$OUT" | jq -e '.hookSpecificOutput.hookEventName == "UserPromptSubmit"' >/dev/null || fail "plugin prompt recall with the option on"
echo '{}' | bash "$ROOT/plugin/hooks/pre-compact.sh" | grep -q '\[wt:xxxxxxxx\]' || fail "PreCompact guidance"
pass "plugin hooks: options from the plugin config, SubagentStart brief, opt-in prompt recall, PreCompact"

# --- PostToolUseFailure: the failure goes to the server; its note comes back as context.
OUT=$(jq -n -c --arg cwd "$TMP" '{session_id:"tf-1", cwd:$cwd, tool_name:"Bash", tool_input:{command:"npm test"}, error:"Exit code 1\nFAIL a.test.ts"}' | bash "$ROOT/hooks/tool-failure.sh")
printf '%s' "$OUT" | jq -e '.hookSpecificOutput.hookEventName == "PostToolUseFailure" and .hookSpecificOutput.additionalContext == "STUB FAILURE NOTE"' >/dev/null || fail "tool-failure output: $OUT"
grep '/api/hook/tool-failure' "$TMP/requests.jsonl" | tail -1 | jq -e '.body.tool == "Bash" and .body.input == "npm test" and (.body.session_key | startswith("claude:"))' >/dev/null || fail "tool-failure payload"
OUT=$(jq -n -c --arg cwd "$TMP" '{session_id:"tf-1", cwd:$cwd, tool_name:"Bash", error:"something else"}' | bash "$ROOT/hooks/tool-failure.sh")
[ -z "$OUT" ] || fail "no note expected: $OUT"
pass "PostToolUseFailure hook: failure sent, note returned as context, silent otherwise"

# --- PreToolUse guards: deny and ask come back as decisions; allow, bypass and no server print nothing.
pt() { jq -n -c --arg cwd "$TMP" --arg c "$1" '{session_id:"pt-1", cwd:$cwd, tool_name:"Bash", tool_input:{command:$c}}'; }
OUT=$(pt "npm publish --tag next" | bash "$ROOT/hooks/pre-tool.sh")
printf '%s' "$OUT" | jq -e '.hookSpecificOutput.hookEventName == "PreToolUse" and .hookSpecificOutput.permissionDecision == "deny" and (.hookSpecificOutput.permissionDecisionReason | test("STUB deny"))' >/dev/null || fail "pre-tool deny: $OUT"
grep '/api/hook/pre-tool' "$TMP/requests.jsonl" | tail -1 | jq -e '.body.tool == "Bash" and .body.input.command == "npm publish --tag next" and .body.bypass == false' >/dev/null || fail "pre-tool payload"
OUT=$(pt "git push origin main" | bash "$ROOT/hooks/pre-tool.sh")
printf '%s' "$OUT" | jq -e '.hookSpecificOutput.permissionDecision == "ask"' >/dev/null || fail "pre-tool ask: $OUT"
[ -z "$(pt "npm test" | bash "$ROOT/hooks/pre-tool.sh")" ] || fail "pre-tool printed for an allowed call"
[ -z "$(pt "npm publish" | WATCHTOWER_GUARDS=off bash "$ROOT/hooks/pre-tool.sh")" ] || fail "bypass still blocked"
grep '/api/hook/pre-tool' "$TMP/requests.jsonl" | tail -1 | jq -e '.body.bypass == true' >/dev/null || fail "bypass not reported to the server"
[ -z "$(pt "npm publish" | WATCHTOWER_SESSION_WEBHOOK_URL=http://127.0.0.1:9/webhooks/session WATCHTOWER_URL=http://127.0.0.1:9 bash "$ROOT/hooks/pre-tool.sh")" ] || fail "pre-tool did not fail open"
# The CLI vocabulary: Claude JSON, and text mode's exit 2 for a deny.
if [ -f "$ROOT/dist/cli.mjs" ]; then
  OUT=$(pt "npm publish" | WATCHTOWER_URL="$WATCHTOWER_URL" node "$ROOT/dist/cli.mjs" hook pre-tool --harness codex)
  printf '%s' "$OUT" | jq -e '.hookSpecificOutput.permissionDecision == "deny"' >/dev/null || fail "watchtower hook pre-tool: $OUT"
  set +e; ERR=$(pt "npm publish" | WATCHTOWER_URL="$WATCHTOWER_URL" node "$ROOT/dist/cli.mjs" hook pre-tool --harness gemini --format text 2>&1 >/dev/null); CODE=$?; set -e
  [ "$CODE" = 2 ] && printf '%s' "$ERR" | grep -q "STUB deny" || fail "text-mode deny: exit $CODE, $ERR"
fi
pass "PreToolUse guards hook: deny and ask decisions, silent on allow, bypass logged, fails open, any harness via watchtower hook"

# --- Installed layout: the hooks work from ~/.claude/hooks/watchtower.
(cd "$ROOT" && npx --no-install tsx scripts/install-hooks.ts --prompt-recall >/dev/null)
[ -f "$HOME/.claude/hooks/watchtower/lib/refuse-hosted.sh" ] || fail "installer did not copy lib/"
[ -f "$HOME/.claude/hooks/watchtower/lib/transcript.jq" ] || fail "installer did not copy transcript.jq"
jq -e '.hooks.Stop[0].hooks[0].command | test("hooks/watchtower/session-ingest.sh")' "$HOME/.claude/settings.json" >/dev/null || fail "Stop not registered"
jq -e '[.hooks.UserPromptSubmit[]?.hooks[]?.command] | any(test("prompt-recall"))' "$HOME/.claude/settings.json" >/dev/null || fail "prompt recall not registered"
ERR=$(printf '%s' "$IN" | WATCHTOWER_SESSION_WEBHOOK_URL="https://ora-watchtower.fly.dev/webhooks/session" bash "$HOME/.claude/hooks/watchtower/session-ingest.sh" 2>&1 >/dev/null)
printf '%s' "$ERR" | grep -q "refusing" || fail "installed hook does not refuse the hosted URL"
(cd "$ROOT" && npx --no-install tsx scripts/install-hooks.ts >/dev/null)
[ "$(jq '[.hooks.Stop[].hooks[]] | length' "$HOME/.claude/settings.json")" = "1" ] || fail "reinstall duplicated the Stop hook"
(cd "$ROOT" && npx --no-install tsx scripts/uninstall-hooks.ts >/dev/null)
jq -e '[.hooks[]?[]?.hooks[]?.command] | any(test("watchtower")) | not' "$HOME/.claude/settings.json" >/dev/null || fail "uninstall left hooks registered"
pass "install, reinstall and uninstall"

echo "all hook tests passed"
