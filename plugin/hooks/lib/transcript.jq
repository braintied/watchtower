# Claude Code transcript (JSONL, one object per line, already parsed with
# `fromjson?` and slurped into an array) -> what Watchtower stores.
#
# Output: {message_count, raw_content, started_at, ended_at, tools_used,
#          files_touched}
#
# raw_content is `[role] text` lines:
#   [user] / [assistant]     conversation text
#   [tool:<Name>] <input>    the input of a tool call that FAILED
#                            (Bash: the command; editors: the file path)
#   [tool_error:<Name>] ...  the error that came back (first 1,500 chars)
#
# Only failed tool calls are kept, never successful tool output: an
# error is what the next session needs, a file dump is not. Set
# $errors to false (WATCHTOWER_CAPTURE_TOOL_ERRORS=0) to keep only
# conversation text, as before 9.0. The server redacts secrets from all
# of it before insert.
#
# Args: --argjson errors true|false  --argjson max 50000

def text_of:
  if type == "string" then .
  elif type == "array" then [ .[] | select(type == "object" and .type == "text") | .text ] | join("\n")
  else "" end;

def input_of:
  ( .command // .file_path // .path // .url // .pattern // .query // "" ) | tostring | .[0:300];

def head_tail($max):
  if length <= $max then .
  else .[0:10000] + "\n[…] (middle of transcript omitted)\n" + .[(length - ($max - 10040)):]
  end;

[ .[] | select(type == "object" and (.type == "user" or .type == "assistant")) ] as $entries
| ( [ $entries[] | select(.type == "assistant") | .message.content
      | if type == "array" then .[] else empty end
      | select(type == "object" and .type == "tool_use")
      | { key: (.id // ""), value: { name: (.name // "tool"), input: ((.input // {}) | input_of), file: ((.input // {}) | .file_path // .path // null) } } ]
    | from_entries ) as $calls
| [ $entries[]
    | (.message.content) as $c
    | if .type == "user" then
        ( if ($c | type) == "string" then
            ($c | if length > 0 then "[user] " + .[0:4000] else empty end)
          else
            ( ($c | text_of) | if length > 0 then "[user] " + .[0:4000] else empty end ),
            ( if $errors then
                $c[]? | select(type == "object" and .type == "tool_result" and .is_error == true)
                | ($calls[.tool_use_id // ""] // { name: "tool", input: "" }) as $call
                | ( if ($call.input | length) > 0 then "[tool:" + $call.name + "] " + $call.input else empty end ),
                  ( "[tool_error:" + $call.name + "] " + ((.content | text_of) | .[0:1500]) )
              else empty end )
          end )
      else
        ( ($c | text_of) | if length > 0 then "[assistant] " + .[0:4000] else empty end )
      end
  ] as $lines
| [ $entries[] | .timestamp | select(type == "string") ] as $ts
| [ $entries[] | .model | select(type == "string" and . != "" and . != "<synthetic>") ] as $models
| {
    message_count: ([ $lines[] | select(startswith("[user]") or startswith("[assistant]")) ] | length),
    raw_content: ($lines | join("\n") | head_tail($max)),
    model: ($models | last),
    started_at: ($ts | min),
    ended_at: ($ts | max),
    tools_used: ([ $calls[] | .name ] | unique),
    files_touched: ([ $calls[] | .file | select(type == "string") ] | unique | .[0:200])
  }
