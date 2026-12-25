import { CronExpressionParser } from 'cron-parser';
import { isQuiet, type FamilyService } from './service.js';
// The days of Yom Tov as they are kept in Israel, by their civil date.
const YOM_TOV = new Set(['1 Tishri', '2 Tishri', '10 Tishri', '15 Tishri', '22 Tishri', '15 Nisan', '21 Nisan', '6 Sivan']);
const hebrewDate = new Intl.DateTimeFormat('en-u-ca-hebrew', { timeZone: 'UTC', day: 'numeric', month: 'long' });
/** Whether a day is Shabbat or Yom Tov, or the day before one. */
export function isRestDay(at: number, timezone: string) {
  // Noon of the civil date in UTC, so that the next day is 24 hours later whatever the clocks do.
  const noon = Date.parse(`${new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(at)}T12:00:00Z`);
  return [noon, noon + 86400000].some(day => new Date(day).getUTCDay() === 6 || YOM_TOV.has(hebrewDate.format(day)));
}
export function nextRun(cron: string, timezone: string, after: number) {
  return CronExpressionParser.parse(cron, { tz: timezone, currentDate: new Date(after) }).next().getTime();
}
export class Scheduler {
  private running = false;
  constructor(private service: FamilyService) {
    // Written by a version that went by the time a message was said. Whatever arrives from here
    // on, when WhatsApp connects, is new to the next digest.
    const { config, store } = service;
    for (const { name } of config.digests) {
      const state = store.get<object | null>(`schedule:${name}`, null);
      if (state && !('seen' in state)) store.set(`schedule:${name}`, { ...state, seen: store.lastArrived() });
    }
  }
  async tick(now = Date.now()) {
    if (this.running || !this.service.recipients.length) return;
    this.running = true;
    try {
      const { config, store } = this.service;
      for (const schedule of config.digests) {
        const key = `schedule:${schedule.name}`;
        const signature = `${schedule.cron}:${config.timezone}`;
        let state = store.get<{ signature: string; next: number; from: number; seen?: number; readUpTo?: number; retryAt: number; attempts: number }>(key, { signature, next: nextRun(schedule.cron, config.timezone, now), from: 0, retryAt: 0, attempts: 0 });
        if (state.signature !== signature) state = { ...state, signature, next: nextRun(schedule.cron, config.timezone, now), retryAt: 0, attempts: 0 };
        const from = state.from || now - config.initialDigestHours * 3600000;
        if (now >= state.next && config.skipRestDays) {
          // One written in quiet hours is sent when they end, and that may be on a rest day.
          let sent = now;
          while (isQuiet(config, sent)) sent += 900000;
          // What it would have covered goes into the next one.
          if (isRestDay(sent, config.timezone)) state = { ...state, from, next: nextRun(schedule.cron, config.timezone, now), retryAt: 0, attempts: 0 };
        }
        store.set(key, state);
        if (now < state.next || now < state.retryAt) continue;
        // WhatsApp may deliver a message days after it was said. What arrives after this digest
        // belongs to the next one, whenever it was said, and so does an attachment read after it.
        const seen = store.lastArrived(), readUpTo = store.lastRead(), next = nextRun(schedule.cron, config.timezone, now);
        try {
          const summary = await this.service.summarize(from, now, undefined, state.seen, state.readUpTo);
          store.transaction(() => {
            if (summary.messageCount) for (const recipient of this.service.recipients) store.enqueueRich(`digest:${schedule.name}:${state.next}`, recipient, summary.parts, true, false, now);
            store.set(key, { signature, next, from: now, seen, readUpTo, retryAt: 0, attempts: 0 });
            store.set(`${key}:error`, null);
          });
        } catch (error) {
          if (await this.service.modelAway(error, now)) {
            // The model is at fault and not the period, so it is not given up.
            store.set(key, { ...state, from, retryAt: now + 900000 });
            store.set(`${key}:error`, 'The model is unavailable; the digest waits for it.');
            continue;
          }
          const attempts = (state.attempts || 0) + 1;
          if (attempts < config.maxDigestAttempts) {
            store.set(key, { ...state, from, retryAt: now + 300000, attempts });
            store.set(`${key}:error`, `Digest failed ${attempts} time(s); retry in five minutes. Check model configuration and message limits.`);
            continue;
          }
          // Some failures never clear on their own — an oversized window only grows as it
          // waits. Give the period up so later digests still run, and say so rather than
          // dropping it quietly; the messages themselves stay searchable via /summary.
          const at = (ts: number) => new Intl.DateTimeFormat('ru-RU', { timeZone: config.timezone, dateStyle: 'short', timeStyle: 'short' }).format(ts);
          const notice = `⚠️ Сводка «${schedule.name}» не сформирована за период ${at(from)} — ${at(now)} (попыток: ${attempts}). Период пропущен, следующая сводка выйдет по расписанию. Сообщения сохранены: запросите их командой /summary за нужный период.`;
          store.transaction(() => {
            store.set(key, { signature, next, from: now, seen, readUpTo, retryAt: 0, attempts: 0 });
            store.set(`${key}:error`, `Digest failed ${attempts} time(s); the period was skipped to keep later digests running. Check model configuration and message limits.`);
            for (const recipient of this.service.recipients) store.enqueue(`digest-skipped:${schedule.name}:${state.next}`, recipient, notice, false, false, now);
          });
        }
      }
    } finally { this.running = false; }
  }
}
