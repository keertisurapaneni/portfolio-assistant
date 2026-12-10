/**
 * NYSE session times in America/New_York, DST-aware.
 *
 * Early closes (1:00 PM ET) are hardcoded from the NYSE holiday calendar. Extend
 * EARLY_CLOSE_DATES each year — an unknown early close falls back to 4:00 PM.
 */

const ET = 'America/New_York';

export const MARKET_OPEN_MINUTES_ET = 9 * 60 + 30;
export const REGULAR_CLOSE_MINUTES_ET = 16 * 60;
export const EARLY_CLOSE_MINUTES_ET = 13 * 60;

// 2026: July 3 is the observed Independence Day holiday (closed, not early).
// 2027: Christmas Eve is the observed Christmas holiday (closed, not early); July 3 is a Saturday.
/** NYSE full-day closures. Extend each year. */
const MARKET_HOLIDAYS = new Set([
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19',
  '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18',
  '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
]);

const EARLY_CLOSE_DATES = new Set([
  '2026-11-27', // day after Thanksgiving
  '2026-12-24', // Christmas Eve
  '2027-11-26', // day after Thanksgiving
]);

const etPartsFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: ET,
  hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
  weekday: 'short',
});

function etParts(d: Date): { y: number; mo: number; day: number; h: number; mi: number; s: number; weekday: string } {
  const parts = etPartsFmt.formatToParts(d);
  const get = (t: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === t)?.value ?? '0';
  return {
    y: Number(get('year')), mo: Number(get('month')), day: Number(get('day')),
    h: Number(get('hour')), mi: Number(get('minute')), s: Number(get('second')),
    weekday: get('weekday'),
  };
}

/** ET calendar date as YYYY-MM-DD. */
export function getEtDateKey(d: Date = new Date()): string {
  const p = etParts(d);
  return `${p.y}-${String(p.mo).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** Minutes since ET midnight. */
export function getEtMinutes(d: Date = new Date()): number {
  const p = etParts(d);
  return p.h * 60 + p.mi;
}

function etOffsetMinutes(d: Date): number {
  const p = etParts(d);
  const asUtc = Date.UTC(p.y, p.mo - 1, p.day, p.h, p.mi, p.s);
  return Math.round((asUtc - Math.floor(d.getTime() / 1000) * 1000) / 60_000);
}

/** The instant at `minutesET` past midnight ET on `dateKey` (YYYY-MM-DD). */
export function etWallTimeToDate(dateKey: string, minutesET: number): Date {
  const [y, m, d] = dateKey.split('-').map(Number);
  const naive = Date.UTC(y, m - 1, d, 0, minutesET);
  let ts = naive - etOffsetMinutes(new Date(naive)) * 60_000;
  ts = naive - etOffsetMinutes(new Date(ts)) * 60_000;
  return new Date(ts);
}

export function isEarlyCloseDay(d: Date = new Date()): boolean {
  return EARLY_CLOSE_DATES.has(getEtDateKey(d));
}

/** 960 (4:00 PM ET) normally, 780 (1:00 PM ET) on NYSE early-close days. */
export function getMarketCloseMinutesET(d: Date = new Date()): number {
  return isEarlyCloseDay(d) ? EARLY_CLOSE_MINUTES_ET : REGULAR_CLOSE_MINUTES_ET;
}

/** Weekday regular session (9:30 → close). Full-day holidays are not modelled. */
export function isRegularSessionOpen(d: Date = new Date()): boolean {
  const { weekday } = etParts(d);
  if (weekday === 'Sat' || weekday === 'Sun') return false;
  const m = getEtMinutes(d);
  return m >= MARKET_OPEN_MINUTES_ET && m < getMarketCloseMinutesET(d);
}

export function isMarketHoliday(d: Date = new Date()): boolean {
  return MARKET_HOLIDAYS.has(getEtDateKey(d));
}
