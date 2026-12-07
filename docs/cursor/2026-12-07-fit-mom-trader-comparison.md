# Fit Mom Trader course vs our day trading — what we changed and why

**Date:** 2026-12-07
**Source:** ~7-hour course transcript (VWAP, volume profile, initial balance, liquidity sweeps, ORB, risk, prop firms).

## Goal

She reports $60K–100K/month; we are nowhere near that. Find out whether her strategies or her
risk rules would make us more money, and change only what the data supports.

## Where the gap actually comes from

| | Her | Us (Jun 1 – Dec 7, bracket day trades) |
|---|---|---|
| Instrument | Nasdaq futures, copied across 5–10 prop accounts | Stocks/ETFs, one IB paper account |
| Risk per trade | ~$200 per account (so $1–2K per idea) | Median $77 (flat ~$10K position) |
| Result | Self-reported payouts (sells coaching; not net of fees/blown accounts) | 122 trades, +$7,984, 62% win, avg win $159 / avg loss −$91 |

Our day-trade edge is real; the dollar gap is mostly **size** plus losses from bugs and retired
strategies (reconciliation-cover rows alone −$16,587).

## Changes shipped

1. **Fixed dollar risk per day trade** — `dayTradeRiskPerTrade` (default $200) and
   `dayTradeMaxPositionSize` (default $50K) in `shared/config-defaults.ts`. Quantity =
   risk ÷ |entry − stop|, capped by notional; regime/drawdown/streak multipliers still apply;
   no confidence upsizing. Influencer signals keep their flat sizing. With current stop clamps
   (0.8–1.5% stocks, ≤0.75% ETFs) this is ~$13K–25K per stock trade, ~2.6× today's risk.
   No DB column yet — defaults apply; set to 0 to restore flat sizing.
2. **News blackout** — no new day/swing entries from 5 min before to 15 min after a high-impact
   US release (60 min after press conferences / Fed speeches). Data: Forex Factory weekly feed
   (`lib/econ-calendar.ts`), cached hourly + on disk; fails open. Replaces the Finnhub
   calendar, which returns 403 for our key — the old "half size on FOMC/CPI days" never fired.
