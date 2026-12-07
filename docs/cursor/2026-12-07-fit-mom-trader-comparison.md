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
- Not built yet: volume profile (POC/VAH/VAL).

## Her market-reading rules vs our own trades (follow-up, same day)

120 bracket day trades Jun 1 – Dec 7, tagged by the ORB gate event logged before each order:

| Entry type | n | Win | P&L | Median R |
|---|---|---|---|---|
| Inside ORB near the boundary (pre-breakout) | 35 | 69% | +$3,247 | +0.92 |
| Already outside the ORB / after noon | 73 | 63% | +$5,054 | +0.38 |
| Mid-range chop overridden by a VWAP reclaim | 14 | 43% | −$317 | −0.10 |

- **Wait for a 5-min close outside the ORB — not adopted.** Our pre-breakout entries are the
  best bucket; confirming later gives worse prices on exactly those trades.
- **Don't trade chop — adopted.** Removed the VWAP-reclaim override of the ORB chop gate;
  mid-range day-trade entries are now always skipped (`vwap_confluence` still bypasses the gate).
- **Flat VWAP = stay out — not adopted.** 32 recent trades with 5-min bars: 26 entered on a flat
  VWAP (30-min VWAP move < half a 5-min bar range) still won 62% for +$2,760. Sloping with the
  trade went 6/6 (+$1,099) — too few to act on; re-check when n ≥ 30.
- **Avoid lunch / afternoon — not adopted.** Entries after noon: 13 trades, 69%, +$1,265.

## Trade-offs / what to watch

- Bigger size means each stop-out costs ~$200 instead of ~$77; drawdown and streak
  multipliers still scale it down.
- A GTC child left live on a flat position would fire the next day; two cleanups cancel them.
- If the calendar feed is down the blackout is off (one warning in the log).
