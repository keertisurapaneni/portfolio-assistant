/**
 * Economic Event Calendar Gate
 *
 * High-impact US releases (FOMC, CPI, NFP, PCE, ISM, Fed chair) spike price in the
 * minutes around the release and stop out good entries. New scanner entries are blocked
 * from BLACKOUT_BEFORE_MIN before to BLACKOUT_AFTER_MIN after each release.
 *
 * Source: Forex Factory weekly feed (free; country, impact and ET timestamp per event).
 * Finnhub's /calendar/economic is a paid endpoint — our key returns 403, so the previous
 * Finnhub-based version of this gate never fired.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const FEED_URL = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';
const CACHE_MS = 60 * 60 * 1000;
/** The feed rate-limits aggressively (HTTP 429); retry sooner after a failure. */
const RETRY_MS = 10 * 60 * 1000;
/** Survives restarts so a restart doesn't refetch or lose the week's events. */
const DISK_CACHE = join(tmpdir(), 'auto-trader-econ-calendar.json');
export const BLACKOUT_BEFORE_MIN = 5;
export const BLACKOUT_AFTER_MIN = 15;
/** Press conferences and speeches move price for their whole duration (~1 hour). */
const LIVE_EVENT_AFTER_MIN = 60;
const LIVE_EVENT = /press conference|speaks|testifies/i;

export interface EconEvent {
  title: string;
  /** Epoch ms. */
  at: number;
  /** ISO timestamp as published (ET offset). */
  date: string;
}

export interface EconDayProfile {
  isHighImpact: boolean;
  events: EconEvent[];
}

let _cache: { at: number; ok: boolean; events: EconEvent[] } | null = null;
let _warned = false;

function readDiskCache(): { at: number; events: EconEvent[] } | null {
  try {
    const c = JSON.parse(readFileSync(DISK_CACHE, 'utf8'));
    return Array.isArray(c?.events) && typeof c.at === 'number' ? c : null;
  } catch { return null; }
}

/** This week's high-impact US events. Refreshed hourly; falls back to the last good copy (fail-open when none). */
export async function getHighImpactUsEvents(): Promise<EconEvent[]> {
  if (!_cache) {
    const disk = readDiskCache();
    if (disk) _cache = { ...disk, ok: true };
  }
  if (_cache && Date.now() - _cache.at < (_cache.ok ? CACHE_MS : RETRY_MS)) return _cache.events;
  try {
    const res = await fetch(FEED_URL, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PortfolioAssistant/1.0)' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json() as Array<{ title: string; country: string; date: string; impact: string }>;
    const events = data
      .filter(e => e.country === 'USD' && e.impact === 'High')
      .map(e => ({ title: e.title, date: e.date, at: Date.parse(e.date) }))
      .filter(e => Number.isFinite(e.at));
    _cache = { at: Date.now(), ok: true, events };
    _warned = false;
    try { writeFileSync(DISK_CACHE, JSON.stringify({ at: _cache.at, events })); } catch { /* cache is best-effort */ }
    return events;
  } catch (err) {
    const events = _cache?.events ?? [];
    if (!_warned) {
      console.warn(`[EconCalendar] Feed fetch failed (${err instanceof Error ? err.message : err}) — ` +
        (events.length ? `using last good copy (${events.length} events)` : 'news blackout off until it recovers'));
    }
    _warned = true;
    _cache = { at: Date.now(), ok: false, events };
    return events;
  }
}

function etDate(ms: number): string {
  return new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
}

export async function getEconDayProfile(now = Date.now()): Promise<EconDayProfile> {
  const today = etDate(now);
  const events = (await getHighImpactUsEvents()).filter(e => etDate(e.at) === today);
  return { isHighImpact: events.length > 0, events };
}

/** The release whose blackout window contains `now`, if any. */
export async function getActiveNewsBlackout(now = Date.now()): Promise<EconEvent | null> {
  const events = await getHighImpactUsEvents();
  return events.find(e => {
    const afterMin = LIVE_EVENT.test(e.title) ? LIVE_EVENT_AFTER_MIN : BLACKOUT_AFTER_MIN;
    return now >= e.at - BLACKOUT_BEFORE_MIN * 60_000 && now <= e.at + afterMin * 60_000;
  }) ?? null;
}
