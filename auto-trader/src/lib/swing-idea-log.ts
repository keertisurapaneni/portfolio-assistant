/**
 * swing_idea_log I/O: label logged swing ideas with their replayed outcome, and build the
 * confidence calibration from labeled ideas. Pure math lives in shared/swing-calibration.ts.
 */
import { getSupabase } from './supabase.js';
import { fetchDailyBars, type DailyBar } from './yahoo-finance.js';
import { getETDateString, getETNow } from '../../../shared/date-helpers.js';
import {
  simulateSwingBracket, buildSwingCalibration, MIN_CALIBRATION_SAMPLES, type SwingCalibration,
} from '../../../shared/swing-calibration.js';

const CALIBRATION_WINDOW_DAYS = 180;
const CALIBRATION_CACHE_MS = 60 * 60 * 1000;
/** Ideas that still can't be labeled after this many calendar days (no bars, delisted) are marked invalid. */
const MAX_PENDING_DAYS = 30;

interface IdeaRow {
  id: string;
  scan_date: string;
  ticker: string;
  signal: 'BUY' | 'SELL';
  price: number;
  entry_price: number | null;
  stop_loss: number | null;
  target_price: number | null;
}

/** Completed daily sessions only — today's bar is still forming until the close. */
function completedBars(bars: DailyBar[]): DailyBar[] {
  const today = getETDateString();
  const { hour, minute } = getETNow();
  const afterClose = hour * 60 + minute >= 16 * 60 + 15;
  return bars.filter(b => b.date < today || (afterClose && b.date === today));
}

/**
 * Replay every unlabeled idea. The scheduler enters at the live price and shifts stop/target
 * by the same delta, so the replay does the same from the price at scan time.
 */
export async function labelPendingSwingIdeas(maxHoldDays: number): Promise<{ labeled: number; pending: number; invalid: number }> {
  const sb = getSupabase();
  const { data, error } = await sb
    .from('swing_idea_log')
    .select('id, scan_date, ticker, signal, price, entry_price, stop_loss, target_price')
    .is('outcome', null)
    .order('scan_date', { ascending: true })
    .limit(1000);
  if (error) throw new Error(`swing_idea_log read failed: ${error.message}`);
  const rows = (data ?? []) as IdeaRow[];

  const barsByTicker = new Map<string, DailyBar[] | null>();
  let labeled = 0, pending = 0, invalid = 0;
  const staleCutoff = new Date(Date.now() - MAX_PENDING_DAYS * 86_400_000).toISOString().slice(0, 10);

  for (const row of rows) {
    const markInvalid = async () => {
      await sb.from('swing_idea_log').update({ outcome: 'invalid', labeled_at: new Date().toISOString() }).eq('id', row.id);
      invalid++;
    };
    if (!row.entry_price || !row.stop_loss || !row.target_price || !(row.price > 0)) { await markInvalid(); continue; }

    if (!barsByTicker.has(row.ticker)) {
      const bars = await fetchDailyBars(row.ticker, '1y');
      barsByTicker.set(row.ticker, bars ? completedBars(bars) : null);
    }
    const bars = barsByTicker.get(row.ticker);
    const delta = row.price - row.entry_price;
    const sim = bars
      ? simulateSwingBracket(bars, {
          scanDate: row.scan_date, side: row.signal, entry: row.price,
          stop: row.stop_loss + delta, target: row.target_price + delta, maxHoldDays,
        })
      : null;

    if (!sim) {
      const sign = row.signal === 'BUY' ? 1 : -1;
      const levelsInvalid = (row.stop_loss - row.entry_price) * sign >= 0 || (row.target_price - row.entry_price) * sign <= 0;
      if (levelsInvalid || row.scan_date < staleCutoff) await markInvalid();
      else pending++;
      continue;
    }
    const { error: upErr } = await sb.from('swing_idea_log').update({
      outcome: sim.outcome,
      outcome_r: Number(sim.r.toFixed(3)),
      outcome_days: sim.days,
      labeled_at: new Date().toISOString(),
    }).eq('id', row.id);
    if (upErr) console.error(`[SwingIdeaLog] label update failed for ${row.ticker} ${row.scan_date}: ${upErr.message}`);
    else labeled++;
  }
  return { labeled, pending, invalid };
}

export interface LabeledIdeaRow {
  scan_date: string;
  ticker: string;
  signal: 'BUY' | 'SELL';
  source: string;
  confidence: number;
  stop_pct: number;
  rr1: number | null;
  outcome: string;
  outcome_r: number;
}

export async function fetchLabeledSwingIdeas(sinceDate?: string): Promise<LabeledIdeaRow[]> {
  const sb = getSupabase();
  let q = sb
    .from('swing_idea_log')
    .select('scan_date, ticker, signal, source, confidence, stop_pct, rr1, outcome, outcome_r')
    .in('outcome', ['target', 'stop', 'expiry'])
    .not('confidence', 'is', null)
    .not('stop_pct', 'is', null)
    .order('scan_date', { ascending: true })
    .limit(5000);
  if (sinceDate) q = q.gte('scan_date', sinceDate);
  const { data, error } = await q;
  if (error) throw new Error(`swing_idea_log read failed: ${error.message}`);
  return (data ?? []).map(r => ({
    ...r,
    confidence: Number(r.confidence),
    stop_pct: Number(r.stop_pct),
    rr1: r.rr1 == null ? null : Number(r.rr1),
    outcome_r: Number(r.outcome_r),
  })) as LabeledIdeaRow[];
}

let cached: { at: number; cal: SwingCalibration | null } | null = null;

/** Calibration over the last 180 days of labeled ideas; null if the table is missing or too thin. */
export async function loadSwingCalibration(): Promise<SwingCalibration | null> {
  if (cached && Date.now() - cached.at < CALIBRATION_CACHE_MS) return cached.cal;
  try {
    const since = new Date(Date.now() - CALIBRATION_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10);
    const rows = await fetchLabeledSwingIdeas(since);
    const cal = rows.length >= MIN_CALIBRATION_SAMPLES
      ? buildSwingCalibration(rows.map(r => ({ confidence: r.confidence, stopPct: r.stop_pct, win: r.outcome_r > 0 })))
      : null;
    cached = { at: Date.now(), cal };
    return cal;
  } catch (err) {
    console.error('[SwingIdeaLog] calibration load failed:', err instanceof Error ? err.message : err);
    cached = { at: Date.now(), cal: null };
    return null;
  }
}
