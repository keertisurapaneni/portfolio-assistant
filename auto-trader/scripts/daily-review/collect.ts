/**
 * Daily review — data collector (read-only).
 *
 * Pulls today's trading activity plus a 30-day baseline from Supabase (and live IB
 * positions from the local auto-trader, if it's running) into one JSON file that the
 * review agent reads. Never writes to the database.
 *
 * Usage: tsx collect.ts <outFile> [YYYY-MM-DD]   (date defaults to today, ET)
 */

import { writeFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { ACTIVE_STATUSES, CLOSED_STATUSES } from '../../../shared/trade-status-sets.ts';

const outFile = process.argv[2];
if (!outFile) throw new Error('usage: collect.ts <outFile> [YYYY-MM-DD]');

const sb = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const etDate = (iso: string | Date) =>
  new Date(iso).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const day = process.argv[3] ?? etDate(new Date());
const daysAgo = (n: number) => new Date(Date.now() - n * 864e5).toISOString();
const round = (n: number) => Math.round(n * 100) / 100;

type Trade = Record<string, any>;

const TRADE_COLS = [
  'id', 'ticker', 'mode', 'signal', 'status', 'quantity', 'position_size', 'entry_price', 'fill_price',
  'stop_loss', 'target_price', 'close_price', 'pnl', 'pnl_percent', 'r_multiple', 'close_reason',
  'scanner_confidence', 'entry_trigger_type', 'strategy_source', 'market_condition',
  'opened_at', 'filled_at', 'closed_at', 'option_strike', 'option_expiry', 'option_premium',
  'option_contracts', 'option_delta', 'spread_type', 'spread_short_strike', 'spread_long_strike',
  'spread_net_credit', 'roll_count', 'pnl_source', 'ib_pnl',
].join(',');

async function q<T = Trade>(p: PromiseLike<{ data: T[] | null; error: { message: string } | null }>, label: string): Promise<T[]> {
  const { data, error } = await p;
  if (error) {
    console.error(`[collect] ${label}: ${error.message}`);
    return [];
  }
  return data ?? [];
}

function summarize(trades: Trade[]) {
  const byMode: Record<string, { trades: number; wins: number; losses: number; pnl: number; avgR: number | null; closeReasons: Record<string, number> }> = {};
  for (const t of trades) {
    const m = (byMode[t.mode] ??= { trades: 0, wins: 0, losses: 0, pnl: 0, avgR: null, closeReasons: {} });
    m.trades++;
    const pnl = Number(t.pnl ?? 0);
    if (pnl > 0) m.wins++; else if (pnl < 0) m.losses++;
    m.pnl += pnl;
    const reason = t.close_reason ?? 'unknown';
    m.closeReasons[reason] = (m.closeReasons[reason] ?? 0) + 1;
  }
  for (const [mode, m] of Object.entries(byMode)) {
    const rs = trades.filter(t => t.mode === mode && t.r_multiple != null).map(t => Number(t.r_multiple));
    m.avgR = rs.length ? round(rs.reduce((s, r) => s + r, 0) / rs.length) : null;
    m.pnl = round(m.pnl);
  }
  return byMode;
}

const [closed30, active, events, fills, tuneLog, snapshots, config] = await Promise.all([
  q(sb.from('paper_trades').select(TRADE_COLS).in('status', CLOSED_STATUSES as string[]).gte('closed_at', daysAgo(31)).order('closed_at'), 'closed trades'),
  q(sb.from('paper_trades').select(TRADE_COLS).in('status', ACTIVE_STATUSES as string[]).order('opened_at'), 'active trades'),
  q(sb.from('auto_trade_events').select('ticker,event_type,action,source,mode,message,skip_reason,created_at').gte('created_at', daysAgo(2)).order('created_at'), 'events'),
  q(sb.from('ib_fills').select('order_id,ticker,side,quantity,fill_price,commission,realized_pnl,filled_at').gte('filled_at', daysAgo(2)).order('filled_at'), 'ib fills'),
  q(sb.from('strategy_tune_log').select('run_at,trigger,decisions,applied,notes').gte('run_at', daysAgo(7)).order('run_at'), 'tune log'),
  q(sb.from('portfolio_snapshots').select('snapshot_date,account_type,total_value,cash_balance,total_pnl,open_trade_count').order('snapshot_date', { ascending: false }).limit(15), 'snapshots'),
  q(sb.from('auto_trader_config').select('*').eq('id', 'default'), 'config'),
]);

const closedToday = closed30.filter(t => t.closed_at && etDate(t.closed_at) === day);
const eventsToday = events.filter(e => etDate(e.created_at) === day);
const fillsToday = fills.filter(f => etDate(f.filled_at) === day);

const dailyPnl: Record<string, number> = {};
for (const t of closed30) {
  const d = etDate(t.closed_at);
  dailyPnl[d] = round((dailyPnl[d] ?? 0) + Number(t.pnl ?? 0));
}

const countBy = (rows: Trade[], key: (r: Trade) => string) =>
  Object.entries(rows.reduce<Record<string, number>>((acc, r) => { const k = key(r); acc[k] = (acc[k] ?? 0) + 1; return acc; }, {}))
    .sort((a, b) => b[1] - a[1]);

let ibPositions: unknown = 'unavailable (auto-trader not reachable on localhost:3001)';
try {
  const res = await fetch('http://localhost:3001/api/positions', { signal: AbortSignal.timeout(15_000) });
  if (res.ok) ibPositions = await res.json();
} catch { /* trader offline — reported as unavailable */ }

const report = {
  reviewDate: day,
  generatedAt: new Date().toISOString(),
  notes: [
    'P&L is paper_trades.pnl (formula-based, excludes commissions). ib_fills.realized_pnl includes commissions; a $1–3 gap per trade is expected.',
    'Only CLOSED/STOPPED/TARGET_HIT trades are counted in performance; cancelled/rejected are excluded.',
    'Assigned puts are booked at $0 P&L; the assignment result lives in the IB stock position (avgCost vs mktPrice).',
  ],
  today: {
    closedTrades: closedToday,
    summaryByMode: summarize(closedToday),
    totalPnl: round(closedToday.reduce((s, t) => s + Number(t.pnl ?? 0), 0)),
    ibFills: {
      count: fillsToday.length,
      realizedPnl: round(fillsToday.reduce((s, f) => s + Number(f.realized_pnl ?? 0), 0)),
      commissions: round(fillsToday.reduce((s, f) => s + Number(f.commission ?? 0), 0)),
      fills: fillsToday,
    },
    events: {
      countsByType: countBy(eventsToday, e => `${e.event_type}/${e.source ?? '-'}`),
      topSkipReasons: countBy(eventsToday.filter(e => e.skip_reason), e => e.skip_reason).slice(0, 20),
      errorsAndWarnings: eventsToday.filter(e => e.event_type === 'error' || e.event_type === 'warning').slice(-80),
      executions: eventsToday.filter(e => e.action === 'executed' || e.action === 'closed').slice(-80),
    },
  },
  last30Days: {
    summaryByMode: summarize(closed30),
    dailyPnl,
  },
  openPositions: active,
  ibPositions,
  autoTuneLast7Days: tuneLog,
  portfolioSnapshots: snapshots,
  config: config[0] ?? null,
};

writeFileSync(outFile, JSON.stringify(report, null, 2));
console.log(`[collect] ${day}: ${closedToday.length} closed today, ${active.length} open, ${eventsToday.length} events → ${outFile}`);
