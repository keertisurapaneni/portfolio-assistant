/**
 * Unit tests for combo-fill net price / P&L helpers.
 * Run: npx tsx src/lib/spread-fills.test.ts
 */
import { spreadCashPerShare, estimatedEntryCash, spreadClosePnl } from './spread-fills.js';

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}
function near(a: number | null, b: number, msg: string) {
  assert(a !== null && Math.abs(a - b) < 1e-9, `${msg} (got ${a}, want ${b})`);
}

// ── Real fills from prod (order 145433, PLTR, 4 contracts, Aug 20 — old inverted entry) ──
// BOT 10.95 / SLD 0.72 → we PAID 10.23/sh. fill_price on the row was 10.95 (one leg), not 10.23.
{
  const c = spreadCashPerShare(
    [
      { side: 'BOT', quantity: 4, fill_price: 10.95, filled_at: '2026-08-20T14:36:07.442Z' },
      { side: 'SLD', quantity: 4, fill_price: 0.72, filled_at: '2026-08-20T14:36:07.438Z' },
    ],
    4,
  );
  near(c.cash, -10.23, 'PLTR inverted entry nets to a 10.23 debit');
  assert(c.complete, 'PLTR entry complete');
  assert(c.filledAt === '2026-08-20T14:36:07.442Z', 'latest fill time');
}

// ── Credit spread entry + close (bull put 715/705, 2 contracts) ──
{
  const entry = spreadCashPerShare(
    [
      { side: 'SLD', quantity: 2, fill_price: 8.0 },
      { side: 'BOT', quantity: 2, fill_price: 5.0 },
    ],
    2,
  );
  near(entry.cash, 3.0, 'credit entry = +3.00');
  const close = spreadCashPerShare(
    [
      { side: 'BOT', quantity: 2, fill_price: 1.5 }, // buy back short
      { side: 'SLD', quantity: 2, fill_price: 0.6 }, // sell long
    ],
    2,
  );
  near(close.cash, -0.9, 'credit close = −0.90');
  const r = spreadClosePnl({ entryCash: entry.cash!, closeCash: close.cash!, contracts: 2 });
  near(r.pnlPerShare, 2.1, 'credit P&L/share');
  near(r.pnl, 420, 'credit P&L = 2.10 × 100 × 2');
  near(r.pnlPct, 70, '70% of the 3.00 credit');
}

// ── Bear put (debit) entry + close with multiple partial fills ──
{
  const entry = spreadCashPerShare(
    [
      { side: 'BOT', quantity: 1, fill_price: 6.1 },
      { side: 'BOT', quantity: 2, fill_price: 6.0 }, // avg BOT = 6.0333…
      { side: 'SLD', quantity: 3, fill_price: 3.0 },
    ],
    3,
  );
  assert(entry.complete, 'multi-fill entry complete');
  near(entry.cash, 3.0 - (6.1 + 12.0) / 3, 'bear put entry = −avg debit');
  const close = spreadCashPerShare(
    [
      { side: 'SLD', quantity: 3, fill_price: 7.0 },
      { side: 'BOT', quantity: 3, fill_price: 2.5 },
    ],
    3,
  );
  near(close.cash, 4.5, 'bear put close = +4.50');
  const r = spreadClosePnl({ entryCash: entry.cash!, closeCash: close.cash!, contracts: 3 });
  near(r.pnlPerShare, 4.5 + (3.0 - (6.1 + 12.0) / 3), 'bear put P&L/share');
  assert(r.pnl > 0, 'bear put closed in profit');
}

// ── Incomplete / empty fills never report complete ──
{
  const partial = spreadCashPerShare(
    [
      { side: 'SLD', quantity: 1, fill_price: 8.0 },
      { side: 'BOT', quantity: 1, fill_price: 5.0 },
    ],
    3,
  );
  assert(!partial.complete, '1 of 3 contracts is not complete');
  const oneLeg = spreadCashPerShare([{ side: 'SLD', quantity: 3, fill_price: 8.0 }], 3);
  assert(oneLeg.cash === null && !oneLeg.complete, 'one leg only → no cash yet');
  const none = spreadCashPerShare([], 1);
  assert(none.cash === null && !none.complete, 'no fills');
  const junk = spreadCashPerShare([{ side: 'XXX', quantity: 1, fill_price: 1 }, { side: 'BOT', quantity: 0, fill_price: 1 }], 1);
  assert(junk.cash === null, 'unknown side / zero qty ignored');
}

// ── Entry estimate fallback signs ──
near(estimatedEntryCash('BEAR_PUT', 3.2), -3.2, 'bear put estimate is a debit');
near(estimatedEntryCash('BULL_PUT', 3.2), 3.2, 'bull put estimate is a credit');
near(estimatedEntryCash('BEAR_CALL', -3.2), 3.2, 'magnitude only');

// ── Zero-premium guard ──
{
  const r = spreadClosePnl({ entryCash: 0, closeCash: 0, contracts: 1 });
  assert(r.pnl === 0 && r.pnlPct === 0, 'zero premium → zero pct, no NaN');
}

console.log('spread-fills tests passed');
