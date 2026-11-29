#!/usr/bin/env bash
# Integration test against a running stack (docker compose up --build -d).
# Exercises ingest -> lessons -> recall -> brief -> MCP end to end, with a
# fresh project name per run so it never collides with real data.
#
#   WATCHTOWER_URL=http://localhost:5003 npm run test:db
set -euo pipefail
B="${WATCHTOWER_URL:-http://localhost:5003}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
P="itest-$(date +%s)-$RANDOM"
AUTH=()
[ -n "${WATCHTOWER_API_TOKEN:-}" ] && AUTH=(-H "Authorization: Bearer ${WATCHTOWER_API_TOKEN}")
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok - $*"; }
post() { curl -sS -f "${AUTH[@]}" -X POST "$B$1" -H 'Content-Type: application/json' -d "$2"; }
get() { curl -sS -f "${AUTH[@]}" "$B$1"; }

for _ in $(seq 1 60); do curl -sf "$B/health?deep=1" >/dev/null 2>&1 && break; sleep 1; done
get "/health?deep=1" | jq -e '.db == true' >/dev/null || fail "server not healthy"
pass "server and database up"

S1=$(jq -n -c --arg p "$P" '{session_key: ("claude:" + $p + "-1"), source: "claude_code", project_slug: $p, metadata: {raw_content: "[user] Fix the flaky login test\n[assistant] I will raise the timeout.\n[tool:Bash] npx playwright test auth.spec.ts --timeout 30000\n[tool_error:Bash] TimeoutError: page.waitForSelector: Timeout 30000ms exceeded.\n    at /Users/me/repo/tests/auth.spec.ts:42:7\n[assistant] Raising the timeout did not work.\n[user] Never edit playwright.config.ts, keep changes in the spec."}}')
post /webhooks/session "$S1" | jq -e '.lessons >= 3' >/dev/null || fail "session 1 lessons"
post /webhooks/session "$S1" >/dev/null   # Stop fires every turn: must not double count
S2=$(jq -n -c --arg p "$P" '{session_key: ("codex:" + $p + "-2"), source: "codex", project_slug: $p, messages: [
  {role: "user", content: "login test flakes again", timestamp: "2026-11-28T10:00:00Z"},
  {role: "tool_error", tool_name: "shell", content: "TimeoutError: page.waitForSelector: Timeout 5000ms exceeded.\n at /home/ci/tests/auth.spec.ts:40:1", timestamp: "2026-11-28T10:01:00Z"},
  {role: "assistant", content: "The root cause was the login form waiting on the feature-flag fetch; I mocked /api/flags. All tests pass now.", timestamp: "2026-11-28T10:09:00Z"}]}')
post /webhooks/session "$S2" >/dev/null
pass "ingest from two tools"

STATS=$(get "/api/stats?project=$P")
printf '%s' "$STATS" | jq -e '.sessions == 2 and .resolved_errors == 1 and .open_errors == 0 and .corrections == 1' >/dev/null || fail "stats: $STATS"
LESSONS=$(get "/api/lessons?project=$P")
printf '%s' "$LESSONS" | jq -e '[.lessons[] | select(.kind == "error")] | length == 1 and .[0].session_count == 2 and .[0].status == "resolved"' >/dev/null || fail "error grouping across tools: $LESSONS"
printf '%s' "$LESSONS" | jq -e '[.lessons[] | select(.kind == "error")][0].attempted | test("timeout 30000")' >/dev/null || fail "attempt kept"
pass "one error grouped across Claude Code and Codex, resolved by the later session, attempt kept"

S3=$(jq -n -c --arg p "$P" '{session_key: ("claude:" + $p + "-3"), source: "claude_code", project_slug: $p, metadata: {raw_content: "[tool_error:Bash] TimeoutError: page.waitForSelector: Timeout 30000ms exceeded.\n    at /x/tests/auth.spec.ts:42:7\n[assistant] Looking into it."}}')
post /webhooks/session "$S3" >/dev/null
get "/api/lessons?project=$P" | jq -e '[.lessons[] | select(.kind == "error")][0] | .regressed == true and .status == "open" and (.resolution | test("feature-flag"))' >/dev/null || fail "regression"
pass "a solved error that returns is flagged REGRESSED and keeps its fix"

