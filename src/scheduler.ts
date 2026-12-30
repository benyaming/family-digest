import { dayOf, isSkipped, lastRun, nextRun } from './calendar.js';
import type { FamilyService } from './service.js';

/** How long a digest waits for a model that is away before what is due the next day is told without it. */
const REMIND_AFTER = 3600000;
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
        // Told without the model when there is no digest to tell it in: once for every evening there
        // should have been one, for an outage may outlast the next.
        const slot = lastRun(schedule.cron, config.timezone, now);
        const remind = () => {
          const parts = this.service.reminders(now);
          if (parts.length) for (const recipient of this.service.recipients) store.enqueueRich(`reminders:${schedule.name}:${slot}`, recipient, parts, false, false, now);
        };
        // What it would have covered goes into the next one. One that was due earlier this evening,
        // before the rest days began, was the last to speak of them.
        if (now >= state.next && isSkipped(config, now) && !isSkipped(config, state.next) && dayOf(state.next, config.timezone) === dayOf(now, config.timezone)) remind();
        if (now >= state.next && isSkipped(config, now)) state = { ...state, from, next: nextRun(schedule.cron, config.timezone, now), retryAt: 0, attempts: 0 };
        store.set(key, state);
        if (now < state.next || now < state.retryAt) continue;
        // WhatsApp may deliver a message days after it was said. What arrives after this digest
        // belongs to the next one, whenever it was said, and so does an attachment read after it.
        const seen = store.lastArrived(), readUpTo = store.lastRead(), next = nextRun(schedule.cron, config.timezone, now);
        try {
          const summary = await this.service.summarize(from, now, undefined, state.seen, state.readUpTo, state.attempts + 1 >= config.maxDigestAttempts);
          store.transaction(() => {
            if (summary.messageCount || summary.due) for (const recipient of this.service.recipients) store.enqueueRich(`digest:${schedule.name}:${state.next}`, recipient, summary.parts, true, false, now);
            store.replan(summary.plan);
            store.set(key, { signature, next, from: now, seen, readUpTo, retryAt: 0, attempts: 0 });
            store.set(`${key}:error`, null);
          });
        } catch (error) {
          if (await this.service.modelAway(error, now)) {
            // The model is at fault and not the period, so it is not given up.
            store.transaction(() => {
              if (now >= slot + REMIND_AFTER) remind();
              store.set(key, { ...state, from, retryAt: now + 900000 });
              store.set(`${key}:error`, 'The model is unavailable; the digest waits for it.');
            });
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
            remind();
            store.replan(this.service.unread());
          });
        }
      }
    } finally { this.running = false; }
  }
}
