# Production bug audit — options (Dec 10, 2026)

**Goal:** find and fix, as a system, the bugs that lose money or corrupt trade state, instead of patching individual trades.
**Scope so far:** options (wheel, credit/debit spreads, scalps). Day trades and swing trades come next.
**Method:** each strategy was audited read-only against the code and live IB and DB data. The fixes are then made by strategy, with tests, and shipped in one PR. Each shipped fix also gets a row in `discrepancy-fixes-log.md`.

Status key: **Done** = code written and tested locally, not deployed. **In progress** = a fix agent is editing. **Needs consent** = production DB change awaiting approval. **Deferred** = found, not fixed in this round.

---

## Cross-cutting

| # | Bug | Evidence | Fix | Status |
|---|-----|----------|-----|--------|
| X1 | No check compares IB option positions with the DB. Short options with no DB row (from partial buy-backs and double scalp sells) go unnoticed and get assigned into untracked stock. | IB is short JNJ 255P (Dec 11), NVDA 133P (Dec 11) and DOCU 72P (Dec 24) with no open row. | New `lib/option-position-reconciler.ts`, run every 15 min from 10:00 to 3:45 ET. It buys back IB shorts that no open row accounts for, after the mismatch shows on 2 runs ≥10 min apart and no orders are working on that ticker. It needs a valid quote, records the trade before placing the order, and cancels and retries if the order doesn't fill. Long-side mismatches get an alert only. | Done (test: flags exactly the 3 above) |
| X2 | The `ib_fills` trigger closes a whole row on the first partial close fill and leaves `pnl` stale. | JNJ was closed after 1 of 2 contracts were bought back. `pnl` disagrees with `ib_pnl` on PANW (wrong sign), HD, AAPL and META. | Migration `20261210000001_ib_fill_trigger_partial_close_guard.sql`: the close branch requires filled qty ≥ contracts (spreads excluded) and sets `pnl` = IB's realized P&L. A backtest of 41 December closes: 38 unchanged, and the only 2 that differ are JNJ and DOCU. | Applied Dec 10 |
| X3 | The trigger is attached twice (`sync_ib_fill_trigger` + `trg_sync_ib_fill_paper`), so every fill runs it twice. | Seen in `pg_trigger`. | The same migration drops `trg_sync_ib_fill_paper`. | Applied Dec 10 |
| X4 | `requestPositions()` dropped the option right, strike and expiry, so nothing could match options position by position. | — | `PositionData` gains `right`/`strike`/`expiry` for OPT positions. `placeOptionsOrder` accepts `preAllocatedOrderId`, so `ib_close_order_id` can be stamped before the fill arrives. | Done |
| X5 | The Finnhub earnings lookup without `from`/`to` always returns `[]`, so the earnings gates never block. | MU (Dec 17) and NKE (Dec 16) appear only when a date range is passed. | Pass a date window, and fail closed on errors. Spreads: `getUpcomingEarnings()` with a window of today → target DTE + 7 days (52 days; it was 45). | Done |
| X6 | Order IDs are reused after a restart: the counter is shared with market-data request ids, and IB's nextValidId only tracks real orders, so it can fall below ids already used. Fills and rows are matched by order id. | #301602 was issued twice on Dec 8 (QQQ and IWM sells). | `ib-connection.ts`: the counter is floored at the highest order id recorded in `ib_fills` / `paper_trades`. | Done |
| X7 | No market-holiday calendar: weekday crons run on NYSE holidays, and the wheel scanner could queue GTC orders priced off stale data. | Dec 25 is a Friday. | `market-calendar.ts` adds `isMarketHoliday` (2026–2027). Every weekday cron goes through `tradingDayCron`, which skips holidays, and `isMarketHoursET` is holiday-aware. | Done |
| X8 | Stock day trades ignore early closes: entry cutoff 3:30, EOD close 3:55, sweep 4:05. | Dec 24 closes at 1 PM. | Entry cutoff = close − 30 min, and the EOD close and sweep run at 12:55 and 1:05 PM on early-close days. | Done |
| X9 | The stock-strategy auto-tuner reads stale `pnl`. | In the last 45 days, 11 of 31 day trades are off by more than $5 and 6 have the wrong sign (about $1.5K gap). | Stock tuning: corrected the same day. `ib_pnl` double-counts long-term parent/child rows and is account-level FIFO for stocks, so stock tuning uses `pnl` and excludes ghost rows; options use `ib_pnl ?? pnl`, with 0 when `pnl` is null. | Done (corrected) |
| X10 | The reconciler's buy-back retried at the same stale ask (delayed paper quotes). | DOCU at $0.97 didn't fill. | Each unfilled retry raises the limit by 5% of the ask (≥ $0.05), capped at about +25%. | Done |

