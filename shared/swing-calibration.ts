/**
 * Swing confidence calibration — pure helpers (no I/O).
 *
 * Scanner swing confidence is an LLM self-rating. Since Aug 2026 it has been
 * inversely related to outcome (conf 8+ lost money while conf 7 made money), so
 * the trader no longer trusts the raw number. Instead:
 *   1. every swing idea is logged (swing_idea_log)
 *   2. each idea is labeled by replaying its bracket on daily bars (simulateSwingBracket)
 *   3. win probability is estimated from labeled ideas, bucketed by scanner confidence
 *      and stop width, shrunk toward broader averages when a bucket is thin
 *   4. an entry is taken only if that probability clears the break-even rate for the
 *      trade's reward:risk plus a margin (requiredWinProb)
 * Shared so the System Learning tab buckets ideas exactly like the trader does.
 */

export interface SwingBar {
  date: string; // YYYY-MM-DD
  open: number;
  high: number;
  low: number;
}

export type SwingOutcome = 'target' | 'stop' | 'expiry';

export interface BracketSim {
  outcome: SwingOutcome;
  exitPrice: number;
  /** P&L in units of initial risk (|entry − stop|). */
  r: number;
  /** Trading days from entry to exit. */
  days: number;
}

export interface BracketInput {
  /** YYYY-MM-DD of the scan/entry day. Replay starts on the next bar. */
  scanDate: string;
  side: 'BUY' | 'SELL';
  entry: number;
  stop: number;
  target: number;
  /** Matches checkSwingHoldExpiry: exits on the first day the hold exceeds this many trading days. */
  maxHoldDays: number;
}

/**
 * Replay a stop/target bracket on daily bars.
 * - Gap through the stop or target at the open fills at the open.
 * - A bar touching both stop and target counts as a stop (conservative).
 * - Unresolved after maxHoldDays exits at the next bar's open (swing_expiry).
 * Returns null when there are not enough bars yet (still pending) or levels are invalid.
 * `bars` must be oldest-first and contain only completed sessions.
 */
export function simulateSwingBracket(bars: SwingBar[], p: BracketInput): BracketSim | null {
  const sign = p.side === 'BUY' ? 1 : -1;
  const risk = Math.abs(p.entry - p.stop);
  if (!(risk > 0) || !(p.entry > 0)) return null;
  if ((p.stop - p.entry) * sign >= 0 || (p.target - p.entry) * sign <= 0) return null;

  const start = bars.findIndex(b => b.date > p.scanDate);
  if (start < 0) return null;
  const r = (exit: number) => ((exit - p.entry) * sign) / risk;

  for (let d = 0; d < p.maxHoldDays; d++) {
    const bar = bars[start + d];
    if (!bar) return null;
    const stopGap = sign === 1 ? bar.open <= p.stop : bar.open >= p.stop;
    if (stopGap) return { outcome: 'stop', exitPrice: bar.open, r: r(bar.open), days: d + 1 };
    const targetGap = sign === 1 ? bar.open >= p.target : bar.open <= p.target;
    if (targetGap) return { outcome: 'target', exitPrice: bar.open, r: r(bar.open), days: d + 1 };
    const stopHit = sign === 1 ? bar.low <= p.stop : bar.high >= p.stop;
    if (stopHit) return { outcome: 'stop', exitPrice: p.stop, r: -1, days: d + 1 };
    const targetHit = sign === 1 ? bar.high >= p.target : bar.low <= p.target;
    if (targetHit) return { outcome: 'target', exitPrice: p.target, r: r(p.target), days: d + 1 };
  }
  const exitBar = bars[start + p.maxHoldDays];
  if (!exitBar) return null;
  return { outcome: 'expiry', exitPrice: exitBar.open, r: r(exitBar.open), days: p.maxHoldDays + 1 };
}

// ── Calibration ─────────────────────────────────────────────────────────────

/** Stops tighter than this (% of entry) were the worst third in both halves of the May–Dec 2026 sample. */
export const TIGHT_STOP_PCT = 1.25;
/** Below this many labeled ideas the calibration is not trusted and the legacy confidence gate applies. */
export const MIN_CALIBRATION_SAMPLES = 30;
/** Pseudo-count used to shrink a thin bucket toward its parent rate. */
export const SHRINK_K = 10;
/** Required expected edge, in R, on top of break-even. */
export const MIN_EDGE_R = 0.1;

