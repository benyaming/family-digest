import { CronExpressionParser } from 'cron-parser';
import type { Config } from './config.js';

// The days of Yom Tov as they are kept in Israel, by their civil date.
const YOM_TOV = new Set(['1 Tishri', '2 Tishri', '10 Tishri', '15 Tishri', '22 Tishri', '15 Nisan', '21 Nisan', '6 Sivan']);
const hebrewDate = new Intl.DateTimeFormat('en-u-ca-hebrew', { timeZone: 'UTC', day: 'numeric', month: 'long' });
/** The calendar day a finite instant falls on in a timezone, as 2026-12-31. Such days compare as text. */
export const dayOf = (at: number, timezone: string) => new Intl.DateTimeFormat('en-CA', { timeZone: timezone, dateStyle: 'short' }).format(at);
export const hourOf = (at: number, timezone: string) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', hourCycle: 'h23' }).format(at));
/** The day so many days after another. */
export const dayAfter = (day: string, days = 1) => new Date(Date.parse(`${day}T12:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
/** Whether a day is Shabbat or Yom Tov, or the day before one. */
export function isRestDay(at: number, timezone: string) {
  // Noon of the civil date in UTC, so that the next day is 24 hours later whatever the clocks do.
  const noon = Date.parse(`${dayOf(at, timezone)}T12:00:00Z`);
  return [noon, noon + 86400000].some(day => new Date(day).getUTCDay() === 6 || YOM_TOV.has(hebrewDate.format(day)));
}
export function isQuiet(c: Config, now: number): boolean {
  const hour = hourOf(now, c.timezone);
  const { start, end } = c.quietHours;
  return start === end ? false : start < end ? hour >= start && hour < end : hour >= start || hour < end;
}
export function nextRun(cron: string, timezone: string, after: number) {
  return CronExpressionParser.parse(cron, { tz: timezone, currentDate: new Date(after) }).next().getTime();
}
/** The latest time a schedule named, up to now. */
export function lastRun(cron: string, timezone: string, now: number) {
  return CronExpressionParser.parse(cron, { tz: timezone, currentDate: new Date(now + 1000) }).prev().getTime();
}
/** Whether a digest written now is left out. One written in quiet hours is sent when they end, and that may be on a rest day. */
export function isSkipped(c: Config, now: number) {
  if (!c.skipRestDays) return false;
  let sent = now;
  while (isQuiet(c, sent)) sent += 900000;
  return isRestDay(sent, c.timezone);
}
/** The hour from which a day is over for a digest: what was on it has been. */
export const EVENING = 18;
/**
 * The days a digest written now is the last one to speak of beforehand: from tomorrow, or from
 * today while it is not evening yet, to the day of the next digest. That one comes in the
 * evening, when its own day is over.
 */
export function daysAhead(c: Config, now: number): { first: string; last: string } {
  const today = dayOf(now, c.timezone), first = hourOf(now, c.timezone) >= EVENING ? dayAfter(today) : today;
  let last = dayAfter(today);
  const next = c.digests.map(({ cron }) => {
    let at = nextRun(cron, c.timezone, now);
    // Three rest days in a row is the most there is, and a schedule may name fewer days than all.
    for (let i = 0; i < 100 && isSkipped(c, at); i++) at = nextRun(cron, c.timezone, at);
    return at;
  }).sort((a, b) => a - b)[0];
  if (next !== undefined) { const day = dayOf(next, c.timezone); if (day > last) last = day; }
  return { first, last };
}
