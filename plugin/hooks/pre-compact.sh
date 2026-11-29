#!/bin/bash
# PreCompact hook: plain stdout becomes guidance for the compaction
# summary. Keep the Watchtower lesson ids that came up, so recall still
# connects after compaction; the SessionStart hook (source=compact) then
# re-injects only the top few lessons.
cat >/dev/null
[ "${WATCHTOWER_RECALL:-1}" = "0" ] && exit 0
echo "In the summary, keep any Watchtower lesson ids ([wt:xxxxxxxx]) that came up in this session, and note for each whether it applied."
exit 0
