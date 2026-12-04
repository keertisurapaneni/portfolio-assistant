/**
 * One-time backfill: seed swing_idea_log from executed swing positions (paper_trades),
 * then label everything pending. Safe to re-run (ignores rows that already exist).
 * Run: npx tsx src/scripts/backfill-swing-idea-log.ts [since=2026-05-01]
 */
import 'dotenv/config';
import { getSupabase, loadConfig } from '../lib/supabase.js';
import { fetchDailyBars } from '../lib/yahoo-finance.js';
import { labelPendingSwingIdeas } from '../lib/swing-idea-log.js';
import { formatDateToEtIso } from '../../../shared/date-helpers.js';

const since = process.argv[2] ?? '2026-05-01';
const sb = getSupabase();

const { data, error } = await sb
  .from('paper_trades')
  .select('id, ticker, signal, opened_at, fill_price, stop_loss, target_price, scanner_confidence, pass1_confidence')
  .eq('mode', 'SWING_TRADE')
  .gte('opened_at', since)
  .not('fill_price', 'is', null)
  .not('stop_loss', 'is', null)
  .not('target_price', 'is', null)
  .order('opened_at', { ascending: true });
if (error) throw new Error(error.message);

// T1/T2 tranches share entry + stop and are opened in the same minute — merge to one idea.
type Row = NonNullable<typeof data>[number];
const positions = new Map<string, Row[]>();
for (const r of data ?? []) {
  const key = `${r.ticker}|${r.signal}|${String(r.opened_at).slice(0, 16)}`;
  positions.set(key, [...(positions.get(key) ?? []), r]);
}

const spyBars = await fetchDailyBars('SPY', '2y');
const spyAbove50 = (date: string): boolean | null => {
  if (!spyBars) return null;
  const i = spyBars.findIndex(b => b.date >= date);
  if (i < 50) return null;
  const sma50 = spyBars.slice(i - 50, i).reduce((s, b) => s + b.close, 0) / 50;
  return spyBars[i - 1].close > sma50;
};

const rows = [...positions.values()].map(tranches => {
  const byDistance = [...tranches].sort((a, b) =>
    Math.abs(a.target_price - a.fill_price) - Math.abs(b.target_price - b.fill_price));
  const t1 = byDistance[0];
  const t2 = byDistance.length > 1 ? byDistance[byDistance.length - 1] : null;
  const risk = Math.abs(t1.fill_price - t1.stop_loss);
  const scanDate = formatDateToEtIso(new Date(t1.opened_at));
  return {
    scan_date: scanDate,
    scanned_at: t1.opened_at,
    ticker: t1.ticker,
    signal: t1.signal,
    source: 'backfill',
    confidence: t1.scanner_confidence,
    pass1_confidence: t1.pass1_confidence,
    price: t1.fill_price,
    entry_price: t1.fill_price,
    stop_loss: t1.stop_loss,
    target_price: t1.target_price,
    target_price2: t2?.target_price ?? null,
    stop_pct: risk / t1.fill_price * 100,
    rr1: risk > 0 ? Math.abs(t1.target_price - t1.fill_price) / risk : null,
    spy_above_50: spyAbove50(scanDate),
    paper_trade_id: t1.id,
  };
}).filter(r => r.signal === 'BUY' || r.signal === 'SELL');

const { error: insErr } = await sb.from('swing_idea_log').upsert(rows, { onConflict: 'ticker,signal,scan_date', ignoreDuplicates: true });
if (insErr) throw new Error(`insert failed: ${insErr.message}`);
console.log(`backfilled ${rows.length} swing positions since ${since}`);

const cfg = await loadConfig();
const res = await labelPendingSwingIdeas(cfg.swingMaxHoldDays ?? 5);
console.log(`labeled ${res.labeled}, pending ${res.pending}, invalid ${res.invalid} (max hold ${cfg.swingMaxHoldDays ?? 5} trading days)`);
process.exit(0);
