/**
 * Which leg to sell, which to buy, and whether the result costs or pays.
 *
 * Pure, and separate from ib-connection, because this is the calculation that
 * went wrong on PLTR 175/130 (Aug 20 2026) and cost the full $4,092 debit on a
 * spread that was meant to collect a credit. It could not be tested there: the
 * old logic was tangled into a method that needs a live IB socket.
 *
 * The rule it encodes: a vertical's direction belongs in the combo legs, never
 * in the parent order action. IB multiplies a BAG's parent action into every
 * leg, so a parent SELL silently reverses the whole spread.
 */

export type OptionRight = 'P' | 'C';

/** Whether we are putting the spread on or taking it off. */
export type VerticalIntent = 'open' | 'close';

export interface VerticalPlan {
  /** The leg to sell, as the combo should express it. */
  sellStrike: number;
  /** The leg to buy, as the combo should express it. */
  buyStrike: number;
  /**
   * True when this combo should cost money, false when it should pay us.
   *
   * Derived from geometry alone, so it can be checked against the price the
   * caller supplied. The two disagreeing is the signature of an inversion.
   */
  expectDebit: boolean;
}

/**
 * Plan a vertical from what we hold, rather than from leg order.
 *
 * `shortStrike` and `longStrike` always describe the *open* position. Closing
 * reverses both legs, which is why intent has to be explicit — "sell the 175"
 * means opening a bull put or closing a bear put depending on nothing but that.
 */
export function planVertical(params: {
  right: OptionRight;
  shortStrike: number;
  longStrike: number;
  intent: VerticalIntent;
}): VerticalPlan {
  const { right, shortStrike, longStrike, intent } = params;

  if (shortStrike === longStrike) {
    throw new Error(`Both legs at strike ${shortStrike} — not a vertical`);
  }

  const opening = intent === 'open';
  const sellStrike = opening ? shortStrike : longStrike;
  const buyStrike = opening ? longStrike : shortStrike;

  // A put is worth more the higher its strike; a call, the lower. So the combo
  // costs money exactly when the leg we buy is the more valuable one.
  const expectDebit = right === 'P' ? buyStrike > sellStrike : buyStrike < sellStrike;

  return { sellStrike, buyStrike, expectDebit };
}