export type ConfBucket = '<=7' | '8' | '9+';
export type StopBucket = 'tight' | 'normal';

export function confBucket(confidence: number): ConfBucket {
  const c = Math.round(confidence);
  return c <= 7 ? '<=7' : c === 8 ? '8' : '9+';
}

export function stopBucket(stopPct: number): StopBucket {
  return stopPct < TIGHT_STOP_PCT ? 'tight' : 'normal';
}

export interface LabeledIdea {
  confidence: number;
  stopPct: number;
  win: boolean;
}

export interface CalibrationEstimate {
  /** Estimated probability the bracket ends with a profit. */
  p: number;
  nConf: number;
  nCell: number;
  confBucket: ConfBucket;
  stopBucket: StopBucket;
}

export interface SwingCalibration {
  n: number;
  baseRate: number;
  estimate(confidence: number, stopPct: number): CalibrationEstimate;
  /** Per-bucket view for logs/UI: estimated p and raw counts. */
  table(): Array<{ conf: ConfBucket; stop: StopBucket; p: number; wins: number; n: number }>;
}

const shrink = (wins: number, n: number, prior: number, k = SHRINK_K) => (wins + k * prior) / (n + k);

/**
 * Hierarchical shrinkage: overall rate → confidence bucket → confidence × stop-width cell.
 * A bucket with few samples stays near its parent; one with many samples follows its own data.
 */
export function buildSwingCalibration(rows: LabeledIdea[]): SwingCalibration {
  const n = rows.length;
  const wins = rows.filter(r => r.win).length;
  const baseRate = shrink(wins, n, 0.5, 2);

  const byConf = new Map<ConfBucket, { w: number; n: number }>();
  const byCell = new Map<string, { w: number; n: number }>();
  for (const r of rows) {
    const cb = confBucket(r.confidence);
    const key = `${cb}|${stopBucket(r.stopPct)}`;
    const c = byConf.get(cb) ?? { w: 0, n: 0 };
    c.n++; if (r.win) c.w++;
    byConf.set(cb, c);
    const e = byCell.get(key) ?? { w: 0, n: 0 };
    e.n++; if (r.win) e.w++;
    byCell.set(key, e);
  }

  const estimate = (confidence: number, stopPct: number): CalibrationEstimate => {
    const cb = confBucket(confidence);
    const sb = stopBucket(stopPct);
    const c = byConf.get(cb) ?? { w: 0, n: 0 };
    const pConf = shrink(c.w, c.n, baseRate);
    const e = byCell.get(`${cb}|${sb}`) ?? { w: 0, n: 0 };
    return { p: shrink(e.w, e.n, pConf), nConf: c.n, nCell: e.n, confBucket: cb, stopBucket: sb };
  };

  const table = () => {
    const out: Array<{ conf: ConfBucket; stop: StopBucket; p: number; wins: number; n: number }> = [];
    for (const conf of ['<=7', '8', '9+'] as ConfBucket[]) {
      for (const stop of ['tight', 'normal'] as StopBucket[]) {
        const e = byCell.get(`${conf}|${stop}`) ?? { w: 0, n: 0 };
        const est = estimate(conf === '<=7' ? 7 : conf === '8' ? 8 : 9, stop === 'tight' ? 0 : TIGHT_STOP_PCT);
        out.push({ conf, stop, p: est.p, wins: e.w, n: e.n });
      }
    }
    return out;
  };

  return { n, baseRate, estimate, table };
}

/**
 * Minimum win probability for a bracket paying `rewardR` (target distance ÷ stop distance)
 * to have at least `minEdgeR` of expected value: p·R − (1 − p) ≥ edge  ⇒  p ≥ (1 + edge) / (1 + R).
 */
export function requiredWinProb(rewardR: number, minEdgeR = MIN_EDGE_R): number {
  if (!(rewardR > 0)) return 1;
  return (1 + minEdgeR) / (1 + rewardR);
}
