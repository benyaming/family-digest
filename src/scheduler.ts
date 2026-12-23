import { CronExpressionParser } from 'cron-parser';
import { catchingUp, heardUntil } from './outage.js';
import type { FamilyService } from './service.js';
import { ModelUnavailable } from './types.js';
export function nextRun(cron: string, timezone: string, after: number) {
  return CronExpressionParser.parse(cron, { tz: timezone, currentDate: new Date(after) }).next().getTime();
}
export class Scheduler {
  private running = false;
  constructor(private service: FamilyService) {}
  async tick(now = Date.now()) {
    if (this.running || !this.service.recipients.length) return;
    this.running = true;
    try {
      const { config, store } = this.service;
      for (const schedule of config.digests) {
        const key = `schedule:${schedule.name}`;
        const signature = `${schedule.cron}:${config.timezone}`;
        let state = store.get(key, { signature, next: nextRun(schedule.cron, config.timezone, now), from: 0, retryAt: 0, attempts: 0 });
        if (state.signature !== signature) state = { ...state, signature, next: nextRun(schedule.cron, config.timezone, now), retryAt: 0, attempts: 0 };
        store.set(key, state);
        if (now < state.next || now < state.retryAt) continue;
        if (catchingUp(this.service, now)) continue;
        // What WhatsApp has not delivered yet belongs to the next digest.
        const to = heardUntil(this.service, now), next = nextRun(schedule.cron, config.timezone, now);
        const from = state.from || to - config.initialDigestHours * 3600000;
        if (from >= to) { store.set(key, { ...state, next, retryAt: 0, attempts: 0 }); continue; }
        try {
          const summary = await this.service.summarize(from, to);
          store.transaction(() => {
            if (summary.messageCount) for (const recipient of this.service.recipients) store.enqueue(`digest:${schedule.name}:${state.next}`, recipient, summary.text, true, false, now);
            store.set(key, { signature, next, from: to, retryAt: 0, attempts: 0 });
            store.set(`${key}:error`, null);
          });
        } catch (error) {
          if (error instanceof ModelUnavailable || store.get('model:failingSince', null) !== null) {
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
          const notice = `⚠️ Сводка «${schedule.name}» не сформирована за период ${at(from)} — ${at(to)} (попыток: ${attempts}). Период пропущен, следующая сводка выйдет по расписанию. Сообщения сохранены: запросите их командой /summary за нужный период.`;
          store.transaction(() => {
            store.set(key, { signature, next, from: to, retryAt: 0, attempts: 0 });
            store.set(`${key}:error`, `Digest failed ${attempts} time(s); the period was skipped to keep later digests running. Check model configuration and message limits.`);
            for (const recipient of this.service.recipients) store.enqueue(`digest-skipped:${schedule.name}:${state.next}`, recipient, notice, false, false, now);
          });
        }
      }
    } finally { this.running = false; }
  }
}
