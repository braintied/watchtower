#!/usr/bin/env bash
# Integration test against a running stack (docker compose up --build -d).
# Exercises ingest -> lessons -> recall -> brief -> MCP end to end, with a
# fresh project name per run so it never collides with real data.
#
#   WATCHTOWER_URL=http://localhost:5003 npm run test:db
set -euo pipefail
B="${WATCHTOWER_URL:-http://localhost:5003}"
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

echo "all integration tests passed ($P)"
