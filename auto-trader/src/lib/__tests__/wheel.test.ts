/**
 * Unit tests for the wheel (cash-secured put / covered call) helpers.
 * Run: npx tsx src/lib/__tests__/wheel.test.ts
 */
import assert from 'node:assert/strict';
import {
  etDaysUntil, canSettleExpiry, isRth, isPendingBtcStale, ibHoldingsFor, coveredCallCapacity,
  isPutAssignmentConfirmed, settleShortOption, calledAwayPnl, settledPutPremium,
  shouldCloseWinnerAt21, bearModeContracts, liquiditySpreadPct, isOrderTimeoutError,
  nextEarningsYmd, addDaysYmd, type IbTickerHoldings,
  isDemotedByReviews, isWheelQualityTicker, setDemotedQualityTickers, wheelSectorFor, sectorRoom,
  acceptsCallAway,
} from '../wheel-policy.js';
import { isPastOpeningWindow } from '../options-scanner.js';

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
}
const near = (a: number, b: number, msg: string) => assert.ok(Math.abs(a - b) < 1e-6, `${msg} (got ${a}, want ${b})`);

// Dec 2026 is EST (UTC−5); Jul 2026 is EDT (UTC−4).
const et = (local: string, offset = '-05:00') => new Date(`${local}${offset}`);

// ── E: expiry dates come from the ET calendar ──
test('E: day before expiry at 7:30 PM ET is still 1 DTE (UTC diff said 0)', () => {
  const now = et('2026-12-10T19:30:00');
  assert.equal(etDaysUntil('2026-12-11', now), 1);
  const utcDte = Math.ceil((new Date('2026-12-11').getTime() - now.getTime()) / 86_400_000);
  assert.ok(utcDte === 0, 'old UTC-based daysUntil hit 0 the evening before');
});
test('E: expiry day = 0, day after = −1, accepts YYYYMMDD and ISO timestamps', () => {
  assert.equal(etDaysUntil('2026-12-11', et('2026-12-11T09:35:00')), 0);
  assert.equal(etDaysUntil('20261211', et('2026-12-11T23:59:00')), 0);
  assert.equal(etDaysUntil('2026-12-11T00:00:00+00:00', et('2026-12-12T08:00:00')), -1);
});
test('E: 9:35 AM ET on expiry day → no settlement', () => {
  assert.equal(canSettleExpiry('2026-12-11', et('2026-12-11T09:35:00')), false);
});
test('E: settlement opens at 16:15 ET on expiry day, and any time after', () => {
  assert.equal(canSettleExpiry('2026-12-11', et('2026-12-11T16:14:00')), false);
  assert.equal(canSettleExpiry('2026-12-11', et('2026-12-11T16:15:00')), true);
  assert.equal(canSettleExpiry('2026-12-11', et('2026-12-12T09:00:00')), true);
  assert.equal(canSettleExpiry('2026-12-11', et('2026-12-10T19:30:00')), false);
  assert.equal(canSettleExpiry('2026-07-17', et('2026-07-17T16:20:00', '-04:00')), true);
  assert.equal(canSettleExpiry('2026-07-17', et('2026-07-17T16:10:00', '-04:00')), false);
});

const holdings = (shares: number, shortOptContracts: number, avgCost = 0): IbTickerHoldings => ({ shares, avgCost, shortOptContracts });

