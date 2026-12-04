# Swing confidence, stops and regime — Dec 4 2026

## Goal

Swing trades were losing (−$972 on 55 positions since Aug 17) and the scanner's confidence was
inverted: conf 7 made +$1.7k, conf 8+ lost −$3.0k at flat size. Make the logic coherent so that
confidence means "more likely to profit", and remove logic that isn't working.

## What the data showed (paper_trades, swing positions with T1/T2 tranches merged)

- **No bookkeeping bug.** The paired rows are the deliberate 50/50 T1/T2 split. Normal stop-outs
  fill at the stop (median slippage $3). Big losses beyond the stop were real overnight gaps,
  except UNH Nov 5–6 (IB stop non-fire, covered by the #503 backstop).
- **The swing prompt contradicted itself:** "stop 1.5–2× ATR", "Target 1 = 1–1.5× ATR" and
  "minimum 3:1 reward:risk" cannot all be true. The only way to emit a 3:1 idea is a tiny stop:
  median swing stop was 0.58 ATR. "More boxes checked = higher confidence", with "skewed R:R" as
  one of the boxes, ties high confidence to tight stops (corr −0.29).
- **The Aug 17 model swap** (llama-4-scout → gpt-oss-120b, gemini-2.0/1.5 → 2.5-flash) lines up
  with median stop 3.9% → 1.5%. Timing only — cause not proven.
- **Candle modifier:** +0.5 with `Math.round` stores an LLM 7 as an 8. On historical bars it
  touched ~6 swing positions with no consistent effect.
- **Stop width** (% of price) is the only feature whose direction held in both halves
  (May–Oct 15 and Oct 16–Dec): the tightest third did worst both times. Every other feature
  (confidence, R:R, extension, RSI, distance from high, ATR%) flipped between halves.
- **Regime:** swing longs with SPY > SMA50: n=45, +$3,822; SPY < SMA50: n=21, −$2,134 (at 0.6×
  size). Confounded with the Oct–Dec period, but it matches the standard "trade with the index
  trend" rule and mirrors the existing swing-short Gate A.
- **Widening stops** (1.5%, 1 ATR, 1.5 ATR floors, equal $ risk) was replayed on daily bars and
  lowered P&L in every variant. Not done.
- **Calibrated confidence gate:** walk-forward (each trade scored only on earlier trades),
  the gate would have *taken* −$3,436 and *skipped* +$1,847. The confidence/outcome relationship
  isn't stable enough yet. Built, but left in shadow mode.

## Changes

1. **Prompt (`_shared/prompts.ts`)** — confidence defined as odds of reaching T1 before the stop
   within 5 trading days relative to a typical setup; R:R explicitly not a reason for higher
   confidence; consistent risk rules (honest stop beyond invalidation, no tightening to qualify,
   T1 reachable in 5 days, ≥1.5:1 to T1 or HOLD); execution described as it really happens
   (50/50 T1/T2, fixed stop, 5-day max hold). Affects `trade-scanner` and `trading-signals`.
2. **No candle modifier on swing confidence** (`scheduler.ts`). Day trades unchanged.
3. **Swing stops < 0.8% are skipped, not widened** (6 such positions: 33% WR, −$534).
4. **No new swing longs while SPY < SMA50** (`SWING_LONG_REGIME_GATE=off` restores the old
   0.6×/0.4× sizing). Shorts already require SPY < SMA50, so the system now trades with the
   index trend in both directions.
5. **Idea log + labels + calibration (shadow).**
   - `swing_idea_log` gets every swing idea from the scanner (raw LLM confidence before the SPY
     regime adjustment, final confidence, model, levels, stop %, R:R, SPY regime, features).
   - 4:40 PM ET cron replays each idea's T1 bracket on completed daily bars (entry at scan price,
     levels shifted like the scheduler does, gap fills at the open, stop-first on ambiguous bars,
     exit after `swingMaxHoldDays`). Replay matched real trade win/loss 94% of the time.
   - Calibrated win probability = labeled win rate for confidence bucket × stop-width bucket,
     shrunk toward the confidence-level and overall rates (pseudo-count 10). Logged on every
     swing entry and stored in the "Order placed" event metadata (`swing_calibration`).
   - Gate (`SWING_CALIBRATED_CONF=on`): require p ≥ (1 + 0.1) / (1 + R to T1).

## How this relates to existing tracking

| Store | What it holds | Shown in app |
|-------|---------------|--------------|
| `swing_trade_metrics` | Daily funnel counts (signals → placed → filled) | System Learning → Raw Diagnostics |
| `paper_trades` | Taken trades; swing report computes regime/close-reason/quick-stop splits | Not rendered (SQL in [swing-trade-validation.md](../queries/swing-trade-validation.md)) |
| `trade_performance_log` | One row per closed trade, regime at entry/exit | No ([trade-performance-logging.md](../guides/trade-performance-logging.md)) |
| `swing_idea_log` | Every swing idea incl. untaken, confidence, stop %, R:R, model, replayed outcome | System Learning → **Swing confidence check** |

None of the older stores broke results down by confidence or recorded untaken ideas, which is
why the inverted confidence wasn't visible in the app.

The **Swing confidence check** section shows win rate and R by confidence bucket, stop width
(tight < 1.25%) and, for longs, SPY above/below its 50-day, with a filter for new-prompt ideas
vs past trades. Buckets and the win rule (R > 0) come from `shared/swing-calibration.ts`, the
same module the trader's calibration uses.

## Operating it

- One-time: `npx tsx src/scripts/backfill-swing-idea-log.ts` (seeds from swing positions since May).
- Check: `npx tsx src/scripts/swing-calibration-report.ts` — per-confidence win rates, by month,
  and a walk-forward verdict. Turn the gate on only when it reports the gate adds R with ≥100
  scored ideas.

## Not done / open

- Overnight gap risk on swings (true gaps, not stop failures) is unaddressed — candidates: avoid
  holding into earnings/known events (blackout exists, 3 days), smaller size into weekends.
- Whether the model swap caused the tight stops can now be measured from `swing_idea_log.model`.
- Trade Idea cards still show the raw scanner confidence; showing the calibrated win rate there
  is a follow-up once the calibration proves out.
