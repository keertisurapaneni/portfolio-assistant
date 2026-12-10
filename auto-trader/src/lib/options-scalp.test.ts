/**
 * Run: npx tsx src/lib/options-scalp.test.ts
 */
import {
  scalpContractsRemaining, partialContracts, planSellQty, floorToTick, liveQuote, decideScalpExit,
  eodSellLimit, expiryDaySellLimit, applyCloseFill, findHeldContracts, orbWindowMs,
  scalpEntryCutoffMinutesET, SCALP_CAP_CLOSE_REASON_FILTER,
} from './options-scalp.js';
import {
  getMarketCloseMinutesET, isEarlyCloseDay, getEtMinutes, getEtDateKey, etWallTimeToDate, isRegularSessionOpen,
} from './market-calendar.js';
import { summarizeExecFills, type PositionData } from '../ib-connection.js';

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}
const near = (a: number, b: number, eps = 1e-9) => Math.abs(a - b) < eps;

// ── market calendar ──────────────────────────────────────────────────────────
const dec24 = new Date('2026-12-24T15:00:00Z');   // 10:00 AM EST
assert(isEarlyCloseDay(dec24), 'Dec 24 2026 is an early close');
assert(getMarketCloseMinutesET(dec24) === 780, 'Dec 24 closes 1:00 PM');
assert(getMarketCloseMinutesET(new Date('2026-11-27T15:00:00Z')) === 780, 'day after Thanksgiving 2026 closes 1:00 PM');
assert(getMarketCloseMinutesET(new Date('2027-11-26T15:00:00Z')) === 780, 'day after Thanksgiving 2027 closes 1:00 PM');
assert(getMarketCloseMinutesET(new Date('2026-12-10T15:00:00Z')) === 960, 'normal day closes 4:00 PM');
assert(getMarketCloseMinutesET(new Date('2026-07-02T15:00:00Z')) === 960, 'Jul 2 2026 is a full day');
assert(getEtMinutes(dec24) === 600, 'EST: 15:00Z = 10:00 ET');
assert(getEtMinutes(new Date('2026-07-01T14:00:00Z')) === 600, 'EDT: 14:00Z = 10:00 ET');
assert(getEtDateKey(new Date('2026-12-11T03:00:00Z')) === '2026-12-10', 'ET date at 10 PM ET is still the 10th');
assert(etWallTimeToDate('2026-12-10', 570).toISOString() === '2026-12-10T14:30:00.000Z', '9:30 EST = 14:30Z');
assert(etWallTimeToDate('2026-07-01', 570).toISOString() === '2026-07-01T13:30:00.000Z', '9:30 EDT = 13:30Z');
assert(etWallTimeToDate('2026-03-08', 570).toISOString() === '2026-03-08T13:30:00.000Z', 'DST start day 9:30 = 13:30Z');
assert(etWallTimeToDate('2026-11-01', 570).toISOString() === '2026-11-01T14:30:00.000Z', 'DST end day 9:30 = 14:30Z');
assert(isRegularSessionOpen(new Date('2026-12-24T17:30:00Z')), 'Dec 24 12:30 PM is open');
assert(!isRegularSessionOpen(new Date('2026-12-24T18:30:00Z')), 'Dec 24 1:30 PM is closed');
assert(!isRegularSessionOpen(new Date('2026-12-12T16:00:00Z')), 'Saturday is closed');

// ── ORB window (winter used to resolve to 8:30–8:45 ET) ─────────────────────
const winter = orbWindowMs('2026-12-10');
assert(new Date(winter.startMs).toISOString() === '2026-12-10T14:30:00.000Z', 'winter ORB starts 14:30Z');
assert(new Date(winter.endMs).toISOString() === '2026-12-10T14:45:00.000Z', 'winter ORB ends 14:45Z');
const summer = orbWindowMs('2026-06-10');
assert(new Date(summer.startMs).toISOString() === '2026-06-10T13:30:00.000Z', 'summer ORB starts 13:30Z');