BRIEF=$(get "/api/brief?project=$P")
printf '%s' "$BRIEF" | grep -q "REGRESSED" || fail "brief: $BRIEF"
printf '%s' "$BRIEF" | grep -q "Never edit playwright.config.ts" || fail "brief correction"
[ "${#BRIEF}" -lt 10000 ] || fail "brief over 10k"
START=$(post /webhooks/session-start "$(jq -n -c --arg p "$P" '{session_key: ("claude:" + $p + "-4"), project_slug: $p, started_at: "2026-11-29T10:00:00Z", recall: true}')")
printf '%s' "$START" | jq -e '.brief | test("REGRESSED")' >/dev/null || fail "session-start brief"
pass "brief via /api/brief and via the SessionStart webhook"

Q=$(get "/api/recall?project=$P&q=waitForSelector%20auth%20spec")
printf '%s' "$Q" | jq -e '.lessons[0].kind == "error"' >/dev/null || fail "query recall: $Q"
pass "query recall ranks the matching error first"

ID=$(get "/api/lessons?project=$P" | jq -r '[.lessons[] | select(.kind == "dead_end")][0].id')
curl -sS -f "${AUTH[@]}" -X PATCH "$B/api/lessons/$ID" -H 'Content-Type: application/json' -d '{"status":"dismissed","note":"test"}' >/dev/null
get "/api/lessons?project=$P" | jq -e --arg id "$ID" '[.lessons[] | select(.id == $id)] | length == 0' >/dev/null || fail "dismiss"
post /webhooks/session "$S1" >/dev/null
get "/api/lessons?project=$P" | jq -e --arg id "$ID" '[.lessons[] | select(.id == $id)] | length == 0' >/dev/null || fail "dismissed lesson came back on re-ingest"
pass "dismissed lessons stay dismissed"

NEW=$(post /api/lessons "$(jq -n -c --arg p "$P" '{project: $p, kind: "insight", title: "CI runs Playwright with 2 workers, so races only show on CI."}')")
printf '%s' "$NEW" | jq -e '.id | length == 36' >/dev/null || fail "add lesson: $NEW"
pass "agents can record lessons"

CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$B/webhooks/session" -H 'Origin: https://evil.example' -H 'Content-Type: text/plain' -d '{"session_key":"x"}')
[ "$CODE" = "403" ] || fail "cross-origin got $CODE"
pass "browser cross-origin writes refused"

H=(-H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -H 'MCP-Protocol-Version: 2025-11-25')
TOOLS=$(curl -sS "${AUTH[@]}" -X POST "$B/mcp" "${H[@]}" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | sed -n 's/^data: //p')
printf '%s' "$TOOLS" | jq -e '[.result.tools[].name] | index("recall") != null' >/dev/null || fail "mcp tools/list: $TOOLS"
CALL=$(curl -sS "${AUTH[@]}" -X POST "$B/mcp" "${H[@]}" -d "$(jq -n -c --arg p "$P" '{jsonrpc:"2.0",id:2,method:"tools/call",params:{name:"recall",arguments:{project:$p,query:"TimeoutError"}}}')" | sed -n 's/^data: //p')
printf '%s' "$CALL" | jq -e '.result.content[0].text | test("REGRESSED")' >/dev/null || fail "mcp recall: $CALL"
pass "MCP over Streamable HTTP"

