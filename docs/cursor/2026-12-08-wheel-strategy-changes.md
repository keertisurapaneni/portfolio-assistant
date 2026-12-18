# Wheel strategy changes — Dec 8, 2026

## Why

90-day review (Sep 8 – Dec 8): closed puts/calls booked **+$6.7K**, but the eight assigned
names were **−$37.2K unrealized** (ORCL −$14.1K, NBIS −$11.2K, ADI −$6.9K, AMD −$4.6K).
Net, the wheel lost about $30K while day trades made +$7.0K and long-term +$3.4K.

Three structural causes, all verified in code:

1. **Ranking by yield.** `runOptionsScan` sorted qualifiers by annual yield, which ranks by
   implied volatility — NBIS, AMD, MP, SNOW, ORCL kept winning the slot.
2. **No assignment cap.** Every scan started from the full $1.3M budget
   (`max_total_allocation`) without subtracting open-put collateral or assigned shares. The only
   limit was 12 open puts. ORCL was assigned twice (300 shares).
3. **Blind loss breaker.** The monthly −5% breaker summed booked put/call P&L; assigned puts
   book $0, so share losses never counted.

## Decisions (owner-approved)

| # | Change | Where |
|---|--------|-------|
| 1 | Puts only on `WHEEL_PUT_UNIVERSE`: QQQ, SPY, RSP, SMH + NVDA, TSM, AVGO, META, GOOGL, ASML, BAC (Brandon) + stable large caps (AAPL, MSFT, AMZN, JPM, V, MA, COST, HD, JNJ, KO, UNH, XOM, ABBV, AMGN, GILD, VRTX, ADI, ORCL). Ranked index ETF → STABLE → GROWTH, then yield. | `lib/wheel-policy.ts`, `runOptionsScan` |
| 2 | Assigned shares (IB cost) + open-put collateral ≤ **30%** of `portfolio_value` ($1M); per name ≤ **5%** ($50K), broad index ETFs ≤ 10%. Ticket contracts are trimmed to fit, or the ticket is skipped. | `getWheelExposure`, `runOptionsScan` |
| 3 | Monthly breaker = booked put/call P&L (IB-backed via `ib_order_id` **or** `ib_close_order_id`) + unrealized on assigned shares. | `scheduler.ts` options scan block |
| 4 | Credit-only rolls (removed the ≤25%-of-premium debit allowance and the 3-debit-roll limit) for puts and calls. | `evaluateAndRollPut`, `evaluateAndRollCall` |
| 5 | ~~ Assigned shares ≤15% below IB basis: calls at/above basis (unchanged). >15% below and on the quality list: 25-delta call, basis ignored. >15% below and off the list: **sell the shares** (9:45–15:45 ET).~~ Replaced Dec 11, see below. | `ensureCoveredCallForAssignedShares` |

The universe lives in code, not `options_watchlist`: scalps, credit spreads, LEAPs and the dip
watcher read that table, and the weekly screener auto-promotes into it.

## Dec 11 update: confidence-based handling (owner-approved)

"Confident" = on `WHEEL_PUT_UNIVERSE` (the quality list); everything else is off-list.

| Case | Behavior | Where |
|------|----------|-------|
| Quality put going against us (stop condition, or 21-DTE deep loser) | Try a credit roll (max one attempt per position per hour). If none, **hold into assignment** — never buy back at a loss. The ≤3 DTE forced close is skipped. Logged once a day as `hold_for_assignment`. | `rollOrHoldForAssignment`, `runOptionsManageCycle` put loop |
| Off-list put | Unchanged: credit roll where the rules allow, otherwise buy back (stop, 21-DTE deep loser, ≤3 DTE). Never assigned on purpose. No new off-list puts are sold anyway. | same |
| Quality shares | Never sold. Covered calls only at or above IB cost basis, at any depth (the 25-delta below-basis call is gone). | `ensureCoveredCallForAssignedShares` |
| Off-list shares ≤15% below basis | Calls at or above basis. | same |
| Off-list shares >15% below basis | **Exit through a 25-delta call** (basis ignored); shares leave when called away. No market sale. | same |

