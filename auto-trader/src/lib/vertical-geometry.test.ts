/**
 * Unit tests for vertical spread leg/sign logic.
 * Run: npx tsx src/lib/vertical-geometry.test.ts
 */
import { planVertical } from './vertical-geometry.js';

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}
function eq<T>(a: T, b: T, msg: string) {
  assert(JSON.stringify(a) === JSON.stringify(b), `${msg} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`);
}

// ── The trade that paid for these tests ──────────────────────
// PLTR Aug 20 2026: a bull put credit spread, short 175 / long 130. What IB
// filled was the inverse — bought the 175 at $10.95, sold the 130 at $0.72 —
// because the parent order action defaulted to SELL and reversed both legs.
// Opening it must sell the 175 and buy the 130, and must be a credit.
{
  const plan = planVertical({ right: 'P', shortStrike: 175, longStrike: 130, intent: 'open' });
  eq(plan.sellStrike, 175, 'PLTR bull put opens by selling the 175');
  eq(plan.buyStrike, 130, 'PLTR bull put opens by buying the 130');
  eq(plan.expectDebit, false, 'a bull put collects a credit');
}

// Closing that same position has to reverse both legs: buy back the 175 we are
// short, sell the 130 we own. Getting this wrong doubles the position instead of
// flattening it, which is what the old close path did.
{
  const plan = planVertical({ right: 'P', shortStrike: 175, longStrike: 130, intent: 'close' });
  eq(plan.sellStrike, 130, 'closing a bull put sells the long leg');
  eq(plan.buyStrike, 175, 'closing a bull put buys back the short leg');
  eq(plan.expectDebit, true, 'buying back a credit spread costs money');
}

// ── Bear put debit spread ────────────────────────────────────
// AMAT Aug 2026: long 570 / short 420. This one filled correctly, so it is the
// regression to protect. Note the strike order is the opposite of the bull put,
// which is why the old "sellStrike must exceed buyStrike" gate was wrong.
{
  const plan = planVertical({ right: 'P', shortStrike: 420, longStrike: 570, intent: 'open' });
  eq(plan.sellStrike, 420, 'bear put opens by selling the lower put');
  eq(plan.buyStrike, 570, 'bear put opens by buying the higher put');
  eq(plan.expectDebit, true, 'a bear put costs a debit');
}
{
  const plan = planVertical({ right: 'P', shortStrike: 420, longStrike: 570, intent: 'close' });
  eq(plan.sellStrike, 570, 'closing a bear put sells the higher put we own');
  eq(plan.buyStrike, 420, 'closing a bear put buys back the lower put');
  eq(plan.expectDebit, false, 'unwinding a debit spread returns money');
}

// ── Calls invert the strike relationship ─────────────────────
// A call is worth more the LOWER its strike, so a credit spread sells the lower
// call — the mirror of puts. AMZN 240/260 bear call, Jul 22 2026.
{
  const plan = planVertical({ right: 'C', shortStrike: 240, longStrike: 260, intent: 'open' });
  eq(plan.sellStrike, 240, 'bear call opens by selling the lower call');
  eq(plan.buyStrike, 260, 'bear call opens by buying the higher call');
  eq(plan.expectDebit, false, 'a bear call collects a credit');
}
{
  const plan = planVertical({ right: 'C', shortStrike: 240, longStrike: 260, intent: 'close' });
  eq(plan.expectDebit, true, 'buying back a bear call costs money');
}

// A bull call debit spread: buy the lower call, sell the higher.
{
  const plan = planVertical({ right: 'C', shortStrike: 260, longStrike: 240, intent: 'open' });
  eq(plan.sellStrike, 260, 'bull call sells the higher call');
  eq(plan.buyStrike, 240, 'bull call buys the lower call');
  eq(plan.expectDebit, true, 'a bull call costs a debit');
}

// ── Every shape round-trips ──────────────────────────────────
// Opening then closing must return the legs swapped and the sign flipped, for
// all four spread types. If this ever holds in only one direction, something
// can be opened and not closed.
for (const right of ['P', 'C'] as const) {
  for (const [shortStrike, longStrike] of [
    [175, 130],
    [130, 175],
  ]) {
    const open = planVertical({ right, shortStrike: shortStrike!, longStrike: longStrike!, intent: 'open' });
    const close = planVertical({ right, shortStrike: shortStrike!, longStrike: longStrike!, intent: 'close' });
    eq(open.sellStrike, close.buyStrike, `${right} ${shortStrike}/${longStrike}: close buys what open sold`);
    eq(open.buyStrike, close.sellStrike, `${right} ${shortStrike}/${longStrike}: close sells what open bought`);
    assert(
      open.expectDebit !== close.expectDebit,
      `${right} ${shortStrike}/${longStrike}: opening and closing cannot both be debits`,
    );
  }
}

// ── Degenerate input is refused, not guessed at ──────────────
{
  let threw = false;
  try {
    planVertical({ right: 'P', shortStrike: 100, longStrike: 100, intent: 'open' });
  } catch {
    threw = true;
  }
  assert(threw, 'identical strikes are not a vertical');
}

console.log('✅ vertical-geometry: all assertions passed');
