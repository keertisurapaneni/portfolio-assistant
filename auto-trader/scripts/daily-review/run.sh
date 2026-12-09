#!/bin/bash
# Daily trading review: collect data → read-only Cursor agent writes a report → Slack DM.
# Runs from the com.portfolio-assistant.daily-review LaunchAgent on weekdays after the close.
#
#   ./run.sh                # review today (ET); skips if today's report already exists
#   ./run.sh 2026-12-07     # review a specific day
#   FORCE=1 ./run.sh        # re-run even if a report exists
#
# Needs SLACK_DAILY_REVIEW_WEBHOOK_URL in auto-trader/.env (without it the report is only saved locally).

set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
AT_DIR="$(cd "$HERE/../.." && pwd)"
REPO_DIR="$(cd "$AT_DIR/.." && pwd)"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

set -a; source "$AT_DIR/.env"; set +a

DAY="${1:-$(TZ=America/New_York date +%F)}"
OUT="$HERE/out/$DAY"
mkdir -p "$OUT"

if [[ -s "$OUT/report.md" && -z "${FORCE:-}" ]]; then
  echo "[daily-review] $DAY already reviewed — $OUT/report.md"
  exit 0
fi

PREV="$(ls -d "$HERE"/out/*/ 2>/dev/null | grep -v "/$DAY/" | sort | tail -1 || true)"
PREV_REPORT="${PREV:+${PREV}report.md}"

cd "$AT_DIR"
npx tsx "$HERE/collect.ts" "$OUT/data.json" "$DAY"

PROMPT="$(sed -e "s|{{DATA_FILE}}|$OUT/data.json|" \
              -e "s|{{PREV_REPORT}}|${PREV_REPORT:-none}|" \
              -e "s|{{DATE}}|$DAY|" "$HERE/prompt.md")"

post_slack() {
  if [[ -z "${SLACK_DAILY_REVIEW_WEBHOOK_URL:-}" ]]; then
    echo "[daily-review] SLACK_DAILY_REVIEW_WEBHOOK_URL not set — not posted"
    return
  fi
  python3 -c 'import json,sys; print(json.dumps({"text": open(sys.argv[1]).read()[:39000]}))' "$1" \
    | curl -sS -f -X POST -H 'Content-Type: application/json' --data @- "$SLACK_DAILY_REVIEW_WEBHOOK_URL" > /dev/null
  echo "[daily-review] posted to Slack"
}

cd "$REPO_DIR"
if ! cursor-agent --print --mode ask --output-format text "$PROMPT" > "$OUT/report.md.tmp" 2> "$OUT/agent.err"; then
  printf '*Daily review — %s failed*\nThe review agent errored: %s\nData was collected: %s\n' \
    "$DAY" "$(tail -3 "$OUT/agent.err" "$OUT/report.md.tmp" 2>/dev/null | grep -v '^==>' | tr '\n' ' ')" "$OUT/data.json" > "$OUT/failed.md"
  echo "[daily-review] agent failed — see $OUT/agent.err"
  post_slack "$OUT/failed.md"
  exit 1
fi
mv "$OUT/report.md.tmp" "$OUT/report.md"
echo "[daily-review] report saved — $OUT/report.md"
post_slack "$OUT/report.md"
