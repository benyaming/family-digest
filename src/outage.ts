import type { FamilyService } from './service.js';
import type { Store } from './db.js';
import { isQuiet } from './calendar.js';
import { moment } from './service.js';

const MINUTE = 60000, HOUR = 60 * MINUTE;
/** Reconnects are routine. A notice is for an outage somebody may have to look at. */
const OUTAGE = 3 * HOUR;
/** How long what was said while WhatsApp was away takes to arrive over a new connection. */
const CATCH_UP = 2 * MINUTE;
/** A machine that was off is given time to connect before its own absence is reported. */
const START_UP = 10 * MINUTE;

/** That an outage is over, and who was told of it. */
interface News { key: string; notice: string; warned: string[] }
/** The last time everything said so far had reached us, or null before the first connection. */
export const lastHeard = (store: Store) => store.get<number | null>('wa:heard', null) ?? (Date.parse(store.get('wa:lastConnected', '')) || null);
/**
 * Tells the parents once when their messages have stopped coming or being read, and once when
 * that is over: silence from this service otherwise looks the same as a quiet day.
 */
export function watchOutages(service: FamilyService, now = Date.now(), upFor = process.uptime() * 1000) {
  const { store, config } = service;
  const told = (name: string) => store.get<number | null>(`outage:${name}`, null);
  const over = (name: string) => `outage:over:${name === 'model' ? name : 'wa'}`;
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
      // Over before its notice went out, through the night for example: nothing to tell.
      const warned = service.recipients.filter(recipient => !store.cancel(`outage:${name}:${since}`, recipient));
      const before = store.get<News | null>(over(name), null)?.warned ?? [];
      if (notice && warned.length) store.set(over(name), { key: `outage:${name}:${since}:over`, notice, warned: [...new Set([...before, ...warned])] });
    });
  };
  /** Good news waits for the morning here and not in the queue: by then it may no longer be true. */
  const allClear = (name: string) => {
    const news = store.get<News | null>(over(name), null);
    if (!news || isQuiet(config, now)) return;
    store.transaction(() => {
      store.set(over(name), null);
      for (const recipient of news.warned) store.enqueue(news.key, recipient, news.notice, true, false, now);
    });
  };
  const status = store.get<string>('wa:status', 'disabled');
  if (status === 'disabled') { end('wa', null); end('unlinked', null); if (store.get(over('wa'), null)) store.set(over('wa'), null); }
  else if (status === 'connected') {
    if (now - Date.parse(store.get('wa:lastConnected', '')) >= CATCH_UP) {
      // Only forwards: after a power cut the clock may run behind until it is synchronised.
      store.set('wa:heard', Math.max(now, store.get('wa:heard', 0)));
      for (const name of ['wa', 'unlinked']) end(name, '✅ WhatsApp снова на связи. Разбираю то, что накопилось.');
      allClear('wa');
    }
  } else {
    // While a device is being linked there is nothing to report, and once it is, its own first
    // connection counts, not when the one before it was last heard.
    const last = lastHeard(store), opened = Date.parse(store.get('wa:lastConnected', '')) || null;
    const heard = last === store.get('wa:missedSince', null) ? opened : last;
    // What was told about the device before it says nothing about this one.
    for (const name of ['wa', 'unlinked']) if (heard !== null && heard > (told(name) ?? heard)) end(name, null);
    // It replaces a notice of the other kind, because this one waits for the parents.
    if (heard !== null && status.startsWith('needs_attention')) {
      end('wa', null);
      begin('unlinked', heard, `⚠️ WhatsApp отключил этого помощника, последняя связь была ${moment(config, heard)}. Сам он не подключится: /start → Состояние → «Подключить заново». Потом разберу то, что накопилось.`);
    } else if (heard !== null && now - heard >= OUTAGE && told('unlinked') === null) {
      begin('wa', heard, `⚠️ WhatsApp не на связи с ${moment(config, heard)}. Пробую подключиться снова. Когда получится, разберу то, что накопилось.`);
    }
  }
  const failing = store.get<number | null>('model:failingSince', null);
  if (failing === null) { end('model', '✅ Модель снова отвечает. Разбираю то, что накопилось.'); allClear('model'); }
  else if (now - failing >= OUTAGE) {
    begin('model', failing, `⚠️ Модель не отвечает с ${moment(config, failing)}, ждут разбора: ${store.pending(service.chatIds).length}. Уведомлений и сводок пока не будет. Когда заработает, разберу всё, что накопилось.`);
  }
}
