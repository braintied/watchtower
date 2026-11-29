# Streaming pre-pass for transcript.jq: shrink each JSONL entry to what
# Watchtower can use, so slurping a transcript of hundreds of MB holds
# only kilobytes. Run with `jq -R -c -f transcript-line.jq`.
#
# Successful tool output is dropped here and never leaves this machine.

def clip($n): if type == "string" then .[0:$n] else "" end;
def text_of:
  if type == "string" then .
  elif type == "array" then [ .[] | select(type == "object" and .type == "text") | .text ] | join("\n")
  else "" end;

fromjson?
| select(type == "object" and (.type == "user" or .type == "assistant"))
| {
    type,
    timestamp,
    model: (if .type == "assistant" then (.message.model // null) else null end),
    message: {
      content: (
        .message.content
        | if type == "string" then clip(4000)
          elif type == "array" then
            map(
              select(type == "object")
              | if .type == "text" then { type, text: (.text | clip(4000)) }
                elif .type == "tool_use" then
                  { type, id, name,
                    input: ((.input // {}) | if type == "object" then
                      { command, file_path, path, url, pattern, query }
                      | with_entries(select(.value != null) | .value |= (tostring | .[0:300]))
                    else {} end) }
                elif .type == "tool_result" and .is_error == true then
                  { type, tool_use_id, is_error, content: (.content | text_of | clip(1500)) }
                else empty end
            )
          else "" end
      )
    }
  }