// ── entry cutoff ─────────────────────────────────────────────────────────────
assert(scalpEntryCutoffMinutesET(new Date('2026-12-10T15:00:00Z')) === 810, 'normal cutoff 1:30 PM');
assert(scalpEntryCutoffMinutesET(dec24) === 630, 'early-close cutoff 10:30 AM');

// ── daily cap filter keeps open (NULL close_reason) rows, drops ghosts ──────
assert(SCALP_CAP_CLOSE_REASON_FILTER.includes('close_reason.is.null'), 'cap counts NULL close_reason');
assert(SCALP_CAP_CLOSE_REASON_FILTER.includes('ib_fill_auto_created'), 'cap excludes trigger ghosts');

// ── remaining contracts / partial sizing ─────────────────────────────────────
assert(scalpContractsRemaining({ status: 'FILLED', option_contracts: 4, quantity: 4, metadata: null }) === 4, 'FILLED → option_contracts');
assert(scalpContractsRemaining({ status: 'PARTIAL', option_contracts: 4, quantity: 4, metadata: null }) === 4, 'PARTIAL w/o meta → option_contracts, not 1/2');
assert(scalpContractsRemaining({ status: 'PARTIAL', option_contracts: 4, quantity: 4, metadata: { contracts_remaining: 2 } }) === 2, 'PARTIAL uses contracts_remaining');
assert(scalpContractsRemaining({ status: 'PARTIAL', option_contracts: 1, quantity: 1, metadata: { contracts_remaining: 5 } }) === 1, 'remaining never exceeds size');
assert(partialContracts(1) === 0, 'no partial with 1 contract (basketball)');
assert(partialContracts(2) === 1 && partialContracts(3) === 1 && partialContracts(4) === 2, 'partial sells half');

// ── never sell more than IB holds (NVDA Dec 9: 2 sold against 1 held) ────────
assert(planSellQty(2, 2, 1) === 1, 'capped at IB held');
assert(planSellQty(2, 1, 2) === 1, 'capped at DB remaining');
assert(planSellQty(2, 2, 0) === 0, 'IB flat → sell nothing');
assert(planSellQty(1, 2, 2) === 1, 'partial request honoured');

// ── quotes and thresholds ────────────────────────────────────────────────────
assert(liveQuote({ bid: 0, ask: 0.05 }) === null, 'no bid → no quote');
assert(liveQuote({ bid: 0.3, ask: 0.2 }) === null, 'crossed → no quote');
assert(near(liveQuote({ bid: 0.1, ask: 0.14 })!.mid, 0.12), 'raw mid, no −$0.05 haircut');
assert(decideScalpExit({ premiumPaid: 0.2, mid: 0.12, isPartial: false, remaining: 2 }) === null,
  'cheap contract at −40% raw mid must not stop out (old mid−0.05 = 0.07 did)');
const stop = decideScalpExit({ premiumPaid: 0.2, mid: 0.1, isPartial: false, remaining: 2 });
assert(stop?.reason === 'stop_loss' && stop.contracts === 2, 'stop at −50% sells all');
const part = decideScalpExit({ premiumPaid: 1, mid: 1.5, isPartial: false, remaining: 4 });
assert(part?.reason === 'partial_profit' && part.contracts === 2 && part.partial, '4 contracts → partial sells 2');
const one = decideScalpExit({ premiumPaid: 1, mid: 1.6, isPartial: false, remaining: 1 });
assert(one === null, '1 contract at +60% → hold for +100%, no partial');
const tgt = decideScalpExit({ premiumPaid: 1, mid: 2.0, isPartial: false, remaining: 1 });
assert(tgt?.reason === 'profit_target' && tgt.contracts === 1, '1 contract at +100% → target');
assert(decideScalpExit({ premiumPaid: 1, mid: 0.4, isPartial: true, remaining: 1 }) === null, 'no −50% stop on a runner');