test('E: ITM put settles as assigned only once IB shows the shares (or a day later)', () => {
  const put = { right: 'P' as const, strike: 325, contracts: 1, expiryClose: 300 };
  assert.equal(settleShortOption({ ...put, ib: holdings(100, 0), daysPastExpiry: 0 }), 'exercised');
  assert.equal(settleShortOption({ ...put, ib: holdings(0, 1), daysPastExpiry: 0 }), 'defer', 'expiry evening, IB not processed yet');
  assert.equal(settleShortOption({ ...put, ib: holdings(0, 1), daysPastExpiry: 1 }), 'exercised');
  assert.equal(settleShortOption({ ...put, ib: holdings(0, 0), daysPastExpiry: 1 }), 'expired', 'IB: option gone, no shares → not assigned');
  assert.equal(settleShortOption({ ...put, ib: null, daysPastExpiry: 1 }), 'exercised', 'IB unreadable → price decides');
  assert.equal(settleShortOption({ ...put, expiryClose: 330, ib: holdings(0, 0), daysPastExpiry: 0 }), 'expired');
});
test('E: no expiry-day close → defer (never a live quote); IB-only after 3 days', () => {
  const put = { right: 'P' as const, strike: 325, contracts: 1, expiryClose: null };
  assert.equal(settleShortOption({ ...put, ib: holdings(100, 0), daysPastExpiry: 0 }), 'defer');
  assert.equal(settleShortOption({ ...put, ib: holdings(100, 0), daysPastExpiry: 3 }), 'exercised');
  assert.equal(settleShortOption({ ...put, ib: holdings(0, 0), daysPastExpiry: 3 }), 'expired');
  assert.equal(settleShortOption({ ...put, ib: null, daysPastExpiry: 5 }), 'defer');
});
test('E: covered call is called away only when the shares leave IB', () => {
  const call = { right: 'C' as const, strike: 335, contracts: 1, expiryClose: 340 };
  assert.equal(settleShortOption({ ...call, ib: holdings(0, 0), daysPastExpiry: 1 }), 'exercised');
  assert.equal(settleShortOption({ ...call, ib: holdings(100, 1), daysPastExpiry: 0 }), 'defer');
  assert.equal(settleShortOption({ ...call, ib: holdings(100, 0), daysPastExpiry: 1 }), 'expired');
  assert.equal(settleShortOption({ ...call, expiryClose: 330, ib: holdings(100, 0), daysPastExpiry: 0 }), 'expired');
});
test('E: settled put P&L uses the IB fill (RBRK 4.81), not the limit (3.25)', () => {
  near(settledPutPremium({ fill_price: 4.81, option_premium: 3.25, option_strike: 70, ib_order_id: 123 }), 4.81, 'IB fill');
  near(settledPutPremium({ fill_price: 4.81, option_premium: 3.25, option_strike: 70, ib_order_id: null }), 3.25, 'no IB order');
  near(settledPutPremium({ fill_price: 72.4, option_premium: 3.25, option_strike: 70, ib_order_id: 123 }), 3.25, 'stock price in fill_price');
  near(settledPutPremium({ fill_price: null, option_premium: 3.25, option_strike: 70, ib_order_id: 123 }), 3.25, 'no fill yet');
});

// ── A: called-away P&L uses the share basis, never fill_price ──
test('A: SNOW 335C basis 291.51 premium 8.30 → premium + (335 − 291.51) × 100', () => {
  near(calledAwayPnl(8.30, 335, 291.51, 1), 830 + 4349, 'correct');
  const phantom = calledAwayPnl(8.30, 335, 8.30, 1);
  near(phantom, 33_500, 'old math with fill_price=8.30 overwritten by the trigger');
  near(calledAwayPnl(8.30, 335, 291.51, 7), 7 * 5179, 'scales by contracts');
  near(calledAwayPnl(2.13, 130, 141.47, 3), (2.13 - 11.47) * 300, 'strike below basis books a share loss');
});

// ── C: pending BTC goes stale after 30 min ──
test('C: pending BTC stale after 30 min; unknown age counts as stale', () => {
  const now = new Date('2026-12-10T16:00:00Z');
  assert.equal(isPendingBtcStale(undefined, now), true);
  assert.equal(isPendingBtcStale('2026-12-10T15:50:00Z', now), false);
  assert.equal(isPendingBtcStale('2026-12-10T15:30:00Z', now), true);
  assert.equal(isPendingBtcStale('garbage', now), true);
});

