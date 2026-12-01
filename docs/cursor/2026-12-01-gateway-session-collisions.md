# IB Gateway session collisions (Dec 1 2026)

## Symptom
`reqContractDetails` returned error 200 ("No security definition") for every contract — even AAPL stock, even from a
fresh client — so the auto-trader could not place any option order (44→116 `rejected: code=200` entries, covered
calls and spreads). Alongside: repeated code 10197 "No market data during competing live session". The trader already
logs `8 consecutive code-200 rejections — gateway session likely degraded, forcing reconnect` (6 times in the log),
but that only reconnects the API socket; it cannot repair a bad Gateway session.

## What was validated
- `start.sh` decides "is a Gateway running?" with `ib_gateway_running()`, which required the listener's command line to
  contain `ibgateway|jts|tws`. A Gateway launched from the app runs as
  `.../IB Gateway 10.37-1.app/Contents/MacOS/JavaApplicationStub` — "IB Gateway" has a **space**, none of those match.
  So `start.sh` concluded nothing was running, skipped its stop step, and launched a **second** Gateway via IBC next to
  the first. `start.sh` printed `IB Gateway did not appear on port 4002 yet` on all four recent restarts.
- IBC log (`~/ibc/logs/ibc-*_Tuesday.txt`) at the 16:39 and 16:43 restarts: `Existing session detected` →
  `continue this one (scenario 3)`; later `Re-login is required` → `Existing session detected` → `scenario 4` →
  `Shutdown progress` → `Gateway finished`. Two logins on one paper account kicked each other; the IBC-launched ones
  shut themselves down, the manually launched one died at ~17:15 (cause not captured — stub launcher writes no IBC log).
- After removing every Gateway and letting the fixed `start.sh` start one (17:17) and then restarting the trader
  again (17:18): each time a single IBC Gateway, `Login attempt: 1` → `Login has completed` in ~3–7s, **no**
  `Existing session detected`, trader connected, AAPL/AMZN lookups resolved immediately. (launchd kills the whole job —
  trader + the Gateway it launched — on restart, then `start.sh` launches a fresh one.)

## Not proven
- That session collisions were *the* cause of the ~24h of code-200 failures starting Nov 30 14:22 (consistent with it:
  a restart at that time, `Existing session detected` entries on Nov 30, but the stub-vs-IBC process mix then isn't
  fully reconstructed). Watch for recurrence.
- That the old fixed `sleep 5` before `kill -KILL` actually truncated the Gateway's graceful logout (the log shows a
  ~12s "Shutdown progress"); the new wait-for-exit is a precaution, tested only on dummy processes.

## Changes (`auto-trader/start.sh`)
1. `ib_gateway_running()` also matches `ib gateway`, so an app-launched Gateway is recognised and replaced instead of
   duplicated.
2. `stop_ib_gateway()`: SIGTERM, wait up to `IB_GATEWAY_STOP_GRACE_SECONDS` (default 45) for the process to exit, SIGKILL
   only after that, then 5s for IB to release the session.

## Operating notes
- **Do not launch IB Gateway by hand while the auto-trader is running.** Restart the trader
  (`launchctl kickstart -k gui/$(id -u)/com.portfolio-assistant.auto-trader`) and let `start.sh` own the Gateway.
- Every trader restart relaunches the Gateway (deliberate, since May 26 — a reused Gateway once stopped processing
  bracket orders). Lookups/orders fail for the few seconds of login; after-hours restarts are free.
- Backlog (not built): a watchdog that probes a known contract (e.g. AAPL) every few minutes and, after N failures,
  restarts the Gateway through `start.sh`, replacing the socket-only "forcing reconnect" handler.
