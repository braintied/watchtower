# Watchtower terminal capture for zsh. Works in any terminal: Ghostty,
# iTerm2, Terminal.app, kitty, WezTerm, Alacritty, VS Code, tmux.
#
#   source ~/.config/watchtower/shell/watchtower.zsh   (watchtower install-shell does this)
#
# Each command you run is appended to a local spool file with its working
# directory, exit code and duration. Nothing is sent anywhere until
# `watchtower sync` posts it to YOUR server, which redacts secrets.
# Output is never recorded. A command that starts with a space is skipped,
# like HIST_IGNORE_SPACE. WATCHTOWER_TERMINAL=0 turns it off.

[[ -n "${WATCHTOWER_SHELL_LOADED:-}" ]] && return
WATCHTOWER_SHELL_LOADED=1
: "${WATCHTOWER_SPOOL:=${XDG_STATE_HOME:-$HOME/.local/state}/watchtower/terminal.jsonl}"
typeset -g _wt_cmd="" _wt_start=0 _wt_session="${HOST:-host}-$$-${EPOCHSECONDS:-$(date +%s)}"
zmodload zsh/datetime 2>/dev/null

_wt_json() {
  local s=$1
  s=${s//\\/\\\\}; s=${s//\"/\\\"}; s=${s//$'\n'/\\n}; s=${s//$'\t'/\\t}; s=${s//$'\r'/}
  print -rn -- "$s"
}

_wt_preexec() {
  [[ "${WATCHTOWER_TERMINAL:-1}" == "0" ]] && return
  [[ "$1" == " "* ]] && return
  _wt_cmd=${1[1,2000]}
  _wt_start=$EPOCHREALTIME
}

_wt_precmd() {
  local exit_code=$?
  [[ -z "$_wt_cmd" ]] && return
  local cmd=$_wt_cmd ms=$(( (EPOCHREALTIME - _wt_start) * 1000 ))
  _wt_cmd=""
  local dir=${WATCHTOWER_SPOOL:h}
  [[ -d "$dir" ]] || { mkdir -p "$dir" && chmod 700 "$dir"; }
  {
    print -rn -- '{"ts":"'"$(strftime '%Y-%m-%dT%H:%M:%S%z' $EPOCHSECONDS)"'","shell":"zsh","session":"'"$_wt_session"'","term":"'
    _wt_json "${TERM_PROGRAM:-${TERM:-}}"
    print -rn -- '","cwd":"'; _wt_json "$PWD"
    print -rn -- '","cmd":"'; _wt_json "$cmd"
    print -r -- '","exit":'"$exit_code"',"ms":'"${ms%.*}"'}'
  } >>| "$WATCHTOWER_SPOOL" 2>/dev/null
  chmod 600 "$WATCHTOWER_SPOOL" 2>/dev/null
}

autoload -Uz add-zsh-hook
add-zsh-hook preexec _wt_preexec
add-zsh-hook precmd _wt_precmd
