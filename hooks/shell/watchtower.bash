# Watchtower terminal capture for bash (4.4+). Works in any terminal:
# Ghostty, iTerm2, Terminal.app, kitty, WezTerm, Alacritty, VS Code, tmux.
#
#   source ~/.config/watchtower/shell/watchtower.bash   (watchtower install-shell does this)
#
# Each command is appended to a local spool with its directory, exit code
# and duration. Nothing leaves the machine until `watchtower sync` posts it
# to YOUR server. Output is never recorded. Commands starting with a space
# are skipped. WATCHTOWER_TERMINAL=0 turns it off.

[ -n "${WATCHTOWER_SHELL_LOADED:-}" ] && return
WATCHTOWER_SHELL_LOADED=1
: "${WATCHTOWER_SPOOL:=${XDG_STATE_HOME:-$HOME/.local/state}/watchtower/terminal.jsonl}"
_wt_session="${HOSTNAME:-host}-$$-$(date +%s)"
_wt_cmd=""
_wt_start=0
_wt_armed=0
_wt_histnum=$(HISTTIMEFORMAT='' builtin history 1 2>/dev/null | sed -E 's/^ *([0-9]+).*/\1/')

_wt_json() {
  local s=$1
  s=${s//\\/\\\\}; s=${s//\"/\\\"}; s=${s//$'\n'/\\n}; s=${s//$'\t'/\\t}; s=${s//$'\r'/}
  printf '%s' "$s"
}

_wt_debug() {
  # DEBUG fires for every simple command; record only the first one after a prompt.
  [ "$_wt_armed" = "1" ] || return
  _wt_armed=0
  [ "${WATCHTOWER_TERMINAL:-1}" = "0" ] && return
  local entry num line
  entry=$(HISTTIMEFORMAT='' builtin history 1)
  # "  123  cmd": the number, a marker column, a space, then the line as typed.
  num=$(printf '%s' "$entry" | sed -E 's/^ *([0-9]+).*/\1/')
  # Not added to history (ignorespace, ignoredups, HISTIGNORE): history 1
  # still shows the previous command. Do not record that one twice.
  [ "$num" = "${_wt_histnum:-}" ] && return
  _wt_histnum=$num
  line=$(printf '%s' "$entry" | sed -E 's/^ *[0-9]+[* ] //')
  case "$line" in " "*|"") return ;; esac
  _wt_cmd=${line:0:2000}
  _wt_start=${EPOCHREALTIME:-$(date +%s)}
}

_wt_prompt() {
  local exit_code=$?
  if [ -n "$_wt_cmd" ]; then
    local now=${EPOCHREALTIME:-$(date +%s)} ms
    ms=$(awk -v a="$_wt_start" -v b="$now" 'BEGIN { printf "%d", (b - a) * 1000 }')
    local dir
    dir=$(dirname "$WATCHTOWER_SPOOL")
    [ -d "$dir" ] || { mkdir -p "$dir" && chmod 700 "$dir"; }
    {
      printf '{"ts":"%s","shell":"bash","session":"%s","term":"' "$(date +%Y-%m-%dT%H:%M:%S%z)" "$_wt_session"
      _wt_json "${TERM_PROGRAM:-${TERM:-}}"
      printf '","cwd":"'; _wt_json "$PWD"
      printf '","cmd":"'; _wt_json "$_wt_cmd"
      printf '","exit":%d,"ms":%d}\n' "$exit_code" "$ms"
    } >> "$WATCHTOWER_SPOOL" 2>/dev/null
    chmod 600 "$WATCHTOWER_SPOOL" 2>/dev/null
    _wt_cmd=""
  fi
  _wt_armed=1
  return $exit_code
}

trap '_wt_debug' DEBUG
PROMPT_COMMAND="_wt_prompt${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