# ─── turns: everything said, labelled ────────────────────────────────────────
T1=$(jq -n -c --arg p "$P" '{session_key: ("claude:" + $p + "-turns"), source: "claude_code", project_slug: $p, cwd_is_repo: true, metadata: {raw_content: "[user] What if lessons could vote on each other? Imagine a reputation score\n[assistant] Interesting idea.\n[user] Plan the launch: first the landing page, then pricing, by Friday\n[user] I feel tired, my son was sick all night\n[tool:Bash] npm test\n[tool_error:Bash] Exit code 1\nFAIL test/a.test.ts"}}')
R=$(post /webhooks/session "$T1")
printf '%s' "$R" | jq -e '.turns == 6' >/dev/null || fail "turns recorded: $R"
post /webhooks/session "$T1" | jq -e '.turns == 6' >/dev/null
get "/api/turns?project=$P&limit=100" | jq -e '[.turns[] | select(.session_key | endswith("-turns"))] | length == 6' >/dev/null || fail "a repeated Stop duplicated turns"
get "/api/turns?project=$P&category=idea" | jq -e '.turns | length >= 1 and (.[0].text | test("vote"))' >/dev/null || fail "idea category"
get "/api/turns?project=$P&category=planning" | jq -e '.turns[0].text | test("landing page")' >/dev/null || fail "planning category"
get "/api/turns?project=$P&category=personal" | jq -e '.turns | length == 1' >/dev/null || fail "personal category"
get "/api/turns?project=$P&role=agent" | jq -e '[.turns[].role] | all(. != "user")' >/dev/null || fail "role=agent"
get "/api/turns?q=reputation" | jq -e '.turns | length >= 1' >/dev/null || fail "turn full-text"
TID=$(get "/api/turns?project=$P&category=personal" | jq -r '.turns[0].id')
curl -sS -f "${AUTH[@]}" -X PATCH "$B/api/turns/$TID" -H 'Content-Type: application/json' -d '{"category":"other"}' >/dev/null
post /webhooks/session "$T1" >/dev/null
get "/api/turns?project=$P&category=personal" | jq -e '.turns | length == 0' >/dev/null || fail "human relabel overwritten by re-ingest"
get "/api/turns/stats?project=$P" | jq -e '[.categories[].category] | index("idea") != null' >/dev/null || fail "turn stats"
pass "turns: labelled, deduplicated, searchable by category/role/text, human labels stick"

# ─── rules export and forgetting ─────────────────────────────────────────────
get "/api/rules?project=$P" >/dev/null
RULES=$(curl -sS -f "${AUTH[@]}" "$B/api/rules?project=$P")
printf '%s' "$RULES" | grep -q "Never edit playwright.config.ts" || fail "rules: $RULES"
printf '%s' "$RULES" | grep -q "watchtower:begin" || fail "rules block markers"
curl -sS -f "${AUTH[@]}" "$B/api/rules?project=$P&target=cursor" | head -3 | grep -q "alwaysApply: true" || fail "cursor rules"
pass "rules export (markdown and Cursor)"

F=$(curl -sS -f "${AUTH[@]}" -X DELETE "$B/api/sessions/claude:$P-turns")
printf '%s' "$F" | jq -e '.found == true and .turns == 6' >/dev/null || fail "forget: $F"
get "/api/turns?project=$P&q=reputation" | jq -e '.turns | length == 0' >/dev/null || fail "forgotten turns still searchable"
CODE=$(curl -s -o /dev/null -w '%{http_code}' "${AUTH[@]}" -X DELETE "$B/api/sessions/claude:$P-turns")
[ "$CODE" = "404" ] || fail "forget twice got $CODE"
pass "forget deletes a session, its turns and lessons only it produced"

# ─── board ───────────────────────────────────────────────────────────────────
HDRS=$(curl -sS -D - -o /dev/null "$B/board")
printf '%s' "$HDRS" | grep -qi "content-security-policy: default-src 'none'; script-src 'self'" || fail "board CSP"
curl -sS "$B/board/app.js" | grep -q "textContent" || fail "board js"
curl -sS "$B/board/app.js" | grep -q "innerHTML" && fail "board must not use innerHTML"
pass "board served with a strict CSP"

