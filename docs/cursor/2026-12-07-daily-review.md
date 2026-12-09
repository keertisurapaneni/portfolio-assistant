# Daily trading review

## Goal

Every weekday after the close, review the day's trading and look for bugs and improvements, so
problems like the November options losses get caught within a day, not weeks later.

## Approach

Runs locally (`auto-trader/scripts/daily-review/`) from a LaunchAgent at 4:45 PM ET:

1. `collect.ts` reads today's closed trades, IB fills, events, open positions, auto-tune
   decisions, config and a 30-day baseline from Supabase, plus live IB positions from the
   trader on localhost:3001. Read-only. Writes `out/<date>/data.json`.
2. `cursor-agent --mode ask` (read-only: no edits, no shell) reads the data, the fixes log and the
   IB/invariant rules, checks the code before calling anything a bug, and writes
   `out/<date>/report.md` using `prompt.md`. It gets yesterday's report so it doesn't repeat itself.
3. `run.sh` posts the report to Slack via an incoming webhook (`SLACK_DAILY_REVIEW_WEBHOOK_URL`
   in `auto-trader/.env`).

## Key decisions

- **Local, not a cloud automation** — owner's choice. The trade-off: no review on days the Mac is
  off at 4:45 PM; run `./run.sh YYYY-MM-DD` by hand to catch up.
- **Propose only.** The review never changes code, config or orders. Strategy changes go to the
  owner for approval. The existing auto-tune (rule-based config tweaks) still runs separately;
  the review reports what it changed.
- **Slack via webhook**, because the CLI agent has no Slack connection.

## Setup

- Sign in the CLI once (`cursor-agent login`), or set `CURSOR_API_KEY` in `auto-trader/.env`.
- Add `SLACK_DAILY_REVIEW_WEBHOOK_URL` to `auto-trader/.env`.
- Install the LaunchAgent (instructions in the plist).