`exitUnderwaterWheelShares` (market sale) was removed. Historical `wheel_shares_sold` rows
(NBIS, MP, Dec 8) stay and still show in the Options tab's "Shares sold" card.

### Dec 11 (later): quality re-check and dollar sector cap (owner-approved)

Prompted by a review against published wheel practice (assignment and below-cost holding only
make sense while the business case holds; correlated names are one exposure).

- **Daily re-check of held quality names** (`reviewHeldQualityNames`, weekdays from 9:45 ET):
  every quality name with wheel shares or an open put/call is graded with the scanner's own
  fundamentals check (D/F fails) and hard news red flags (SEC/DOJ, chapter 11/7, going concern,
  delisting, FDA rejection, restatement…; soft macro flags like "tariff" don't count). Results go
  to `wheel_quality_reviews`. **3 failed days in a row demote** the name to off-list handling
  (no new puts, losing puts bought back, shares >15% under exit via 25-delta call); **3 passes in
  a row restore** it. Missing data skips the day and never counts as a failure. ETFs aren't reviewed.
- **Dollar sector cap** (`WHEEL_MAX_PER_SECTOR_PCT` = 10% of account value): assigned shares at
  IB cost + open-put collateral per Finnhub industry. A new put is skipped or trimmed to fit.
  Broad index ETFs (SPY/QQQ/RSP) are exempt; SMH counts as Semiconductors. The old count-based
  limit (5 open puts per sector) stays. On Dec 11 semis were $159k (ADI, AMD, GFS), so no new
  semis puts until that falls below $100k.

## Share-exit safety (historical — market sale removed Dec 11)

- Off-list + >15% underwater only; IB avgCost is the basis.
- A held covered call blocks the exit; a working call is cancelled first and the sale waits until
  IB shows no option position and no open order on the ticker (no naked call).
- Sells exactly IB's share count.
- Recorded as a CLOSED `OPTIONS_PUT` row (`close_reason = 'wheel_shares_sold'`, `fill_price` =
  basis, `close_price` = sale) stamped with the pre-allocated sell order id **before** the order
  goes out, so the `ib_fills` trigger writes `ib_pnl` instead of creating a ghost. If the order
  times out, the stamped row stays so a late fill can attach to it (Dec 10). The next run marks
  it CANCELLED only when IB shows no working order, no fill in `ib_fills`, and still holds every
  share; the exit then retries.

## Applied to current holdings (Dec 8)

- NBIS (−54%) and MP (−21%) → sold by the next options cycle in the exit window (MP's unfilled
  $48C is cancelled first).
- ORCL (−32%, on list) → next call is 25-delta; the resting $145C is replaced by the 24h stale-call
  reprice.
- Unfilled puts that broke the rules were cancelled: VIK (off list), EW (off list), VRTX 2× $480
  ($96K, over the 5% cap). They had rested 6–15 days at stale limits.
- Exposure after: ~$294K of the $300K cap; ~$269K once NBIS/MP are sold.

## Trade-offs / open items

- The 5% single-name cap means one contract of META, MA, COST, ASML or VRTX (> $50K) can't be
  sold. Raising single-stock cap to ~7% would admit META/MA/VRTX.
- Unfilled put limit orders have no stale-cancel (calls do). A resting put fills exactly when the
  stock falls through it — candidate follow-up.
- QQQ/SPY long-dated put trial was not approved.

## Dec 18 — covered calls above cost are never stopped out

Owner decision: when a covered call goes deep in the money and its strike is at or above the
shares' cost basis, the bot rolls it up and out for a credit if the chain allows, otherwise it
holds and lets the shares be called away (posting one "holding" note per day). The 2× buy-back
stop now applies only to calls struck below cost (off-list exit calls) or with unknown basis.

Trigger: AMD $495C (basis $464.06) was bought back Dec 17 at $43.05 for −$2,662; assignment would
have booked ≈ +$4,739. Helper: `acceptsCallAway()` in `wheel-policy.ts` (test T).