# ─── CLI: import, terminal sync, codex sync, export-rules --write ────────────
if [ -f "$ROOT/dist/cli.mjs" ]; then
  CLI=(node "$ROOT/dist/cli.mjs")
  TMPD=$(mktemp -d)
  export WATCHTOWER_URL="$B" XDG_STATE_HOME="$TMPD/state" XDG_CONFIG_HOME="$TMPD/config"
  "${CLI[@]}" import "$ROOT/test/fixtures/exports/claude-conversations.json" --project "$P" | grep -q "1 conversation(s), read as claude_ai" || fail "import claude.ai"
  "${CLI[@]}" import "$ROOT/test/fixtures/exports/chatgpt-conversations.json" --project "$P" >/dev/null || fail "import chatgpt"
  get "/api/turns?project=$P&category=idea&q=seat" | jq -e '.turns[0].source == "claude_ai"' >/dev/null || fail "imported idea not searchable"
  get "/api/turns?project=$P&q=son" | jq -e '[.turns[] | select(.source == "chatgpt")] | length >= 1' >/dev/null || fail "chatgpt turns"
  pass "CLI imports claude.ai and ChatGPT exports"

  mkdir -p "$TMPD/state/watchtower"
  NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  printf '%s\n' \
    "{\"ts\":\"$NOW\",\"shell\":\"zsh\",\"session\":\"it-$P\",\"term\":\"ghostty\",\"cwd\":\"/nonexistent/$P\",\"cmd\":\"make deploy-$P\",\"exit\":2,\"ms\":10}" \
    "{\"ts\":\"$NOW\",\"shell\":\"zsh\",\"session\":\"it-$P\",\"term\":\"ghostty\",\"cwd\":\"/nonexistent/$P\",\"cmd\":\"grep nothing here\",\"exit\":1,\"ms\":1}" \
    > "$TMPD/state/watchtower/terminal.jsonl"
  HOME="$TMPD/home" "${CLI[@]}" sync --only terminal | grep -q "terminal: 1 session" || fail "terminal sync"
  # The run id in the command is normalized to <n>, as any number is.
  get "/api/lessons?q=deploy" | jq -e '[.lessons[] | select(.title | test("^Exit code <n>: make deploy-itest"))] | length == 1' >/dev/null || fail "failed terminal command not a lesson"
  get "/api/lessons?q=grep" | jq -e '[.lessons[] | select(.title | test("grep nothing here"))] | length == 0' >/dev/null || fail "benign grep exit became a lesson"
  HOME="$TMPD/home" "${CLI[@]}" sync --only terminal | grep -q "terminal: 0 session" || fail "terminal sync not incremental"
  if get "/api/brief?project=$P" | grep -q "make deploy"; then fail "a project-less terminal lesson leaked into a project's brief"; fi
  pass "terminal capture: failed commands become lessons, benign exits do not, sync is incremental"

  mkdir -p "$TMPD/home/.codex/sessions/2026/11/20"
  sed "s/0f3a1111-2222-3333-4444-555555555555/$P/" "$ROOT/test/fixtures/codex/rollout-2026-11-20T10-00-00-abc.jsonl" > "$TMPD/home/.codex/sessions/2026/11/20/rollout-2026-11-20T10-00-00-$P.jsonl"
  HOME="$TMPD/home" "${CLI[@]}" sync --only codex --since 3650d | grep -q "codex: 1 session" || fail "codex sync"
  get "/api/sessions/codex:$P" | jq -e '.lessons | map(.lessons.title) | any(test("TS2305"))' >/dev/null || fail "codex tool error lesson"
  pass "CLI syncs Codex rollouts, with their failed tool calls"

  mkdir -p "$TMPD/repo" && printf '# Repo\n\nMine.\n' > "$TMPD/repo/CLAUDE.md"
  "${CLI[@]}" export-rules --project "$P" --write --dir "$TMPD/repo" >/dev/null
  grep -q "Mine." "$TMPD/repo/CLAUDE.md" && grep -q "Never edit playwright.config.ts" "$TMPD/repo/CLAUDE.md" || fail "export-rules --write"
  "${CLI[@]}" export-rules --project "$P" --write --dir "$TMPD/repo" >/dev/null
  [ "$(grep -c 'watchtower:begin' "$TMPD/repo/CLAUDE.md")" = "1" ] || fail "export-rules not idempotent"
  "${CLI[@]}" history reputation --project "$P" >/dev/null
  "${CLI[@]}" doctor | grep -q "server up, database reachable" || fail "doctor"
  pass "export-rules --write is idempotent and keeps hand-written text; history and doctor work"
  rm -rf "$TMPD"
else
  echo "skip - CLI tests (run npm run build first)"
fi

echo "all integration tests passed ($P)"
