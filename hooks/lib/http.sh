#!/usr/bin/env bash
# One place for how hooks talk to the Watchtower server.
#
# watchtower_base_url   -> scheme://host:port of the server, derived from
#                          WATCHTOWER_URL, else WATCHTOWER_SESSION_WEBHOOK_URL
# watchtower_curl ARGS  -> curl with the bearer token (WATCHTOWER_API_TOKEN)
#                          when one is set. Never prints the token.

watchtower_base_url() {
  if [ -n "${WATCHTOWER_URL:-}" ]; then
    printf '%s\n' "${WATCHTOWER_URL%/}"
    return 0
  fi
  _u="${WATCHTOWER_SESSION_WEBHOOK_URL:-http://localhost:5003/webhooks/session}"
  printf '%s\n' "${_u%%/webhooks/*}"
}

watchtower_curl() {
  if [ -n "${WATCHTOWER_API_TOKEN:-}" ]; then
    curl -sS -H "Authorization: Bearer ${WATCHTOWER_API_TOKEN}" "$@"
  else
    curl -sS "$@"
  fi
}