// ── sell limits ──────────────────────────────────────────────────────────────
assert(floorToTick(3.07) === 3.05, '≥$3 floors to nickel');
assert(floorToTick(2.999) === 2.99, '<$3 floors to penny');
assert(floorToTick(0) === 0.01, 'min $0.01');
assert(eodSellLimit(1.0, 0) === 1.0, 'first EOD attempt at bid');
assert(eodSellLimit(1.0, 1) === 0.95, 'step down 5%');
assert(eodSellLimit(0.05, 3) === 0.02, 'cheap steps one penny');
assert(eodSellLimit(0.02, 10) === 0.01, 'floored at $0.01');
assert(expiryDaySellLimit('C', 100, 102.3) === 2.25, 'ITM call → intrinsic − $0.05');
assert(expiryDaySellLimit('P', 133, 134) === 0.01, 'OTM put → $0.01 (still sent, never written off while held)');

// ── fill accounting ──────────────────────────────────────────────────────────
const a = applyCloseFill({ remaining: 2, realized: 0, premiumPaid: 1 }, 1, 1.5);
assert(a.sold === 1 && a.remaining === 1 && near(a.realized, 50), 'partial fill books +$50');
const b = applyCloseFill({ remaining: 1, realized: 50, premiumPaid: 1 }, 3, 0.8);
assert(b.sold === 1 && b.remaining === 0 && near(b.realized, 30), 'overfill clamped to remaining');

// ── ib_fills: orderStatus row (no exec_id, empty ticker) + execDetails rows ──
const fills = summarizeExecFills([
  { exec_id: null, ticker: '', quantity: 2, fill_price: 4.55 },
  { exec_id: 'e1', ticker: 'NVDA', quantity: 1, fill_price: 4.5 },
  { exec_id: 'e2', ticker: 'NVDA', quantity: 1, fill_price: 4.6 },
  { exec_id: 'e2', ticker: 'NVDA', quantity: 1, fill_price: 4.6 },
]);
assert(fills.filledQty === 2 && near(fills.avgFillPrice, 4.55), 'sums distinct execDetails rows only');
assert(summarizeExecFills([{ exec_id: null, ticker: '', quantity: 1, fill_price: 2 }]).filledQty === 0, 'orderStatus-only → 0');

// ── IB position matching ─────────────────────────────────────────────────────
const opt = (symbol: string, position: number, right: 'P' | 'C', strike: number, expiry: string, conId: number): PositionData => ({
  account: 'DU1', symbol, secType: 'OPT', position, avgCost: 100, conId, right, strike, expiry,
});
const positions: PositionData[] = [
  opt('NVDA', -1, 'P', 133, '20261209', 11),
  opt('AMD', 2, 'C', 210, '20261211', 21),
  opt('AMD', 1, 'C', 210, '20261211', 22),   // adjusted 2AMD class, same series fields
  opt('SPY', 1, 'P', 680, '20261210', 31),
  opt('SPY', 1, 'P', 680, '20261210', 31),   // overlapping reqPositions replay
  { account: 'DU1', symbol: 'SPY', secType: 'STK', position: 100, avgCost: 680, conId: 1 },
];
assert(findHeldContracts(positions, { symbol: 'NVDA', right: 'P', strike: 133, expiry: '2026-12-09' }).held === 0, 'short is not held');
assert(findHeldContracts(positions, { symbol: 'SPY', right: 'P', strike: 680, expiry: '20261210' }).held === 1, 'duplicates deduped');
const amd = findHeldContracts(positions, { symbol: 'AMD', right: 'C', strike: 210, expiry: '20261211', conId: 21 });
assert(amd.held === 2 && amd.conId === 21, 'conId picks the standard class only');
assert(findHeldContracts(positions, { symbol: 'SPY', right: 'C', strike: 680, expiry: '20261210' }).held === 0, 'wrong right → 0');
assert(findHeldContracts(positions, { symbol: 'SPY', right: 'P', strike: 680, expiry: '20261211' }).held === 1, '±1 day accepted when unique');

console.log('options-scalp: all tests passed');
