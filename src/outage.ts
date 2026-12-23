import type { FamilyService } from './service.js';
import type { Store } from './db.js';
import { moment } from './service.js';

const MINUTE = 60000, HOUR = 60 * MINUTE;
/** Reconnects are routine. A notice is for an outage somebody may have to look at. */
const OUTAGE = 3 * HOUR;
/** How long what was said while WhatsApp was away takes to arrive over a new connection. */
const CATCH_UP = 2 * MINUTE;
/** A machine that was off is given time to connect before its own absence is reported. */
const START_UP = 10 * MINUTE;

const waStatus = (store: Store) => store.get<string>('wa:status', 'disabled');
const openedAt = (store: Store) => Date.parse(store.get('wa:lastConnected', '')) || null;
/** The last time everything said so far had reached us, or null before the first connection. */
const lastHeard = (store: Store) => store.get<number | null>('wa:heard', null) ?? openedAt(store);
/** Connected, but what was said meanwhile may still be on its way: worth waiting a moment for. */
export function catchingUp({ store }: FamilyService, now = Date.now()) {
  return waStatus(store) === 'connected' && now - (openedAt(store) ?? 0) < CATCH_UP;
}
/** Until when everything said in the groups has reached us. What was said later may still come. */
export function heardUntil(service: FamilyService, now = Date.now()): number {
  const { store, config } = service, status = waStatus(store);
  if (status === 'disabled' || (status === 'connected' && !catchingUp(service, now))) return now;
  return Math.max(Math.min(lastHeard(store) ?? now, now), now - config.alertMaxAgeHours * HOUR);
}
/**
 * Tells the parents once when their messages have stopped coming or being read, and once when
 * that is over: silence from this service otherwise looks the same as a quiet day.
 */
export function watchOutages(service: FamilyService, now = Date.now(), upFor = process.uptime() * 1000) {
  const { store, config } = service;
  const told = (name: string) => store.get<number | null>(`outage:${name}`, null);
  const begin = (name: string, since: number, notice: string) => {
    if (told(name) !== null || upFor < START_UP) return;
    store.transaction(() => {
      store.set(`outage:${name}`, since);
      for (const recipient of service.recipients) store.enqueue(`outage:${name}:${since}`, recipient, notice, false, false, now);
    });
  };
  const end = (name: string, notice: string | null) => {
    const since = told(name);
    if (since === null) return;
    store.transaction(() => {
      store.set(`outage:${name}`, null);
      for (const recipient of service.recipients) {
        // Over before its notice went out, through the night for example: nothing to tell.
        if (!store.cancel(`outage:${name}:${since}`, recipient) && notice) store.enqueue(`outage:${name}:${since}:over`, recipient, notice, true, false, now);
      }
    });
  };
  const status = waStatus(store);
  if (status === 'disabled') { end('wa', null); end('unlinked', null); }
  else if (status === 'connected') {
    if (!catchingUp(service, now)) {
      // Only forwards: after a power cut the clock may run behind until it is synchronised.
      store.set('wa:heard', Math.max(now, store.get('wa:heard', 0)));
      const over = '✅ WhatsApp снова на связи. Разбираю то, что накопилось.';
      end('wa', over); end('unlinked', over);
    }
  } else {
    const heard = lastHeard(store);
    // It replaces a notice of the other kind, because this one waits for the parents. Once
    // they are linking it again, they know.
    if (heard !== null && status.startsWith('needs_attention')) {
      end('wa', null);
      begin('unlinked', heard, `⚠️ WhatsApp отключил этого помощника, последняя связь была ${moment(config, heard)}. Сам он не подключится: /start → Состояние → «Подключить заново». Потом разберу то, что накопилось.`);
    } else if (heard !== null && now - heard >= OUTAGE && told('unlinked') === null) {
      begin('wa', heard, `⚠️ WhatsApp не на связи с ${moment(config, heard)}. Пробую подключиться снова. Когда получится, разберу то, что накопилось.`);
    }
  }
  const failing = store.get<number | null>('model:failingSince', null);
  if (failing === null) end('model', store.get('model:readAt', 0) > (told('model') ?? 0) ? '✅ Сообщения снова разбираются. Догоняю то, что накопилось.' : null);
  else if (now - failing >= OUTAGE) {
    begin('model', failing, `⚠️ Модель не отвечает с ${moment(config, failing)}, ждут разбора: ${store.pending(service.chatIds).length}. Уведомлений и сводок пока не будет. Когда заработает, разберу всё, что накопилось.`);
  }
}
