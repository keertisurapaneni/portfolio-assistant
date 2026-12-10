/**
 * Regression tests for the vertical-spread scanner/manager fixes (Dec 10 2026 audit).
 * Run: npx tsx src/lib/__tests__/spreads.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  spreadCashPerShare,
  spreadClosePnl,
  legExecutionsOnly,
  isValidQuote,
  creditSpreadStopValue,
  bearPutDebit,
  bearPutExitReason,
  riskCapContracts,
  isInvertedCreditEntry,
  type LegFill,
} from '../spread-fills.js';
import {
  dteEt,
  isPastExpiry,
  isRegularTradingHours,
  earningsWindow,
  daysBetweenYmd,
  normalizeYmd,
} from '../option-settlement.js';

let passed = 0;
let failed = 0;
function test(name: string, fn: () => void): void {
  try {
    fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL ${name}\n     ${err instanceof Error ? err.message : err}`);
  }
}
const near = (actual: number | null, expected: number, tol = 1e-9, msg?: string) =>
  assert.ok(actual !== null && Math.abs(actual - expected) <= tol, msg ?? `got ${actual}, want ${expected} ±${tol}`);

// ── #1 IB disconnected must not book a CLOSED row ───────────────────────────
// Structural check: the only recordTradeClose calls left in the spread managers are expiry settlements,
// which stamp closed_at to the expiry date. The Jul 27 AMZN BEAR_CALL fake +$27,153 came from a
// recordTradeClose(closePrice: currentSpreadValue, 'estimated') in the IB-disconnected branch.
const src = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
const creditSrc = src('credit-spread-scanner.ts');
const bearSrc = src('bear-put-scanner.ts');

function recordTradeCloseCalls(code: string): string[] {
  return code.split('recordTradeClose({').slice(1).map(seg => seg.slice(0, seg.indexOf('});')));
}

test('#1 no estimated close from live pricing in either manager', () => {
  for (const [name, code] of [['credit', creditSrc], ['bear', bearSrc]] as const) {
    assert.ok(!code.includes('closePrice: currentSpreadValue'), `${name}: close booked from live spread value`);
    for (const call of recordTradeCloseCalls(code)) {
      assert.match(call, /closed_at:/, `${name}: recordTradeClose without an expiry closed_at:\n${call}`);
    }
  }
  assert.equal(recordTradeCloseCalls(creditSrc).length, 2, 'credit: inverted-spread + expiry settlement only');
  assert.equal(recordTradeCloseCalls(bearSrc).length, 1, 'bear: expiry settlement only');
});

// ── #2 DTE on the ET calendar; settle only after expiry ─────────────────────
test('#2 expiry day at 10 AM ET is DTE 0 but NOT past expiry (Dec 10, EST)', () => {
  const tenAm = new Date('2026-12-10T15:00:00Z');
  assert.equal(dteEt('2026-12-10', tenAm), 0);
  assert.equal(isPastExpiry('2026-12-10', tenAm), false);
  // The old UTC-midnight formula also read 0 here and treated the spread as expired.
  assert.ok(Math.ceil((new Date('2026-12-10').getTime() - tenAm.getTime()) / 86_400_000) === 0);
});

test('#2 evening before expiry is DTE 1 (old formula said 0 after 7 PM ET)', () => {
  const eightPmEve = new Date('2026-12-10T01:00:00Z'); // Dec 9 20:00 ET
  assert.equal(dteEt('2026-12-10', eightPmEve), 1);
  assert.ok(Math.ceil((new Date('2026-12-10').getTime() - eightPmEve.getTime()) / 86_400_000) === 0);
});

test('#2 past expiry from 16:15 ET on expiry day (EST and EDT)', () => {
  assert.equal(isPastExpiry('2026-12-18', new Date('2026-12-18T21:14:00Z')), false); // 16:14 EST
  assert.equal(isPastExpiry('2026-12-18', new Date('2026-12-18T21:15:00Z')), true);  // 16:15 EST
  assert.equal(isPastExpiry('2026-07-17', new Date('2026-07-17T20:10:00Z')), false); // 16:10 EDT
  assert.equal(isPastExpiry('2026-07-17', new Date('2026-07-17T20:20:00Z')), true);  // 16:20 EDT
  assert.equal(isPastExpiry('2026-07-17', new Date('2026-07-18T13:00:00Z')), true);
  assert.equal(dteEt('2026-07-17', new Date('2026-07-18T13:00:00Z')), -1);
});

test('#2 expiry formats and missing expiry', () => {
  const t = new Date('2026-12-10T15:00:00Z');
  assert.equal(dteEt('20261218', t), 8);
  assert.equal(dteEt('2026-12-18T00:00:00+00:00', t), 8);
  assert.equal(dteEt(null, t), 999);
  assert.equal(isPastExpiry(null, t), false);
  assert.equal(normalizeYmd('20261218'), '2026-12-18');
});

test('#2 bear put DTE ≤ 3 is a time exit (real order), regardless of pricing source', () => {
  const base = { spreadValue: 3.0, debitPaid: 3.35, dte: 3, profitTargetMult: 1.75, stopLossMult: 0.5, dteBackstop: 3 };
  assert.equal(bearPutExitReason({ ...base, pricingSource: 'intrinsic' }), 'dte_backstop');
  assert.equal(bearPutExitReason({ ...base, pricingSource: 'greeks' }), 'dte_backstop');
  assert.equal(bearPutExitReason({ ...base, dte: 4, pricingSource: 'intrinsic' }), null);
});

// ── #3 Quote validity + RTH guard ───────────────────────────────────────────
test('#3 zero / one-sided / crossed quotes are not valid', () => {
  assert.equal(isValidQuote({ bid: 0, ask: 0 }), false); // RKLB 60/45 Dec 9 16:30 ET timeout zero-fill
  assert.equal(isValidQuote({ bid: 0, ask: 1.2 }), false);
  assert.equal(isValidQuote({ bid: 1.1, ask: 0 }), false);
  assert.equal(isValidQuote({ bid: 1.3, ask: 1.2 }), false);
  assert.equal(isValidQuote({ bid: Number.NaN, ask: 1.2 }), false);
  assert.equal(isValidQuote(null), false);
  assert.equal(isValidQuote({ bid: 1.1, ask: 1.2 }), true);
  assert.equal(isValidQuote({ bid: 1.2, ask: 1.2 }), true);
});

test('#3 RTH guard: 9:30 ≤ ET < 16:00 on weekdays only', () => {
  assert.equal(isRegularTradingHours(new Date('2026-12-09T21:30:00Z')), false); // Dec 9 16:30 ET (RKLB)
  assert.equal(isRegularTradingHours(new Date('2026-12-09T21:00:00Z')), false); // 16:00 ET
  assert.equal(isRegularTradingHours(new Date('2026-12-09T20:59:00Z')), true);  // 15:59 ET
  assert.equal(isRegularTradingHours(new Date('2026-12-09T14:29:00Z')), false); // 9:29 ET
  assert.equal(isRegularTradingHours(new Date('2026-12-09T14:30:00Z')), true);  // 9:30 ET
  assert.equal(isRegularTradingHours(new Date('2026-07-15T13:30:00Z')), true);  // 9:30 EDT
  assert.equal(isRegularTradingHours(new Date('2026-12-12T16:00:00Z')), false); // Saturday
});

test('#3 both managers guard close placement with isRegularTradingHours()', () => {
  for (const code of [creditSrc, bearSrc]) {
    const guard = code.indexOf('if (!isRegularTradingHours())');
    const place = code.lastIndexOf("intent: 'close'");
    assert.ok(guard > 0 && place > guard, 'RTH guard must precede the close order');
  }
});

// ── #3 / AMZN regression: credit-spread stop uses absolute width ────────────
test('#3 AMZN BEAR_CALL 250/270 credit 8.10 → stop 16.20 (was −18)', () => {
  near(creditSpreadStopValue(8.10, 250, 270), 16.2, 1e-9);
  near(creditSpreadStopValue(8.10, 270, 250), 16.2, 1e-9); // BULL_PUT orientation, same width
  // Spread value at the Dec 10 stop-out was 9.75 — below the real stop.
  assert.ok(9.75 < creditSpreadStopValue(8.10, 250, 270));
  // High-credit spread: 90% of width cap.
  near(creditSpreadStopValue(12, 60, 45), 13.5, 1e-9);
});

// ── #4 Bear put intrinsic must not fire target/stop ─────────────────────────
test('#4 VIK 100/90 intrinsic $1.00 vs debit does not stop out', () => {
  const base = { dte: 30, profitTargetMult: 1.75, stopLossMult: 0.5, dteBackstop: 3 };
  assert.equal(bearPutExitReason({ ...base, spreadValue: 1.0, debitPaid: 2.925, pricingSource: 'intrinsic' }), null);
  assert.equal(bearPutExitReason({ ...base, spreadValue: 1.0, debitPaid: 3.35, pricingSource: 'intrinsic' }), null);
  assert.equal(bearPutExitReason({ ...base, spreadValue: 9.0, debitPaid: 3.35, pricingSource: 'intrinsic' }), null);
  // Same values on validated quotes do trigger.
  assert.equal(bearPutExitReason({ ...base, spreadValue: 1.0, debitPaid: 3.35, pricingSource: 'greeks' }), 'stop_loss_50pct');
  assert.equal(bearPutExitReason({ ...base, spreadValue: 5.87, debitPaid: 3.35, pricingSource: 'greeks' }), 'profit_target_75pct');
  assert.equal(bearPutExitReason({ ...base, spreadValue: 3.0, debitPaid: 3.35, pricingSource: 'greeks' }), null);
});

// ── #5 Combo-level BAG rows excluded from leg fills ─────────────────────────
const VIK_ENTRY_298860: LegFill[] = [
  { side: 'BOT', quantity: 1, fill_price: 4.2, exec_id: '00019388.6b1641b3.01.01.01' },
  { side: 'BOT', quantity: 1, fill_price: 3.35, exec_id: '0002b340.6b164294.01.01' }, // combo row
  { side: '', quantity: 1, fill_price: 3.35, exec_id: null }, // orderStatus row
  { side: 'SLD', quantity: 1, fill_price: 0.85, exec_id: '00019388.6b1641b2.01.01.01' },
];
const VIK_CLOSE_301618: LegFill[] = [
  { side: 'BOT', quantity: 1, fill_price: 1.05, exec_id: '00019388.6b179aa6.03.01.01' },
  { side: 'SLD', quantity: 1, fill_price: 3.8, exec_id: '00019388.6b179aa6.02.01.01' },
];
const AMZN_ENTRY_303468: LegFill[] = [
  ...Array.from({ length: 6 }, (_, i) => ({ side: 'BOT', quantity: 1, fill_price: 6.3, exec_id: `00012f18.6b1a360${i}.02.01.01` })),
  { side: 'BOT', quantity: 3, fill_price: 6.2, exec_id: '00012f18.6b1a3607.01.01.01' },
  ...Array.from({ length: 6 }, (_, i) => ({ side: 'SLD', quantity: 1, fill_price: 14.4, exec_id: `00012f18.6b1a360${i}.03.01.01` })),
  { side: 'SLD', quantity: 3, fill_price: 14.4, exec_id: '00012f18.6b1a3608.01.01.01' },
];
const AMZN_CLOSE_303514: LegFill[] = [
  { side: '', quantity: 9, fill_price: 9.5, exec_id: null },
  { side: 'BOT', quantity: 7, fill_price: 14.95, exec_id: '00012f18.6b1a3684.03.01.01' },
  { side: 'SLD', quantity: 7, fill_price: 5.45, exec_id: '00012f18.6b1a3684.02.01.01' },
  { side: 'SLD', quantity: 2, fill_price: 5.45, exec_id: '00012f18.6b1a3683.02.01.01' },
  { side: 'BOT', quantity: 2, fill_price: 9.5, exec_id: '0002b340.6b1a4efc.01.01' }, // combo row
  { side: 'BOT', quantity: 2, fill_price: 14.95, exec_id: '00012f18.6b1a3683.03.01.01' },
  { side: 'BOT', quantity: 7, fill_price: 9.5, exec_id: '0002b340.6b1a4efe.01.01' }, // combo row
];

test('#5 VIK #298860 entry nets −3.35 (was −2.925 with the combo row)', () => {
  const c = spreadCashPerShare(VIK_ENTRY_298860, 1);
  near(c.cash, -3.35, 1e-9);
  assert.equal(c.complete, true);
});

test('#5 AMZN #303514 close nets −9.50 (was −6.775 with the combo rows)', () => {
  const c = spreadCashPerShare(AMZN_CLOSE_303514, 9);
  near(c.cash, -9.5, 1e-9);
  assert.equal(c.complete, true);
});

test('#5 fill-derived P&L matches IB within commissions', () => {
  const vik = spreadClosePnl({ entryCash: spreadCashPerShare(VIK_ENTRY_298860, 1).cash!, closeCash: spreadCashPerShare(VIK_CLOSE_301618, 1).cash!, contracts: 1 });
  near(vik.pnl, -60, 1e-6); // IB realized −62.79 incl. commissions
  const entry = spreadCashPerShare(AMZN_ENTRY_303468, 9).cash!;
  near(entry, 14.4 - (6.3 * 6 + 6.2 * 3) / 9, 1e-9);
  const amzn = spreadClosePnl({ entryCash: entry, closeCash: spreadCashPerShare(AMZN_CLOSE_303514, 9).cash!, contracts: 9 });
  assert.ok(Math.abs(amzn.pnl - -1250.91) < 25, `AMZN P&L ${amzn.pnl} vs IB −1,250.91`);
});

test('#5 4-part execIds are kept when an order has no 5-part leg rows', () => {
  const single: LegFill[] = [
    { side: 'BOT', quantity: 2, fill_price: 6.0, exec_id: '00012ec5.6a0cc6ef.01.01' },
    { side: 'SLD', quantity: 2, fill_price: 3.0, exec_id: '00012ec5.6a0cc6f0.01.01' },
  ];
  assert.equal(legExecutionsOnly(single).length, 2);
  near(spreadCashPerShare(single, 2).cash, -3.0, 1e-9);
  // Legacy rows without exec_id behave as before.
  near(spreadCashPerShare([{ side: 'BOT', quantity: 4, fill_price: 10.95 }, { side: 'SLD', quantity: 4, fill_price: 0.72 }], 4).cash, -10.23, 1e-9);
});

// ── #6 Bear put debit = premium difference, not width − credit ──────────────
test('#6 VIK 100/90: debit is the put-spread price (≈3.85), not width − credit (6.15)', () => {
  const strikes = { sellStrike: 100, buyStrike: 90, sellPremium: 4.7, buyPremium: 0.8526 }; // finder netCredit 3.8474
  const d = bearPutDebit(strikes);
  assert.equal(d.longStrike, 100);
  assert.equal(d.shortStrike, 90);
  assert.equal(d.width, 10);
  near(d.netDebit, 3.8474, 1e-9);
  near(d.debitPct, 0.38474, 1e-9);
  const oldEstimate = d.width - 3.8474;
  near(oldEstimate, 6.1526, 1e-9);
  // 1 contract: max loss = debit, max gain = width − debit (the old code had these swapped).
  near(d.netDebit! * 100, 384.74, 1e-6);
  near((d.width - d.netDebit!) * 100, 615.26, 1e-6);
  // The 65%-of-width gate: old 61.5% vs new 38.5%; actual fill 3.35 = 33.5%.
  assert.ok(d.debitPct! < 0.65);
});

test('#6 non-debit quotes are rejected', () => {
  assert.equal(bearPutDebit({ sellStrike: 100, buyStrike: 90, sellPremium: 0.8, buyPremium: 0.9 }).netDebit, null);
  assert.equal(bearPutDebit({ sellStrike: 100, buyStrike: 90, sellPremium: 12, buyPremium: 1 }).netDebit, null);
  assert.equal(bearPutDebit({ sellStrike: 90, buyStrike: 100, sellPremium: 4, buyPremium: 1 }).netDebit, null);
});

// ── #7 Earnings window passed to Finnhub ────────────────────────────────────
test('#7 earnings window is ET today … today + 52d', () => {
  const w = earningsWindow(45 + 7, new Date('2026-12-10T18:50:00Z'));
  assert.deepEqual(w, { from: '2026-12-10', to: '2027-01-31' });
  // MU reports 2026-12-17: inside the window, 7 days away → blocked.
  assert.equal(daysBetweenYmd(w.from, '2026-12-17'), 7);
  // 10 PM ET on Dec 10 is still Dec 10 in ET.
  assert.equal(earningsWindow(52, new Date('2026-12-11T03:00:00Z')).from, '2026-12-10');
});

test('#7 Finnhub earnings URL carries from/to and failures skip the ticker', () => {
  assert.match(creditSrc, /calendar\/earnings\?symbol=\$\{ticker\}&from=\$\{from\}&to=\$\{to\}/);
  assert.match(creditSrc, /if \(!earnings\) \{\s*return \{ ticker, skipped: true, reason: 'earnings_data_unavailable' \}/);
  assert.match(bearSrc, /if \(!earnings\) return \{ ticker, skipped: true, reason: 'earnings_data_unavailable' \}/);
});

// ── #8 Risk cap: never floor to 1 contract ──────────────────────────────────
test('#8 AMZN 250/270 credit 8.10 on $550k → 9 contracts', () => {
  const r = riskCapContracts((20 - 8.1) * 100, 550_000, 0.02);
  assert.deepEqual(r, { ok: true, contracts: 9 });
});

test('#8 one contract over the cap → skip, not 1 contract', () => {
  const r = riskCapContracts((20 - 8.1) * 100, 50_000, 0.02); // cap $1,000 < $1,190
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.reason : '', /^risk_per_contract_exceeds_cap/);
  assert.equal(riskCapContracts(0, 550_000, 0.02).ok, false);
  assert.equal(riskCapContracts(Number.NaN, 550_000, 0.02).ok, false);
});

// ── #9 Inverted-fill detector covers BEAR_CALL ──────────────────────────────
test('#9 AMZN 240/260 BEAR_CALL #126490 (Jul 22) filled as a debit → hold', () => {
  const fills: LegFill[] = [
    { side: 'BOT', quantity: 4, fill_price: 16.15, exec_id: '00012f18.6a604f72.03.01.01' },
    { side: 'SLD', quantity: 4, fill_price: 8, exec_id: '00012f18.6a604f72.02.01.01' },
    { side: 'BOT', quantity: 5, fill_price: 16.15, exec_id: '00012f18.6a604faa.03.01.01' },
    { side: 'SLD', quantity: 5, fill_price: 8, exec_id: '00012f18.6a604faa.02.01.01' },
  ];
  const cash = spreadCashPerShare(fills, 9).cash;
  near(cash, -8.15, 1e-9);
  assert.equal(isInvertedCreditEntry('BEAR_CALL', cash), true);
  assert.equal(isInvertedCreditEntry('BULL_PUT', cash), true);
  assert.equal(isInvertedCreditEntry('BEAR_PUT', cash), false); // debit is normal for a bear put
  assert.equal(isInvertedCreditEntry('BEAR_CALL', spreadCashPerShare(AMZN_ENTRY_303468, 9).cash), false);
  assert.equal(isInvertedCreditEntry('BEAR_CALL', null), false);
});

// ── #10 Write failures are checked ──────────────────────────────────────────
test('#10 entry inserts and close stamps check { error }', () => {
  assert.match(creditSrc, /const \{ error: insertErr \} = await sb\.from\('paper_trades'\)\.insert\(/);
  assert.match(bearSrc, /const \{ data: inserted, error: insertErr \} = await sb\.from\('paper_trades'\)\.insert\(/);
  for (const code of [creditSrc, bearSrc]) {
    assert.match(code, /if \(insertErr\) \{[\s\S]{0,400}event_type: 'error'/);
    assert.match(code, /stampCloseOrder\(pos, ibCloseOrderId, closeReason,/);
    assert.match(code, /checkCloseOrderGuard\(pos,/);
    assert.ok(!/update\(\{\s*ib_close_order_id: String\(ibCloseOrderId\)/.test(code), 'unchecked pre-stamp left in a manager');
  }
});

test('#10 stale close is cancelled this cycle and re-placed on a later one', () => {
  const block = creditSrc.slice(creditSrc.indexOf('let cancelSent = false;'), creditSrc.indexOf('// Bear Put Debit positions confirmed'));
  assert.match(block, /noteCancelledCloseOrder\(pos\.id, closeOrderId/);
  assert.match(block, /reconcile_type: 'stale_close_cleared'[\s\S]*?\}\);\s*continue;\s*\}/);
  assert.ok(!block.includes('// Fall through'), 'stale-close block must not fall through to re-place');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
