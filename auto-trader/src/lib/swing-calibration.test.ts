/**
 * Unit tests for swing bracket replay + confidence calibration.
 * Run: npx tsx src/lib/swing-calibration.test.ts
 */
import {
  simulateSwingBracket, buildSwingCalibration, requiredWinProb, confBucket, stopBucket,
} from '../../../shared/swing-calibration.js';
import type { DailyBar } from './yahoo-finance.js';

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}
function near(a: number | null | undefined, b: number, msg: string, eps = 1e-9) {
  assert(a != null && Math.abs(a - b) < eps, `${msg} (got ${a}, want ${b})`);
}
const bar = (date: string, open: number, high: number, low: number, close: number): DailyBar =>
  ({ date, open, high, low, close, volume: 0 });

// ── HD Dec 3 2026: overnight gap through the stop fills at the open ──
{
  const bars = [
    bar('2026-12-01', 357, 358, 356, 357),
    bar('2026-12-02', 357, 357.5, 355.9, 356.33),
    bar('2026-12-03', 351.48, 353, 350.5, 352),
  ];
  const s = simulateSwingBracket(bars, { scanDate: '2026-12-01', side: 'BUY', entry: 357.07, stop: 353.17, target: 365, maxHoldDays: 5 });
  assert(s?.outcome === 'stop', 'HD gap = stop');
  near(s?.exitPrice, 351.48, 'HD fills at the open, not the stop');
  assert((s?.r ?? 0) < -1, 'gap loss is worse than 1R');
  assert(s?.days === 2, 'HD exits on the second bar after entry');
}

// ── Target hit intraday ──
{
  const bars = [bar('2026-01-02', 100, 100, 100, 100), bar('2026-01-05', 100, 103, 99.5, 102)];
  const s = simulateSwingBracket(bars, { scanDate: '2026-01-02', side: 'BUY', entry: 100, stop: 98, target: 103, maxHoldDays: 5 });
  assert(s?.outcome === 'target', 'target hit');
  near(s?.r, 1.5, 'target = 1.5R');
}

// ── Bar touching both stop and target counts as a stop ──
{
  const bars = [bar('2026-01-02', 100, 100, 100, 100), bar('2026-01-05', 100, 104, 97, 101)];
  const s = simulateSwingBracket(bars, { scanDate: '2026-01-02', side: 'BUY', entry: 100, stop: 98, target: 103, maxHoldDays: 5 });
  assert(s?.outcome === 'stop' && s.r === -1, 'ambiguous bar resolves to stop');
}

// ── Short side mirrors long ──
{
  const bars = [bar('2026-01-02', 50, 50, 50, 50), bar('2026-01-05', 50, 50.2, 47.9, 48)];
  const s = simulateSwingBracket(bars, { scanDate: '2026-01-02', side: 'SELL', entry: 50, stop: 51, target: 48, maxHoldDays: 5 });
  assert(s?.outcome === 'target', 'short target');
  near(s?.r, 2, 'short target = 2R');
}

// ── Expiry exits at the open after maxHoldDays; pending when bars are missing ──
{
  const flat = (d: string) => bar(d, 100, 100.5, 99.5, 100.2);
  const bars = [flat('2026-01-02'), flat('2026-01-05'), flat('2026-01-06'), bar('2026-01-07', 100.6, 101, 100, 100.8)];
  const p = { scanDate: '2026-01-02', side: 'BUY' as const, entry: 100, stop: 98, target: 105, maxHoldDays: 2 };
  const s = simulateSwingBracket(bars, p);
  assert(s?.outcome === 'expiry', 'expiry');
  near(s?.exitPrice, 100.6, 'expiry exit at next open');
  near(s?.r, 0.3, 'expiry r', 1e-9);
  assert(simulateSwingBracket(bars.slice(0, 3), p) === null, 'not enough bars = pending');
}

// ── Invalid levels return null ──
{
  const bars = [bar('2026-01-02', 100, 100, 100, 100), bar('2026-01-05', 100, 101, 99, 100)];
  assert(simulateSwingBracket(bars, { scanDate: '2026-01-02', side: 'BUY', entry: 100, stop: 101, target: 103, maxHoldDays: 5 }) === null, 'stop above entry on a long is invalid');
}

// ── Buckets ──
assert(confBucket(7.5) === '8' && confBucket(7.4) === '<=7' && confBucket(9) === '9+', 'conf buckets round like stored scanner_confidence');
assert(stopBucket(1.2) === 'tight' && stopBucket(1.25) === 'normal', 'stop buckets');

// ── Calibration: shrinkage + ordering ──
{
  const rows = [
    ...Array.from({ length: 30 }, (_, i) => ({ confidence: 7, stopPct: 2, win: i < 18 })),   // 60%
    ...Array.from({ length: 30 }, (_, i) => ({ confidence: 8, stopPct: 1, win: i < 9 })),    // 30%
  ];
  const cal = buildSwingCalibration(rows);
  const p7 = cal.estimate(7, 2).p;
  const p8 = cal.estimate(8, 1).p;
  assert(p7 > p8, 'higher observed win rate → higher calibrated probability');
  assert(p7 < 0.6 && p7 > 0.5, `conf 7 shrunk toward base (got ${p7})`);
  assert(p8 > 0.3 && p8 < 0.4, `conf 8 shrunk toward base (got ${p8})`);
  const empty = cal.estimate(9, 2);
  assert(empty.nConf === 0 && Math.abs(empty.p - cal.baseRate) < 1e-9, 'unseen bucket falls back to the base rate');
  assert(cal.table().length === 6, 'table has 3 conf × 2 stop cells');
}

// ── Break-even math ──
near(requiredWinProb(2, 0), 1 / 3, 'R=2 break-even is 33%');
near(requiredWinProb(1.5), 1.1 / 2.5, 'R=1.5 with 0.1R edge');
assert(requiredWinProb(0) === 1, 'no reward = never take');

console.log('swing-calibration tests passed');
