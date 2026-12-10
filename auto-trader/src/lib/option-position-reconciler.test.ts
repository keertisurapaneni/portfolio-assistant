/**
 * Run: npx tsx src/lib/option-position-reconciler.test.ts
 */
import { findOrphanShorts, findUntrackedOptions, buybackLimit, type OpenOptionRow } from './option-position-reconciler.js';
import type { PositionData } from '../ib-connection.js';

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

const opt = (symbol: string, position: number, right: 'P' | 'C', strike: number, expiry: string): PositionData => ({
  account: 'DUP876374', symbol, secType: 'OPT', position, avgCost: 100, right, strike, expiry,
} as PositionData);

const row = (r: Partial<OpenOptionRow>): OpenOptionRow => ({
  ticker: '', mode: 'OPTIONS_PUT', signal: 'SELL', spread_type: null, option_strike: null,
  spread_short_strike: null, spread_long_strike: null, option_expiry: null, option_contracts: 1, quantity: 1, ...r,
});

// IB option positions and open paper_trades as of Dec 10, 2026.
const positions: PositionData[] = [
  opt('AMD', -1, 'C', 495, '20270122'),
  opt('DOCU', -1, 'P', 72, '20261224'),
  opt('RKLB', 13, 'P', 45, '20270115'),
  opt('AVGO', -1, 'P', 325, '20261224'),
  opt('GFS', -1, 'C', 45, '20270115'),
  opt('ABBV', -9, 'P', 290, '20270115'),
  opt('RKLB', -13, 'P', 60, '20270115'),
  opt('AMZN', -1, 'P', 235, '20270115'),
  opt('ORCL', -3, 'C', 145, '20270122'),
  opt('ABBV', 9, 'P', 270, '20270115'),
  opt('NVDA', -1, 'P', 133, '20261211'),
  opt('JNJ', -1, 'P', 255, '20261211'),
  opt('SNOW', -1, 'C', 335, '20270122'),
  opt('NFLX', -1, 'C', 72, '20270122'),
  { account: 'DUP876374', symbol: 'AMD', secType: 'STK', position: 100, avgCost: 464 } as PositionData,
];

const rows: OpenOptionRow[] = [
  row({ ticker: 'ABBV', mode: 'CREDIT_SPREAD', spread_type: 'BULL_PUT', option_strike: 290, spread_short_strike: '290' as unknown as number, spread_long_strike: 270, option_expiry: '2027-01-15', option_contracts: 9 }),
  row({ ticker: 'ADI', mode: 'OPTIONS_CALL', option_strike: 370, option_expiry: '2027-01-22', option_contracts: 3 }),
  row({ ticker: 'AMD', mode: 'OPTIONS_CALL', option_strike: 495, option_expiry: '2027-01-22' }),
  row({ ticker: 'AMZN', option_strike: 235, option_expiry: '2027-01-15' }),
  row({ ticker: 'AVGO', option_strike: 325, option_expiry: '2026-12-24' }),
  row({ ticker: 'GFS', mode: 'OPTIONS_CALL', option_strike: 45, option_expiry: '2027-01-15' }),
  row({ ticker: 'NFLX', mode: 'OPTIONS_CALL', option_strike: 72, option_expiry: '2027-01-22' }),
  row({ ticker: 'ORCL', mode: 'OPTIONS_CALL', option_strike: 145, option_expiry: '2027-01-22', option_contracts: 3 }),
  row({ ticker: 'RKLB', mode: 'CREDIT_SPREAD', spread_type: 'BULL_PUT', option_strike: 60, spread_short_strike: 60, spread_long_strike: 45, option_expiry: '2027-01-15', option_contracts: 13 }),
  row({ ticker: 'SNOW', mode: 'OPTIONS_CALL', option_strike: 335, option_expiry: '2027-01-22' }),
];

const orphans = findOrphanShorts(positions, rows);
const labels = orphans.map(o => `${o.ticker} ${o.strike}${o.right} ${o.expiry} x${o.contracts}`).sort();
assert(
  JSON.stringify(labels) === JSON.stringify(['DOCU 72P 20261224 x1', 'JNJ 255P 20261211 x1', 'NVDA 133P 20261211 x1']),
  `Dec 10 orphans: got ${JSON.stringify(labels)}`,
);

// Partially tracked: IB short 3, DB expects 1 → buy back 2.
assert(findOrphanShorts([opt('ORCL', -3, 'C', 145, '20270122')],
  [row({ ticker: 'ORCL', mode: 'OPTIONS_CALL', option_strike: 145, option_expiry: '2027-01-22' })])[0]?.contracts === 2,
  'excess contracts only');

// Expiry one day off (settlement-date offset) still matches.
assert(findOrphanShorts([opt('AMZN', -1, 'P', 235, '20270116')],
  [row({ ticker: 'AMZN', option_strike: 235, option_expiry: '2027-01-15' })]).length === 0, 'expiry tolerance');

// Long legs and long orphans are never bought back, but untracked longs are reported.
assert(findOrphanShorts([opt('QQQ', 5, 'C', 600, '20261211')], []).length === 0, 'long orphan not bought back');
assert(findUntrackedOptions(positions, rows).every(o => o.side === 'short'), 'Dec 10: spread long legs are tracked');
const longs = findUntrackedOptions([opt('QQQ', 2, 'C', 600, '20261211')],
  [row({ ticker: 'QQQ', mode: 'OPTIONS_SCALP', signal: 'BUY', option_strike: 600, option_expiry: '2026-12-11' })]);
assert(longs.length === 1 && longs[0].side === 'long' && longs[0].contracts === 1, 'untracked long excess reported');

// Bear call spread: short call leg is the lower strike.
assert(findOrphanShorts(
  [opt('AMZN', -2, 'C', 240, '20270115'), opt('AMZN', 2, 'C', 250, '20270115')],
  [row({ ticker: 'AMZN', mode: 'CREDIT_SPREAD', spread_type: 'BEAR_CALL', spread_short_strike: 240, spread_long_strike: 250, option_expiry: '2027-01-15', option_contracts: 2 })],
).length === 0, 'bear call legs');

// A put leg at the same strike as a call row is not covered by it.
assert(findOrphanShorts([opt('GFS', -1, 'P', 45, '20270115')],
  [row({ ticker: 'GFS', mode: 'OPTIONS_CALL', option_strike: 45, option_expiry: '2027-01-15' })]).length === 1, 'right must match');

// Partially closed scalp: IB holds the remaining contracts, not option_contracts.
assert(findUntrackedOptions([opt('SPY', 1, 'P', 718, '20261211')],
  [row({ ticker: 'SPY', mode: 'OPTIONS_SCALP', signal: 'SELL', status: 'PARTIAL', option_strike: 718, option_expiry: '2026-12-11', option_contracts: 2, metadata: { contracts_remaining: 1 } })]).length === 0,
  'partial scalp uses contracts_remaining');

// Retry pricing: first try at the ask, then +5% of the ask (min $0.05) per unfilled try, capped near +25%.
assert(buybackLimit(0.97, 0) === 0.97, 'first try at ask');
assert(buybackLimit(0.97, 1) === 1.02, 'second try +$0.05');
assert(buybackLimit(6.85, 2) === 7.54, 'larger premium steps 5%');
assert(buybackLimit(0.97, 20) === 1.27, 'capped');

console.log('option-position-reconciler: all tests passed');