// ── D: calls only against delivered shares, never over an existing short call ──
test('D: ibHoldingsFor — empty IB read is unknown, not flat', () => {
  assert.equal(ibHoldingsFor([], 'SNOW'), null);
  const h = ibHoldingsFor([
    { symbol: 'SNOW', secType: 'STK', position: 100, avgCost: 291.51 },
    { symbol: 'SNOW', secType: 'OPT', position: -1, avgCost: 830 },
    { symbol: 'ORCL', secType: 'STK', position: 300, avgCost: 141.47 },
    { symbol: 'NVDA', secType: 'OPT', position: 4, avgCost: 458 },
  ], 'snow');
  assert.deepEqual(h, { shares: 100, avgCost: 291.51, shortOptContracts: 1 });
});
test('D: covered-call capacity subtracts untracked short options (assumed calls)', () => {
  assert.equal(coveredCallCapacity(holdings(300, 0), 0), 3);
  assert.equal(coveredCallCapacity(holdings(100, 1), 0), 0, 'call already written');
  assert.equal(coveredCallCapacity(holdings(100, 1), 1), 1, 'the short option is our tracked put');
  assert.equal(coveredCallCapacity(holdings(0, 0), 0), 0, 'no shares delivered');
});
test('D: early assignment needs the shares AND the put gone from IB (AVGO 325P)', () => {
  assert.equal(isPutAssignmentConfirmed(holdings(100, 0), 1, 1), true);
  assert.equal(isPutAssignmentConfirmed(holdings(0, 1), 1, 1), false, 'ITM by price only');
  assert.equal(isPutAssignmentConfirmed(holdings(100, 1), 1, 1), false, 'shares pre-existed, put still short');
  assert.equal(isPutAssignmentConfirmed(holdings(200, 0), 2, 2), true);
});

// ── I: 21-DTE winner needs 25% capture; bear mode halves contracts ──
test('I: 21-DTE winner closes only at ≥25% of premium', () => {
  const premium = 8.10 * 100;
  assert.equal(shouldCloseWinnerAt21(0, premium), false, 'first non-negative mark');
  assert.equal(shouldCloseWinnerAt21(150, premium), false);
  assert.equal(shouldCloseWinnerAt21(202.5, premium), true);
  assert.equal(shouldCloseWinnerAt21(-50, premium), false);
  assert.equal(shouldCloseWinnerAt21(10, 0), false);
});
test('I: bear-mode contracts floor; under 1 contract skips', () => {
  assert.equal(bearModeContracts(1, 0.5), 0);
  assert.equal(bearModeContracts(2, 0.5), 1);
  assert.equal(bearModeContracts(3, 0.5), 1);
  assert.equal(bearModeContracts(4, 0.5), 2);
});

// ── G: RTH / opening window ──
test('G: isRth is weekdays 9:30–16:00 ET only', () => {
  assert.equal(isRth(et('2026-12-10T09:29:00')), false);
  assert.equal(isRth(et('2026-12-10T09:30:00')), true);
  assert.equal(isRth(et('2026-12-10T15:59:00')), true);
  assert.equal(isRth(et('2026-12-10T16:00:00')), false);
  assert.equal(isRth(et('2026-12-10T20:00:00')), false);
  assert.equal(isRth(et('2026-12-12T11:00:00')), false, 'Saturday');
  assert.equal(isRth(et('2026-07-16T10:00:00', '-04:00')), true, 'EDT');
});
test('G: isPastOpeningWindow false evenings/weekends (was true)', () => {
  assert.equal(isPastOpeningWindow(et('2026-12-10T09:45:00')), false);
  assert.equal(isPastOpeningWindow(et('2026-12-10T10:00:00')), true);
  assert.equal(isPastOpeningWindow(et('2026-12-10T20:00:00')), false);
  assert.equal(isPastOpeningWindow(et('2026-12-13T14:00:00')), false, 'Sunday');
});

// ── K: only our own 30s timeout keeps the exit row pending ──
test('K: market-order timeout is distinguished from an IB rejection', () => {
  assert.equal(isOrderTimeoutError('IB order 3012 (NBIS SELL 100) timed out after 30s — no fill/error received'), true);
  assert.equal(isOrderTimeoutError('IB error 201: Order rejected - reason: no trading permissions'), false);
});

// ── L: earnings calendar needs from/to; today's earnings still block ──
test('L: next earnings on/after today, filtered to the ticker', () => {
  const cal = [
    { date: '2026-12-09', symbol: 'ORCL' },
    { date: '2026-12-10', symbol: 'ORCL' },
    { date: '2026-12-11', symbol: 'ADBE' },
    { date: '2027-03-10', symbol: 'ORCL' },
  ];
  assert.equal(nextEarningsYmd(cal, 'ORCL', '2026-12-10'), '2026-12-10');
  assert.equal(nextEarningsYmd(cal, 'ORCL', '2026-12-11'), '2027-03-10');
  assert.equal(nextEarningsYmd([], 'ORCL', '2026-12-10'), null);
  assert.equal(addDaysYmd('2026-12-10', 60), '2027-02-08');
});