3. **Day-trade stops survive a missed EOD sweep** (found while validating #1). The Mac sleeps
   on battery, so the 3:55 PM sweep sometimes never runs; with DAY TIF the stop expired at
   4 PM and the position sat overnight unprotected — 12 of the last 50 day trades. TP/SL
   children are now GTC (entry stays DAY); the next-morning stale close cancels them first,
   and the orphan-bracket cleanup also runs after the 4:05 PM sweep.
   `caffeinate` can't be used: the managed Mac's security tooling (Kandji/Falcon) kills it.
   Keep the Mac plugged in, lid open, through 4:05 PM ET (or move the trader to an always-on
   machine) — GTC only means a stop exists overnight, not that we're flat.

## Evaluated and not built

- **Initial-balance failed auction + double liquidity sweep** (her "85%" A+ setup).
  `auto-trader/src/scripts/backtest-ib-failed-auction.ts`, 30 most-traded tickers, 60 days
  of 5-min bars, next-bar-open entry, stop beyond the wick, 0.02% slippage per side:
  - Plain failed auction: 934 trades, 27% win, −0.10R/trade. Does not work on stocks.
  - Her full rules (double sweep of pre-market/prior-day level + volume-spike bar, entries
    10:30–12:00, stop padded 10% of IB range, target IB midpoint): 127 trades, 47% win,
    +0.17R/trade, positive in both halves — but only +0.04R without the 3 best tickers.
  - Verdict: too thin and concentrated vs our existing day trades (~+0.5R/trade replayed).
    Re-run the script monthly; build only if it holds on a larger sample.
- **Day-trade scale-out** (replay of 44 recent day trades on their real bracket levels):
  full target 0.51R/trade; half at halfway + stop to break-even 0.61R; split without
  break-even 0.55R. The gain needs stop-modify logic we don't have, on a small sample — deferred.
- **Two-trades-a-day cap:** first trade of the day +$7,528 (n=69), second −$556 (n=29); a cap
  would have cut total P&L to $6,973. Not adopted.
- Not built yet: volume profile (POC/VAH/VAL), VWAP slope "chop" filter.

## Her market-reading rules vs our own trades (follow-up, same day — corrected)

90 bracket day trades Jun 17 – Dec 7 (ORB gate events only exist from Jun 17), tagged by the
ORB event logged before each order. R = P&L ÷ planned risk, capped to [−3, 5].

| Entry type | n | Win | P&L | Avg R | 1st half / 2nd half |
|---|---|---|---|---|---|
| Inside ORB near the boundary (pre-breakout) | 35 | 69% | +$3,247 | 1.24 | +$2,675 / +$572 |
| No ORB event, before noon (already outside ORB) | 28 | 68% | +$2,346 | 0.97 | +$124 / +$2,222 |
| After noon (gate off) | 13 | 69% | +$1,265 | 1.45 | +$769 / +$496 |
| Mid-range chop overridden by a VWAP reclaim | 14 | 43% | −$317 | 0.23 | +$268 / −$584 |

- **Don't trade chop — tried and reverted (#514 → revert).** The chop group's −$317 is NVDA −$300
  and SMH −$356 on Oct 6, both held overnight with no stop (the EOD-sleep bug fixed in #512).
  The other 12 trades made +$339. Not enough evidence to block these entries.
- **Wait for a 5-min close outside the ORB — not tested yet.** The bucket table can't answer it;
  it needs a replay that delays each pre-breakout entry to the confirming close.
- **Flat VWAP = stay out — inconclusive.** 32 recent trades with 5-min bars; the "flat" threshold
  put 26 of 32 in one bucket, so the split has no power.
- **Avoid afternoons — not supported** (13 trades, 69%, +$1,265).
- Pre-breakout entries are still the best bucket, but most of their P&L came in the first half.

## Scaling to the $1M paper account (same day, evening)

The edge is per-R; dollars come from size. 90 day trades Jun 17 – Dec 7: +92R (~15R/month,
every month positive), max drawdown 6.7R, worst losing streak 4, worst day −6.5R.

| Setting | Before | After | Where |
|---|---|---|---|
| Risk per day trade | $200 | $2,500 (0.25%) | `shared/config-defaults.ts` |
| Max day-trade position | $50K | $250K | `shared/config-defaults.ts` |
| Day-trade daily loss stop | $1,000 | $7,500 (3R) | `shared/config-defaults.ts` |
| `max_position_pct` (per-order check) | 5% | 25% | `auto_trader_config` row |
| `max_daily_deployment` (cumulative, never decremented) | $100K | $1.5M | `auto_trader_config` row |
| `max_total_allocation` | $550K | $1.3M | `auto_trader_config` row |

Unchanged on purpose: `max_sector_pct` 30% ($300K — stops two correlated tech day trades
stacking), the Kelly / VIX / drawdown / streak / win-rate risk multipliers, confidence ≥ 8.
IB: $1.01M net liq, $3.59M buying power; a 350-share (~$240K) SPY limit order was accepted.

Expected at the historical rate: ~15R × $2,500 ≈ $37K/month; plan for a ~13R (−$34K) drawdown.
ETFs hit the $250K cap first (0.75% stops), so they risk ~$1,900. Paper fills ignore market
impact, so results in less liquid names (RKLB, HOOD) will look better than real money would.

Side effects of raising `max_total_allocation`: the options wheel uses it as its capital budget
(its monthly loss cap = 5% of it) and dip buys cap a position at min(25% of PV, 10% of it) = $130K.

## Trade-offs / what to watch

- Bigger size means each stop-out costs ~$200 instead of ~$77; drawdown and streak
  multipliers still scale it down.
- A GTC child left live on a flat position would fire the next day; two cleanups cancel them.
- If the calendar feed is down the blackout is off (one warning in the log).
