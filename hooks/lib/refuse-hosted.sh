#!/usr/bin/env bash
# Refuse Braintied production hosts from the Apache capture client.
#
# This tree is code you run. It is not a login to Braintied's
# machines. Braintied's hosted indexer answers on ora-watchtower.fly.dev
# and on its stable names, watchtower.svc.braintied.com and
# watchtower-svc.braintied.com (where it lands when it leaves Fly).
# A stranger's session must never land on any of them.
#
# Returns 0 when the URL is ours (caller must skip the POST).
# Returns 1 when the URL is the caller's (localhost, their host).
watchtower_is_braintied_production() {
  _url=$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]')
  case "$_url" in
    *ora-watchtower.fly.dev*|*ora-watchtower.internal*|*watchtower.svc.braintied.com*|*watchtower-svc.braintied.com*)
      return 0
      ;;
  esac
  return 1
}
