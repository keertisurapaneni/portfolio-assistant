# Vertical spread leg inversion — root cause, fix (#506), and follow-up (2026-11-30)

Folded from `HANDOFF-spread-inversion.md` (written in another workspace), with the claims
re-verified against code/DB on 2026-11-30. Corrections to the original handoff are marked **[corrected]**.

## What happened
- **PLTR −$4,095.60 (realized, expired 2026-10-02):** a bull put credit spread (short 175P / long 130P,
  ~$1.89 credit expected) filled as the exact inverse — long 175 @ $10.95, short 130 @ $0.72, a $4,092
  *debit*. Both legs expired worthless. Seven other spreads carry `expired_inverted_spread`; they net
  +$9,350 only because an inverted trade is the opposite strategy and some happened to win.
- **AMAT −$10,803.59 (2026-11-19 → 11-30):** NOT three bad trades — one 100-share assigned lot (460P sold
  Oct 8 for $14, assigned Nov 13, basis $446.01) adopted as three `LONG_TERM` rows by the position-sync
  loop and stopped out in tranches (50 @ 343.98, 25 @ 337.32, 25 @ 326.65). Nothing owns the outcome of
  an assignment (no wheel/covered-call/plan) — see backlog.
- Account is the IB **paper** account DUP876374. Through 2026-11-16 it was +$38,182.52 realized; the AMAT
  cuts land after the Aug19–Nov16 statement, which is why a read of that statement alone is misleading.

## Root cause
IB multiplies a BAG's **parent action into every combo leg**: parent BUY → legs execute as written;
parent SELL → every leg is reversed. `placeVerticalSpreadOrder` built fixed legs (`SELL sellStrike`,
`BUY buyStrike`) and derived the parent as `params.action === 'BUY' ? BUY : SELL`; `action` was optional,
so the credit-spread entry (which omitted it) was submitted as a SELL combo → legs reversed.
Evidence: many credit entries filled as long-high/short-low (e.g. NBIS 230/170: SLD 9.8 @170, BOT 36.2 @230;
PLTR above). Every filled BULL_PUT entry since Jun 10 (8/8) was inverted.

**Evidence caveat [corrected]:** the "parent SELL reverses legs" half is strongly supported by those fills.
The "parent BUY executes as written" half is **inferred, not observed**: the bear-put scanner has never
placed a trade (no row anywhere carries its `BEAR_PUT: buy …` note; the 4 `BEAR_PUT` rows are June credit
inversions relabeled by hand, dated before the scanner existed), and no credit-spread row has a
code-placed close order. The handoff's "AMAT bear put proof fill" is the AMAT 570/420 *credit-scanner*
row (long 570 / short 420 after reversal) — the same SELL-reverses evidence, not independent BUY proof.
That is why bear-put auto-entry is paused (below) until one order is verified at IB.

### Do not re-chase
Sequential `conId` resolution was added earlier for this symptom ("concurrent resolution … linked to
leg inversions"). That was the wrong cause: the function already validates resolved strike == requested
strike and throws on mismatch. The inversion was always the defaulted parent action.

## Fix shipped — PR #506 (`e07fe41`)
- Parent action is **always BUY**; legs say exactly what is wanted. Single signed `netPrice`
  (positive = we pay, negative = we are paid). `shortStrike`/`longStrike` describe the *open* position;
  `intent: 'open' | 'close'` decides which leg is sold.
- The old geometry gate demanded `sellStrike > buyStrike` for every put (bull-put geometry), so it would
  have rejected every bear-put order. Replaced by an invariant that holds: geometry must agree with the
  sign of the price (`planVertical().expectDebit` vs `netPrice > 0`).
- Both close paths used to reverse their legs; for credit spreads that *cancelled* the entry bug (the close
  only worked because the open was inverted). Entry and both closes changed together.
- `vertical-geometry.ts` (+ test, 20 assertions incl. open/close round-trip across bull put, bear put,
  bear call, bull call). Re-verified 2026-11-30: tests pass, `tsc` clean, service running the new build.
- Price-sign convention rests on the PLTR fill itself (old code sent lmtPrice −18.94 on a SELL combo and
  paid a $10.23 debit, i.e. IB reads the limit signed from the order action's perspective).

## This PR (follow-up): bear-put auto-entry paused
`runBearPutScan(true)` is cron'd 10:35 AM ET Mon–Fri. #506 lifted the gate that had made it inert, and the
new order path has not been exercised against IB. `BEAR_PUT_AUTO_ENTRY` must be `on` for it to place
orders; scanning/candidate logging continue and a paused-candidates event is written. The credit-spread
pause (`CREDIT_SPREAD_AUTO_ENTRY`, PR #504) is unchanged. To re-enable either: verify one order at IB
first — recommended: standalone script, unfillable limit, read the resting order's legs/price back from
IB, cancel (no fill, no position).

## Backlog re-checked
1. ~~"Seven orphaned short option legs in IB"~~ **[corrected — not orphans]** ADI −2, ISRG −1, PANW −1, DOCU −2,
   AMZN −2, JNJ −2, AVGO −1 map one-for-one (ticker + contract count + avg cost ≈ premium×100) to open
   `OPTIONS_PUT` wheel rows expiring Dec 4–24; the handoff only compared against `CREDIT_SPREAD`. `mktPrice: 0`
   is the paper account lacking market data (delayed feed / competing session), not expired ghosts. Minor:
   PANW IB avg cost $1,573.9 vs DB premium $13.46/sh — check `fill_price` vs the scan-time premium.
2. ~~"AMAT assignment pnl 0 — premium never credited"~~ **[corrected]** The AMAT stock rows use basis $446.008
   (= $460 − $14 premium), so the −$10,804 already nets the premium; `pnl 0` on the assignment row matches IB
   (premium goes to stock basis). The Sep 3 AMAT "+$123 vs IB +$6,169" is the stock/cover leg of the inverted
   AMAT spread; spread row (7,325) + cover (123) = IB total (7,448) per the Nov 17 patch — attribution split
   differs, total agrees.
3. **Real, unfixed:** `manageBearPutPositions` selects `FILLED/PARTIAL` but `bear-put-scanner.ts` inserts
   `SUBMITTED` and has no `FILLED` transition — a filled spread would get no profit target / stop / DTE backstop.
   Latent (that path has never run). Must be fixed before bear-put auto-entry is re-enabled.
4. **Real, unfixed:** `purgeStaleCreditSpreadOrders` marks `SUBMITTED` credit rows older than 48h
   `CANCELLED/stale_unfilled_gtc` with no check that the order filled, and no `BEAR_PUT` exclusion — same family
   as the startup-reconcile bug fixed-by-hand on Nov 18 (ADI/SNOW/NFLX rows falsely `CANCELLED`).
5. **Real, unfixed:** no assignment handler — assigned stock falls through to `LONG_TERM` + stop (AMAT).