// ── M: liquidity uses the raw mid ──
test('M: spread% = (ask − bid) / mid, not / (mid − 0.05)', () => {
  near(liquiditySpreadPct(0.10, 0.14)!, 0.04 / 0.12, 'cheap contract');
  const old = (0.14 - 0.10) / ((0.10 + 0.14) / 2 - 0.05);
  assert.ok(old > 0.30 && liquiditySpreadPct(0.10, 0.14)! > 0.30, 'both wide here');
  near(liquiditySpreadPct(0.20, 0.25)!, 0.05 / 0.225, 'passes 30%');
  assert.ok((0.25 - 0.20) / (0.225 - 0.05) > 0.28, 'old formula inflated toward the 30% gate');
  assert.equal(liquiditySpreadPct(0, 0), null);
  assert.equal(liquiditySpreadPct(1.2, 1.0), null, 'crossed');
});

// ── Q: held quality names are re-checked; 3 straight fails demote, 3 straight passes restore ──
test('Q: demotion needs 3 consecutive failed reviews', () => {
  assert.equal(isDemotedByReviews([]), false);
  assert.equal(isDemotedByReviews([false, false]), false);
  assert.equal(isDemotedByReviews([false, true, false, false]), false, 'a pass resets the streak');
  assert.equal(isDemotedByReviews([true, false, false, false]), true);
});
test('Q: restore needs 3 consecutive passes after a demotion', () => {
  assert.equal(isDemotedByReviews([false, false, false, true, true]), true);
  assert.equal(isDemotedByReviews([false, false, false, true, true, true]), false);
  assert.equal(isDemotedByReviews([false, false, false, true, true, false]), true, 'a fail breaks the recovery');
});
test('Q: a demoted name stops counting as quality; off-list names never do', () => {
  setDemotedQualityTickers(['orcl']);
  assert.equal(isWheelQualityTicker('ORCL'), false);
  assert.equal(isWheelQualityTicker('ADI'), true);
  assert.equal(isWheelQualityTicker('AMD'), false);
  setDemotedQualityTickers([]);
  assert.equal(isWheelQualityTicker('ORCL'), true);
});

// ── S: dollar sector cap counts held shares + put collateral (Dec 11 live: semis $159k) ──
test('S: sector cap blocks new semis puts at the Dec 11 exposure', () => {
  const exp = new Map([['Semiconductors', 108_771 + 46_406 + 3_940], ['Technology', 42_441 + 29_151]]);
  assert.ok(sectorRoom(wheelSectorFor('NVDA', 'Semiconductors'), exp, 1_000_000) < 0, 'semis over $100k');
  near(sectorRoom(wheelSectorFor('MSFT', 'Technology'), exp, 1_000_000), 100_000 - 71_592, 'tech room');
  assert.equal(wheelSectorFor('SMH', null), 'Semiconductors', 'SMH counts as semis');
  assert.equal(sectorRoom(wheelSectorFor('SPY', null), exp, 1_000_000), Infinity, 'broad index ETFs exempt');
  assert.equal(wheelSectorFor('XYZ', 'Unknown'), null, 'unknown sector exempt');
});

// ── T: covered calls at/above cost are never stopped out (AMD $495C vs basis $464.06, Dec 17) ──
test('T: a call struck at or above share cost accepts being called away', () => {
  assert.equal(acceptsCallAway(495, 464.06), true, 'AMD: assignment books ≈ +$4.7k');
  assert.equal(acceptsCallAway(141.47, 141.47), true, 'at cost');
  assert.equal(acceptsCallAway(45, 58.2), false, 'below cost: the buy-back stop still applies');
  assert.equal(acceptsCallAway(495, null), false, 'unknown basis keeps the stop');
});

console.log(`\nwheel.test.ts: ${passed} passed`);
