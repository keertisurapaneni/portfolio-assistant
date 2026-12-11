/**
 * Run: npx tsx src/lib/stock-exit-plan.test.ts
 */
import {
  toStockLegs, planTickerExit, reconcileStockPositions, stockPositionMismatch, type StockRowLike,
} from './stock-exit-plan.js';

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

const row = (r: Partial<StockRowLike>): StockRowLike => ({
  id: 'x', ticker: 'X', mode: 'SWING_TRADE', signal: 'BUY', status: 'FILLED', quantity: 0, option_strike: null, ...r,
});
const stk = (symbol: string, position: number, avgCost = 50) => ({ symbol, secType: 'STK', position, avgCost });

// Open stock rows and IB stock positions as of Dec 11, 2026.
const rows = [
  row({ id: 'abbv', ticker: 'ABBV', quantity: 15 }),
  row({ id: 'peng1', ticker: 'PENG', signal: 'SELL', quantity: 88 }),
  row({ id: 'peng2', ticker: 'PENG', signal: 'SELL', quantity: 88 }),
  row({ id: 'put', ticker: 'AMD', mode: 'OPTIONS_PUT', signal: 'SELL', quantity: 1, option_strike: 450 }),
  row({ id: 'pending', ticker: 'NVDA', status: 'SUBMITTED', quantity: 10 }),
];
const legs = toStockLegs(rows);
const ib = [
  stk('AMD', 100), stk('ORCL', 300), stk('SNOW', 100), stk('ADI', 300), stk('BILL', 242, 62.04),
  stk('NFLX', 100), stk('ABBV', 15), stk('PENG', -88), stk('GFS', 100),
];
const wheel = new Set(['AMD', 'ORCL', 'SNOW', 'ADI', 'NFLX', 'GFS']);

assert(legs.length === 3, 'only held stock rows become legs (no options, no unfilled entries)');

// PENG: two −88 tranches vs IB −88 — max-hold must not buy 88 twice (flip to +88).
const peng = planTickerExit('PENG', ['peng1', 'peng2'], legs, -88, false);
assert(!peng.ok, 'PENG exit blocked on mismatch');
assert(!peng.ok && peng.reason.includes('IB holds -88') && peng.reason.includes('expect -176'), 'PENG reason names both sides');
assert(!planTickerExit('PENG', ['peng1'], legs, -88, false).ok, 'closing one PENG tranche is blocked too');

// BILL Dec 1 replay: two −121 tranches vs IB −242 → each buys back only its own 121.
const billLegs = toStockLegs([
  row({ id: 'b1', ticker: 'BILL', signal: 'SELL', quantity: 121 }),
  row({ id: 'b2', ticker: 'BILL', signal: 'SELL', quantity: 121 }),
]);
const bill = planTickerExit('BILL', ['b1', 'b2'], billLegs, -242, false);
assert(bill.ok && bill.side === 'BUY' && bill.total === 242, 'BILL closes 242 total, not 484');
assert(bill.ok && bill.allocations.every(a => a.quantity === 121), 'each BILL tranche gets its own 121');

// One tranche of two hitting max hold leaves the other tranche's shares alone.
const one = planTickerExit('BILL', ['b1'], billLegs, -242, false);
assert(one.ok && one.total === 121, 'single tranche closes 121 of 242');

// ABBV matches exactly.
const abbv = planTickerExit('ABBV', ['abbv'], legs, 15, false);
assert(abbv.ok && abbv.side === 'SELL' && abbv.total === 15, 'ABBV sells its 15');

// Swing on a wheel ticker: IB also holds the 100 assigned shares — sell only the swing's 40.
const wheelLegs = toStockLegs([row({ id: 's', ticker: 'AMD', quantity: 40 })]);
const amd = planTickerExit('AMD', ['s'], wheelLegs, 140, true);
assert(amd.ok && amd.total === 40, 'wheel ticker swing sells only its own shares');
assert(!planTickerExit('AMD', ['s'], wheelLegs, 140, false).ok, 'same extra shares on a non-wheel ticker are a mismatch');
assert(stockPositionMismatch('AMD', wheelLegs, 20, true) !== null, 'wheel ticker holding fewer than rows is a mismatch');

// XOM Jun 4 replay: DB tracks 31, IB 93 — blocked (no row-qty sell that leaves 62 untracked, no full sell).
const xom = toStockLegs([row({ id: 'x', ticker: 'XOM', mode: 'DAY_TRADE', quantity: 31 })]);
assert(!planTickerExit('XOM', ['x'], xom, 93, false).ok, 'XOM over-held position blocked');

// Direction disagreement.
assert(!planTickerExit('ABBV', ['abbv'], legs, -15, false).ok, 'IB short vs row long blocked');
assert(!planTickerExit('ABBV', ['abbv'], legs, 0, false).ok, 'IB flat vs open row blocked');
assert(!planTickerExit('ABBV', ['nope'], legs, 15, false).ok, 'unknown row id blocked');

// Account-wide reconcile.
const rec = reconcileStockPositions(legs, ib, wheel);
assert(rec.untracked.length === 1 && rec.untracked[0].ticker === 'BILL' && rec.untracked[0].position === 242, 'BILL is the only untracked stock');
assert(rec.mismatched.length === 1 && rec.mismatched[0].ticker === 'PENG', 'PENG is the only mismatch');
assert(rec.mismatched[0].expected === -176 && rec.mismatched[0].ibPosition === -88, 'PENG mismatch quantities');

// Row open but IB flat → mismatch, not untracked.
const flat = reconcileStockPositions(legs, ib.filter(p => p.symbol !== 'ABBV'), wheel);
assert(flat.mismatched.some(m => m.ticker === 'ABBV' && m.ibPosition === 0), 'open row with no IB shares is a mismatch');

// Untracked short on a wheel ticker is still untracked.
const shortWheel = reconcileStockPositions([], [stk('AMD', -50)], wheel);
assert(shortWheel.untracked.length === 1 && shortWheel.untracked[0].position === -50, 'short on wheel ticker is untracked');

console.log('stock-exit-plan tests passed');