## Wheel (cash-secured puts and covered calls)

| # | Bug | Evidence | Fix | Status |
|---|-----|----------|-----|--------|
| W1 | The fill trigger overwrites the covered-call share basis in `fill_price` with the option fill, so a call-away books huge phantom profit. | SNOW 335C basis went from $291.51 to $8.30. About $240K of phantom profit across 6 calls would disable the loss breaker. | Store the basis in `metadata.share_basis`, falling back to IB's average cost. | Done |
| W2 | A pending buy-to-close order freezes the stop, the ≤3-day close and assignment checks until expiry, and is never repriced. | AVGO 325P is in the money, stuck behind an unfilled $8.10 buy-back (#302363). | Pending buy-backs expire after 30 min, and the stop still runs while one is pending. | Done |
| W3 | The ≤3-day forced close falls through to assignment handling and sells a "covered" call with no shares. | Found in code. | `continue` after the forced close. Covered calls require IB to hold the shares. | Done |
| W4 | Expiry is settled around 9:30 AM ET on expiry day (DTE is computed in UTC) using the opening quote. | `closed_at` timestamps of 13:30–14:40 UTC on expiry dates. | Compute DTE on the ET date, and settle only after 4:15 PM ET. | Done |
| W5 | When the Yahoo SPY fetch fails, the scanner silently assumes bull mode. | The AMZN 235P sold Dec 9 while SPY was below its 200-day average. | Missing SPY data aborts the scan. | Done |
| W6 | The UI "options scan" button places orders with no daily cap, no loss breaker and no market-hours check. | Found in code. | Shared gates in `scheduler.ts` (`countOptionsPutsOpenedToday`, `getOptionsMonthlyLoss`). Outside the gates the button only shows results. | Done |
| W7 | The monthly loss breaker sums stale `pnl`. | December is off by about $2.3K. | The breaker uses `ib_pnl ?? pnl`. The auto-tuner (Rule G, edge function `auto-tune-strategy-config`) now uses `ib_pnl ?? pnl` and ignores the reconciler's buy-back rows. | Done |
| W8 | Bear mode targets 21 DTE while the "close winners at ≤21 days" rule closes them on their first flat mark. Bear-mode sizing only halves the capital check. | Found in code. | The winner rule requires ≥25% profit. Bear mode scales the contract count. | Done |
| W9 | A failed roll writes a FILLED row that IB doesn't hold. | Found in code. | A failed roll is recorded as CANCELLED. | Done |
| W10 | When a wheel stock exit times out but fills late, its P&L is lost (the row is marked CANCELLED). | Suspected. | On timeout the row stays pending and the fill closes it. | Done |
| W11 | The `options_scan_results` upsert sends `bear_mode`, a column that doesn't exist, so no scan result has ever saved. | 42703 errors, silently ignored. | Drop the field from the upsert. | Done |
| W12 | The liquidity gate divides by mid − $0.05, which inflates the spread % on cheap contracts. | KO showed 371%. | Fix the math. | Done |

## Spreads (bull put, bear call, bear put)

| # | Bug | Evidence | Fix | Status |
|---|-----|----------|-----|--------|
| S1 | Spread width was `long − short`, which is negative for bear calls, so the stop math was inverted. | AMZN bear call: −$1,251. | `Math.abs(short − long)`. | Shipped (#527) |
| S2 | With IB disconnected, the close path still marks rows CLOSED in the DB. | Found in code. | Without an IB order, the row is not closed. | Done |
| S3 | The spread manager ran at 4:00 and 4:30 PM, after the close. | Cron `0,30 10-16`. | Cron `0,30 10-15`, so the last run is 3:30 PM. | Done |
| S4 | DTE is computed in UTC, and expired spreads were settled before expiry. | Found in code. | ET-based DTE, settled only after expiry. | Done |
| S5 | The bear put 3-DTE backstop didn't place a real order, and its stops acted on invalid quotes. | Found in code. | Real orders, and only on a valid bid/ask. | Done |
| S6 | BAG (combo) fills were counted as leg fills. | Found in code. | Exclude BAG fills. | Done |
| S7 | The bear put debit was priced wrong. | Found in code. | Debit = long ask − short bid. | Done |
| S8 | A single contract that exceeds the risk cap is still placed. | Found in code. | Skip the trade. | Done |
| S9 | Cancel and re-place happen in the same pass, and DB write errors are unchecked. | Found in code. | Separate passes, and check write errors. | Done |

## Scalps (OPTIONS_SCALP, SPY basketball)

| # | Bug | Evidence | Fix | Status |
|---|-----|----------|-----|--------|
| C1 | The manager, the 3:30 basketball close and the 3:45 EOD sweep close the same row concurrently and oversell. | Dec 9: NVDA 133P, 2 held, 3 sold. IB is now short 1. | Per-trade lock plus DB claim, and sells capped at what IB holds. The manager skips runs from 3:25 PM on. | Done |
| C2 | The close path marks CLOSED or PARTIAL even when the sell timed out, and never stamps `ib_close_order_id`. | SMH and PLTR were marked CLOSED before IB filled them (one fill came 49 min later). | Stamp the order id first, leave the status alone on timeout, and cancel/replace at EOD until IB is flat. | Done |
| C3 | Every scalp sell creates a ghost `DAY_TRADE` row, and the ghosts block real day trades through `same_day_reentry`. | 27 ghost rows since Dec 8. SPY and QQQ day trades were blocked today. | Comes from C2 (stamping `ib_close_order_id`). | Done |
| C4 | On expiry day, null greeks write off OTM contracts with no sell, while ITM contracts are sold at a stale intrinsic value. | 17 historical write-offs with no sell. | Always send a marketable sell while IB holds the contract. | Done |
| C5 | Partial exits assume 2 contracts, so a 1-contract basketball trade becomes a naked short. | Found in code. | Default to `option_contracts`, no partials below 2 contracts, never sell more than IB holds. | Done |
| C6 | No handling for early-close days. Dec 24 closes at 1:00 PM. | Found in code. | New `lib/market-calendar.ts`, plus earlier cutoffs and sweeps on those days. | Done |
| C7 | The daily cap of 5 doesn't count open trades (the `.neq` filter drops NULL `close_reason`). | 7 entries Dec 8 and 6 on Dec 9. | Fix the filter and exclude ghost rows. | Done |
| C8 | A partial or late entry fill leaves an untracked long option (the `.maybeSingle()` lookup errors whenever 2 fill rows exist). | Data shape confirmed. | Sum the execution rows, and insert a row with the actual quantity. | Done |
| C9 | "0DTE" scalps silently resolve to next-day contracts (the expiry offset fallback). | TQQQ and SMH on Dec 8. | Scalps require an exact expiry match. | Done |
| C10 | AMD scalps can't be closed: there are two option classes and no conId is stored. | Found in code. | Store the conId at entry and close by conId. | Done |
| C11 | Exit thresholds use mid − $0.05 or the model price. | IWM: the "−50%" stop fired at −33%. | Raw mid for thresholds, a real bid/ask required, sell limits off the bid. | Done |
| C12 | `reconcile-executions.ts` recomputes option P&L with no ×100. | Found in code. | Options math, or skip option rows. | Done |
| C13 | The ORB scan never fires in winter (13:30 UTC is hardcoded as 9:30 ET). | The log never shows a valid ORB. | DST-correct ET times. | Done |
| C14 | The basketball daily cap counts every 0DTE scalp. | 29 "Daily cap reached" lines today. | Count only basketball rows. | Done |

### Spread fixes: known limitations
- Within 7 DTE, a stale close is cancelled on one cycle and replaced on the next, so for up to 30 minutes at a time no close is working. This is deliberate: the old same-pass cancel and re-place could double-close if the cancel hadn't taken effect. Possible follow-up: confirm the cancel through `orderStatus`, then re-place in the same pass.
- The bear put debit uses the ATM bid minus the OTM ask (a lower bound on the real long ask minus short bid), so the limit may sit unfilled but never overpays. Follow-up: add the ATM ask and OTM bid to `SpreadStrikeResult` in `options-chain.ts`.
- After expiry, a bear put that expired between its strikes is left open with an alert for a human, because the stock delivered depends on IB's exercise.
- The stale-order guards are in memory and reset on a restart.
- Not yet audited for combo (BAG) rows: `reconcile-executions.ts:483` and the `ib_fills` reads in `scheduler.ts` (~943–1564).

### Wheel fixes: extra finding and behavior changes
- Also found: the put loop loaded covered calls too and booked them `expired_worthless` at expiry before the call-away check ran. Fixed (the put loop skips calls).
- Behavior changes: every pending buy-back is cancelled and re-priced on the first cycle after restart; expiry-day puts are managed until 4:15 PM ET; the UI scan places nothing outside market hours; in bear mode, a ticket halved below 1 contract is skipped (needs a decision).
- Fails safe for now: any short option on a ticker blocks a new covered call, including a credit-spread leg. It can be narrowed to short calls now that IB positions report put/call.

### Scalp fixes: decisions and notes (user-approved Dec 10)
- A partial sells half the contracts, rounded down; none under 2 contracts.
- Sells are priced at the bid; scalp close orders are always DAY, with cancel-and-replace at EOD until IB is flat and a CRITICAL alert if anything is still held.
- The basketball 3:30 close only touches basketball rows; other 0DTE scalps close in the 3:45 sweep.
- Early-close days (`market-calendar.ts`: 2026-11-27, 2026-12-24, 2027-11-26): the closes run at 12:30 and 12:45 PM, and entries are cut off earlier.
- Exact expiry for scalps: a weekly is skipped when its Friday isn't listed (holiday weeks), rather than silently trading a later expiry.
- The trigger migration also treats `metadata.close_order_ids` as known close orders (scalp partials re-stamp `ib_close_order_id`).
- Market holidays and the stock day-trade early close are handled (X7, X8).

## Stock trades (day, swing, long-term) — audited Dec 10, fixed Dec 11

| # | Bug | Evidence | Fix | Status |
|---|-----|----------|-----|--------|
| T1 | Max-hold, long-term auto-sell, capital-pressure and stale day-trade exits close the whole IB position once per tranche row. | BILL Dec 1: two tranches each bought 242 → untracked +242 long. PENG would flip to +88 on Dec 14. | `closeStockRows()`: each row closes its own quantity, after `planTickerExit` confirms the ticker's open rows match IB (wheel tickers may hold extra longs). Mismatch → no order, CRITICAL alert. Brackets cancelled, then re-checked against fresh IB state. | Done |
| T2 | No stock quantity reconciler; untracked IB stock only logged a warning at startup. | BILL +242 with no row and no stop. PENG rows −176 vs IB −88. | `reconcileStockQuantities()` every 15 min: untracked stock is closed (CRITICAL alert, 2-run confirmation, tracking row first, `orphan_stock_closed`); mismatches alert and block exits and entries. | Done |
| T3 | Day trades open on tickers held by other strategies (wheel shares are option rows, which `excludeOptions` skips). | NFLX day trade netted against wheel shares. | Entry blocklist in `hasActiveTrade(…, { excludeOptions })`: wheel tickers, mismatched and untracked tickers. | Done |
| T4 | The 3:55 sweep's `.maybeSingle()` on `ib_fills` errors whenever 2+ fill rows exist, so filled entries were cancelled as never-filled; it also set an invalid `OPEN` status and closed the target qty after a partial fill. | Data shape: every fill writes 2+ rows. | Sum execution rows (ticker- and date-scoped), status FILLED, close the filled qty. | Done |
| T5 | `requestPositions` / `requestOpenOrders` resolve a partial list on timeout, and overlapping requests share one IB event stream (a later caller gets cut off by the earlier positionEnd). | MDB, SMH, DELL closed at a quote with no fill. | Overlapping callers share one request; timeouts reject. Bracket ack refresh uses the shared request. | Done |
| T6 | Day-trade and influencer loss gates count only CLOSED (not STOPPED / TARGET_HIT) and fail open on query errors. | Found in code. | All closed statuses, ghost rows excluded, fail closed for the cycle. | Done |
| T7 | `placeMarketOrder` has no regular-hours guard. | Invariant 2. | Refuses outside the regular session and on holidays. | Done |
| T8 | Profit-take trims don't reduce the parent row's quantity; the final close books P&L on shares already sold. | ASML / FAST / PGR / GE (~$4K overstated). | Trims size from the row, reduce its quantity, keep `metadata.original_quantity`. | Done (no LT rows open today, so no data patch) |
| T9 | Loss-cut tiers reset daily and size from the whole IB position; partial cuts leave brackets sized for the full position. | AMAT cut 3 times (−$10.8K). | Tiers fire once per position (`metadata.loss_cut_tiers` + events since the position opened), sized from the row; brackets resized via `resizeOrder` before a partial sell (no sell if the resize fails). | Done |
| T10 | `countTradingDaysSince` holiday list ends in 2026; volume gate hardcodes UTC−4. | Found in code. | Use `market-calendar.ts`. | Done |
| T11 | Fill lookups match by order id only (`getFillPriceByOrderId`, `cancelOrphanedBracketOrders`, trigger sections 1–3/5), so reused ids can attach fills to the wrong trade. | #301602 issued twice. | Order-id floor shipped in #530 prevents new reuse. Ticker/date scoping of the remaining lookups and the trigger: open. | Open |
| T12 | Swing pending rows promoted to FILLED on any position in the ticker; stop backstop handles longs only; external market-order signals can orphan on timeout; EOD reconcile overwrites per execution; bracket closes never write `ib_pnl`. | Found in code. | — | Open |

## Deferred / next rounds

- A daily data sanity check (IB vs DB positions, P&L and ghost rows) with Slack alerts.
- Run the `*.test.ts` files in CI.
- A buy-back stop for short puts, and an ask-first option for the underwater rule (proposed, not approved).
- PENG: one of the two −88 rows has no IB shares behind it (its buy-back has no fill record). Exits and entries on PENG are blocked until the stale row is corrected (fix its status/P&L, never delete).
- `softCloseDayTrades` stays unwired (user decision Dec 10); the invariants now say so.
- `options-chain.ts` returns mid − $0.05 as `mid` for every consumer, which biases wheel and spread profit-take and stop marks. The fix is to expose the raw mid and let callers choose; it changes pricing for wheel and spreads, so it goes in its own reviewed change.
- Near-expiry spread closes: confirm the cancel, then re-place in the same pass.

## Ship checklist

1. All fix agents report, and their changes are reviewed.
2. `npx tsc --noEmit` and all `src/lib/*.test.ts` pass, and the app build passes.
3. Add rows to `discrepancy-fixes-log.md` in the same commit.
4. PR, then squash merge.
5. With consent, apply migration `20261210000001` to production.
6. Rebuild and restart the auto-trader outside 3:45–4:40 PM ET with no order awaiting fill, then verify the startup log and the first reconciler run.
