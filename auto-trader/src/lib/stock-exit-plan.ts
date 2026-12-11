/**
 * Stock exit planning — pure logic (no IB / DB access, unit-testable).
 *
 * Several tranche rows (swing T1/T2, day trades, long-term) can share one IB stock position,
 * and wheel shares from put assignment sit in the same position with no stock row at all.
 * Closing "the IB position" once per row oversold BILL (Dec 1: two tranches each bought 242
 * → untracked +242 long) and would have flipped PENG (two −88 rows vs IB −88 → +88 long).
 *
 * Rules:
 *   - Each row closes exactly its own quantity, never the IB position.
 *   - Before any exit, the ticker's open stock rows must agree with IB. Wheel tickers may hold
 *     extra long shares beyond the rows (the assigned lots); anything else is a mismatch and
 *     the exit is blocked — closing against a position we can't explain is how flips happen.
 */

export type StockSignal = 'BUY' | 'SELL';

export interface StockLeg {
  id: string;
  ticker: string;
  signal: StockSignal;
  quantity: number;
}

export interface StockRowLike {
  id: string;
  ticker: string;
  mode: string;
  signal: string | null;
  status: string;
  quantity: number | null;
  option_strike?: number | null;
  spread_type?: string | null;
}

const HELD_STATUSES = new Set(['FILLED', 'PARTIAL', 'ACTIVE']);

/** Open rows that represent stock IB should be holding right now. */
export function toStockLegs(rows: StockRowLike[]): StockLeg[] {
  return rows
    .filter(r =>
      HELD_STATUSES.has(r.status) &&
      !r.mode.startsWith('OPTIONS') && r.mode !== 'CREDIT_SPREAD' &&
      r.option_strike == null && r.spread_type == null &&
      (r.signal === 'BUY' || r.signal === 'SELL'),
    )
    .map(r => ({ id: r.id, ticker: r.ticker.toUpperCase(), signal: r.signal as StockSignal, quantity: Math.floor(r.quantity ?? 0) }));
}

const signed = (l: StockLeg) => (l.signal === 'BUY' ? l.quantity : -l.quantity);

/** Net shares the open rows say IB should hold for `ticker`. */
export function expectedStockPosition(ticker: string, legs: StockLeg[]): number {
  const t = ticker.toUpperCase();
  return legs.filter(l => l.ticker === t).reduce((s, l) => s + signed(l), 0);
}

/**
 * Null when IB agrees with the open rows for this ticker, otherwise why not.
 * `wheelTicker`: assigned wheel shares are untracked longs, so IB may hold more long shares
 * than the rows expect — never fewer.
 */
export function stockPositionMismatch(
  ticker: string,
  legs: StockLeg[],
  ibPosition: number,
  wheelTicker: boolean,
): string | null {
  const t = ticker.toUpperCase();
  const mine = legs.filter(l => l.ticker === t);
  if (mine.some(l => !(l.quantity > 0))) return `an open ${t} row has no quantity`;
  if (new Set(mine.map(l => l.signal)).size > 1) return `open ${t} rows are both long and short`;
  const expected = expectedStockPosition(t, legs);
  const ib = Math.round(ibPosition);
  if (ib === expected) return null;
  if (wheelTicker && ib > expected) return null;
  return `IB holds ${ib} ${t} but open rows expect ${expected}`;
}

export type TickerExitPlan =
  | { ok: true; side: 'BUY' | 'SELL'; allocations: { legId: string; quantity: number }[]; total: number }
  | { ok: false; reason: string };

/**
 * Plan closing `closingIds` (rows on one ticker, same direction). Each gets its own quantity;
 * blocked if IB and the ticker's open rows disagree.
 */
export function planTickerExit(
  ticker: string,
  closingIds: string[],
  legs: StockLeg[],
  ibPosition: number,
  wheelTicker: boolean,
): TickerExitPlan {
  const t = ticker.toUpperCase();
  const closing = legs.filter(l => l.ticker === t && closingIds.includes(l.id));
  if (closing.length !== closingIds.length) return { ok: false, reason: `a ${t} row to close is not an open stock row` };
  if (closing.length === 0) return { ok: false, reason: `no ${t} rows to close` };
  const mismatch = stockPositionMismatch(t, legs, ibPosition, wheelTicker);
  if (mismatch) return { ok: false, reason: mismatch };
  const allocations = closing.map(l => ({ legId: l.id, quantity: l.quantity }));
  return {
    ok: true,
    side: closing[0].signal === 'BUY' ? 'SELL' : 'BUY',
    allocations,
    total: allocations.reduce((s, a) => s + a.quantity, 0),
  };
}

export interface StockReconcileResult {
  /** IB stock no open row accounts for, on a ticker with no open stock rows at all. */
  untracked: { ticker: string; position: number; avgCost: number }[];
  /** Ticker has open rows but IB disagrees — block automated trading on it. */
  mismatched: { ticker: string; ibPosition: number; expected: number; reason: string }[];
}

/**
 * Compare every ticker's open stock rows with IB. Wheel tickers are never untracked (their
 * longs are the assigned lots), only mismatched when IB holds fewer shares than the rows.
 */
export function reconcileStockPositions(
  legs: StockLeg[],
  ibPositions: { symbol: string; secType: string; position: number; avgCost: number }[],
  wheelTickers: Set<string>,
): StockReconcileResult {
  const ib = new Map<string, { position: number; avgCost: number }>();
  for (const p of ibPositions) {
    if (p.secType !== 'STK' || Math.round(p.position) === 0) continue;
    ib.set(p.symbol.toUpperCase(), { position: Math.round(p.position), avgCost: p.avgCost });
  }
  const tickers = new Set([...ib.keys(), ...legs.map(l => l.ticker)]);
  const out: StockReconcileResult = { untracked: [], mismatched: [] };
  for (const t of [...tickers].sort()) {
    const pos = ib.get(t)?.position ?? 0;
    const hasRows = legs.some(l => l.ticker === t);
    const wheel = wheelTickers.has(t);
    if (!hasRows) {
      if (pos !== 0 && !(wheel && pos > 0)) out.untracked.push({ ticker: t, position: pos, avgCost: ib.get(t)!.avgCost });
      continue;
    }
    const reason = stockPositionMismatch(t, legs, pos, wheel);
    if (reason) out.mismatched.push({ ticker: t, ibPosition: pos, expected: expectedStockPosition(t, legs), reason });
  }
  return out;
}
