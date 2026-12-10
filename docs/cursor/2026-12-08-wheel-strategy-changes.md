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
| 5 | Assigned shares ≤15% below IB basis: calls at/above basis (unchanged). >15% below and on the quality list: 25-delta call, basis ignored. >15% below and off the list: **sell the shares** (9:45–15:45 ET). | `ensureCoveredCallForAssignedShares`, `exitUnderwaterWheelShares` |

The universe lives in code, not `options_watchlist`: scalps, credit spreads, LEAPs and the dip
watcher read that table, and the weekly screener auto-promotes into it.

## Share-exit safety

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
