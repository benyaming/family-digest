import test from 'node:test';
import assert from 'node:assert/strict';
import { heardUntil, watchOutages } from '../src/outage.js';
import { Scheduler } from '../src/scheduler.js';
import { ModelUnavailable, type Message } from '../src/types.js';
import { proto } from '@whiskeysockets/baileys';
import { Telegram } from '../src/telegram.js';
import { sqliteAuth, WhatsApp } from '../src/whatsapp.js';
import { setup, fixture, now, group, analysis } from './helpers.js';

const minute = 60000, hour = 60 * minute, day = 24 * hour, awake = hour;
type Service = ReturnType<typeof setup>['service'];
const texts = (service: Service) => service.store.db.prepare("SELECT text FROM outbox WHERE chat_id='111' ORDER BY rowid").all().map(r => String(r.text));
const sent = (service: Service) => service.store.db.exec('UPDATE outbox SET sent_at=1');
function whatsapp(service: Service, status: string, openedAt = 0) {
  service.store.set('wa:status', status);
  if (openedAt) service.store.set('wa:lastConnected', new Date(openedAt).toISOString());
}

test('a WhatsApp outage is told once, hours in, and once when it is over', () => {
  for (const [status, away, upFor, expected] of [
    ['reconnecting', 2.9 * hour, awake, null],
    ['reconnecting', 3 * hour, awake, /^⚠️ WhatsApp не на связи с 7 сентября в 15:00\. Пробую/],
    ['connecting', 3 * hour, awake, /не на связи/],
    ['connection_failed', 3 * hour, awake, /не на связи/],
    ['scan_qr', 3 * hour, awake, /не на связи/],
    // The machine itself was off: it is about to connect.
    ['connecting', 30 * hour, 9 * minute, null],
    ['disabled', 30 * hour, awake, null],
    // It has just come back, and what was said meanwhile is arriving.
    ['connected', 30 * hour, awake, null],
  ] as const) {
    const { service, store } = setup();
    whatsapp(service, 'connected', now - day);
    watchOutages(service, now, awake);
    const at = now + away;
    whatsapp(service, status, status === 'connected' ? at - minute : 0);
    for (const later of [0, minute, 5 * hour]) if (expected || !later) watchOutages(service, at + later, upFor);
    if (!expected) { assert.deepEqual(texts(service), [], status); store.close(); continue; }
    assert.equal(texts(service).length, 1, status);
    assert.match(texts(service)[0]!, expected);
    sent(service);
    // Trying again is not being back, and neither are the first moments of a connection.
    whatsapp(service, 'connecting'); watchOutages(service, at + 6 * hour, awake);
    whatsapp(service, 'connected', at + 7 * hour); watchOutages(service, at + 7 * hour + minute, awake);
    assert.equal(texts(service).length, 1, status);
    for (const later of [2, 3]) watchOutages(service, at + 7 * hour + later * minute, awake);
    assert.equal(texts(service).length, 2, status);
    assert.match(texts(service)[1]!, /^✅ WhatsApp снова на связи/);
    store.close();
  }
});
test('an unlinked device is told at once, also in the middle of an outage, and linking it again ends both', () => {
  for (const [code, earlier] of [[401, false], [440, false], [401, true]] as const) {
    const { service, store } = setup();
    whatsapp(service, 'connected', now - day); watchOutages(service, now, awake);
    if (earlier) { whatsapp(service, 'reconnecting'); watchOutages(service, now + 3 * hour, awake); sent(service); }
    whatsapp(service, `needs_attention:${code}`);
    for (const at of [3 * hour + minute, 9 * hour]) watchOutages(service, now + at, awake);
    assert.equal(texts(service).length, earlier ? 2 : 1);
    assert.match(texts(service).at(-1)!, /^⚠️ WhatsApp отключил этого помощника, последняя связь была 7 сентября в 15:00\. .*«Подключить заново»/);
    sent(service);
    // While they are linking it, hours after it was last heard, there is nothing to tell them.
    for (const [i, status] of ['connecting', 'scan_qr', 'reconnecting', 'connecting'].entries()) { whatsapp(service, status); watchOutages(service, now + 9 * hour + i * minute, awake); }
    whatsapp(service, 'connected', now + 10 * hour);
    for (const at of [10 * hour + minute, 11 * hour, 12 * hour]) watchOutages(service, now + at, awake);
    // Unlinked again another day, they are told again.
    whatsapp(service, `needs_attention:${code}`); watchOutages(service, now + 2 * day, awake);
    assert.deepEqual(texts(service).map(t => t.slice(0, 1)), [...(earlier ? ['⚠', '⚠', '✅'] : ['⚠', '✅']), '⚠']);
    store.close();
  }
});
test('a queued warning about reconnecting does not contradict the one that asks for a new link', () => {
  const { service, store } = setup();
  whatsapp(service, 'connected', now - day); watchOutages(service, now, awake);
  whatsapp(service, 'reconnecting'); watchOutages(service, now + 3 * hour, awake);
  whatsapp(service, 'needs_attention:401'); watchOutages(service, now + 4 * hour, awake);
  assert.equal(texts(service).length, 1); assert.match(texts(service)[0]!, /Подключить заново/); store.close();
});
test('an outage that ends before its notice went out is not told at all, nor is a switched-off WhatsApp', () => {
  for (const [end, delivered, expected] of [['connected', false, 0], ['connected', true, 2], ['disabled', false, 0], ['disabled', true, 1]] as const) {
    const { service, store } = setup();
    whatsapp(service, 'connected', now - day); watchOutages(service, now, awake);
    whatsapp(service, 'reconnecting'); watchOutages(service, now + 4 * hour, awake);
    assert.equal(texts(service).length, 1);
    if (delivered) sent(service);
    whatsapp(service, end, now + 5 * hour); watchOutages(service, now + 6 * hour, awake);
    assert.equal(texts(service).length, expected, `${end} ${delivered}`);
    store.close();
  }
});
test('a service that was never linked reports no outage', () => {
  const { service, store } = setup();
  whatsapp(service, 'scan_qr');
  for (const at of [now, now + day]) watchOutages(service, at, awake);
  assert.deepEqual(texts(service), []); store.close();
});
test('a version that did not keep the time yet goes by the last connection', () => {
  const { service, store } = setup();
  whatsapp(service, 'needs_attention:401', now - 5 * hour); watchOutages(service, now, awake);
  assert.equal(heardUntil(service, now), now - 5 * hour);
  assert.match(texts(service)[0]!, /последняя связь была 7 сентября в 10:00/); store.close();
});
test('a clock running behind neither moves back what was heard nor hides it', () => {
  const { service, store } = setup();
  whatsapp(service, 'connected', now - day); watchOutages(service, now, awake);
  whatsapp(service, 'connected', now - day - 3 * hour); watchOutages(service, now - 3 * hour, awake);
  whatsapp(service, 'connecting');
  assert.equal(heardUntil(service, now + hour), now);
  assert.equal(heardUntil(service, now - hour), now - hour, 'never ahead of the clock');
  assert.equal(heardUntil(service, now + 30 * day), now + 16 * day, 'and never further back than messages are read');
  store.close();
});
test('a model outage is told once with what waits, and once when messages are read again', async () => {
  let down = true;
  const { service, store } = setup({ analyze: async messages => { if (down) throw new ModelUnavailable('down'); return { overview: '', memories: [], findings: [] }; } });
  service.ingest([fixture('a'), fixture('b')]);
  for (const at of [0, hour, 2.9 * hour]) { await assert.rejects(service.analyzePending(now + at)); watchOutages(service, now + at, awake); }
  assert.deepEqual(texts(service), []);
  watchOutages(service, now + 3 * hour, 9 * minute);
  assert.deepEqual(texts(service), [], 'a machine that has just started asks first');
  for (const at of [3, 4]) watchOutages(service, now + at * hour, awake);
  assert.equal(texts(service).length, 1);
  assert.match(texts(service)[0]!, /^⚠️ Модель не отвечает с 7 сентября в 15:00, ждут разбора: 2\./);
  sent(service); down = false;
  await service.analyzePending(now + 5 * hour);
  for (const at of [5, 6]) watchOutages(service, now + at * hour, awake);
  assert.equal(texts(service).length, 2);
  assert.match(texts(service)[1]!, /^✅ Сообщения снова разбираются/); store.close();
});
test('an outage is a model that does not answer, not one that cannot read a message', async () => {
  for (const [error, expected] of [[new Error('Model API returned HTTP 400'), null], [new DOMException('timed out', 'TimeoutError'), now], [new ModelUnavailable('HTTP 503'), now]] as const) {
    const { service, store } = setup({ analyze: async () => { throw error; } });
    service.ingest([fixture('a')]);
    await assert.rejects(service.analyzePending(now));
    assert.equal(store.get('model:failingSince', null), expected, error.message); store.close();
  }
});
test('neither a bad answer nor a timeout after an outage lets a chat go on without its message', async () => {
  for (const error of [new Error('Model returned empty or truncated output'), new DOMException('timed out', 'TimeoutError')]) {
    let fail: Error | null = new ModelUnavailable('down'); const read: string[] = [];
    const { service, store } = setup({ analyze: async messages => { if (fail) throw fail; read.push(messages[0]!.external_id); return { overview: '', memories: [], findings: [] }; } });
    service.ingest([fixture('trip', { timestamp: now - 3000 }), fixture('off', { timestamp: now - 2000 })]);
    for (let i = 0; i < 90; i++) await assert.rejects(service.analyzePending(now + i * minute));
    fail = error;
    for (let i = 90; i < 92; i++) await assert.rejects(service.analyzePending(now + i * minute));
    fail = null; await service.analyzePending(now + 92 * minute);
    assert.deepEqual(read, ['trip', 'off'], error.message); store.close();
  }
});
test('one message the model cannot read is tried ever more rarely and is not an outage', async () => {
  const tried: number[] = [];
  let at = now;
  const { service, store } = setup({ analyze: async messages => {
    if (messages[0]!.external_id === 'bad') { tried.push((at - now) / minute); throw new Error('timeout'); }
    return { overview: '', memories: [], findings: [] };
  } });
  service.ingest([fixture('bad')]);
  for (let i = 0; i <= 300; i++) { at = now + i * minute; if (i === 10) service.ingest([fixture('good')]); await service.analyzePending(at).catch(() => {}); watchOutages(service, at, awake); }
  assert.deepEqual(tried, [0, 1, 2, 3, 5, 9, 17, 33, 65, 125, 185, 245]);
  assert.deepEqual(texts(service), []); store.close();
});
test('after a model outage of hours a chat is still read in order, whenever it comes back', async () => {
  let down = true, asked = 0; const read: string[] = [];
  // It comes back between two requests of one pass.
  const { service, store } = setup({ analyze: async messages => { if (down && ++asked === 201) down = false; else if (down) throw new ModelUnavailable('down'); read.push(messages[0]!.external_id); return { overview: '', memories: [], findings: [] }; } });
  service.ingest([fixture('a', { timestamp: now - 3000 }), fixture('b', { timestamp: now - 2000 }), fixture('c', { timestamp: now - 1000 })]);
  for (let i = 0; i < 200; i++) await service.analyzePending(now + i * minute).catch(() => {});
  assert.equal(asked, 200, 'and nothing behind the first one was asked about');
  await service.analyzePending(now + 200 * minute);
  assert.deepEqual(read, ['a', 'b', 'c']); store.close();
});
test('a queue that emptied by age ends the outage without claiming that the model is back', async () => {
  const { service, store } = setup({ analyze: async () => { throw new ModelUnavailable('down'); } });
  service.ingest([fixture('a')]);
  await assert.rejects(service.analyzePending(now)); watchOutages(service, now + 3 * hour, awake);
  assert.equal(texts(service).length, 1); sent(service);
  await service.analyzePending(now + 15 * day); watchOutages(service, now + 15 * day, awake);
  assert.equal(store.get('model:failingSince', null), null);
  assert.equal(texts(service).length, 1); store.close();
});
test('news from an earlier day says when it was written', async () => {
  for (const [said, expected] of [[now - minute, null], [now - 2 * day, 'Написано 5 сентября в 15:00.']] as const) {
    const { service, store } = setup();
    service.ingest([fixture('a', { timestamp: said })]);
    await service.analyzePending(now);
    const [text] = texts(service);
    assert.equal(text!.split('\n').at(-1), expected ?? 'Взять воду и головной убор.');
    assert.doesNotMatch(String(store.db.prepare('SELECT told FROM events').get()!.told), /Написано/, 'it is about the message, not the event');
    store.close();
  }
});
test('a digest leaves what WhatsApp has not delivered yet to the next one, and tells nothing twice', async () => {
  const due = Date.parse('2026-09-07T17:00:00Z'), cut = due - 5 * hour;
  for (const [status, openedAt, first, second] of [
    ['connected', due - day, ['early', 'late'], []],
    // Back a minute before: it waits until everything has arrived.
    ['connected', due - minute, ['early', 'late'], []],
    ['reconnecting', 0, ['early'], ['late']], ['needs_attention:401', 0, ['early'], ['late']], ['disabled', 0, ['early', 'late'], []],
  ] as const) {
    let read: string[] = [];
    const { service, store } = setup({ analyze: async messages => { read.push(...messages.map((m: Message) => m.external_id)); return analysis(messages); } });
    const scheduler = new Scheduler(service);
    await scheduler.tick(due - 6 * hour);
    whatsapp(service, 'connected', due - day); watchOutages(service, cut, awake);
    service.ingest([fixture('early', { timestamp: cut - hour }), fixture('late', { timestamp: cut + hour })]);
    whatsapp(service, status, openedAt);
    for (let at = due; at < due + 5 * minute; at += minute) await scheduler.tick(at);
    assert.deepEqual(read, first, `${status} ${openedAt}`);
    read = [];
    whatsapp(service, 'connected', due + hour);
    await scheduler.tick(due + day);
    assert.deepEqual(read, second, `${status} ${openedAt}`);
    store.close();
  }
});
test('days without WhatsApp give no digest, and the first one after them has all of it', async () => {
  const due = Date.parse('2026-09-07T17:00:00Z'); const read: string[] = [];
  const { service, store } = setup({ analyze: async messages => { read.push(...messages.map((m: Message) => m.external_id)); return analysis(messages); } });
  const scheduler = new Scheduler(service);
  await scheduler.tick(due - hour);
  whatsapp(service, 'connected', due - day); watchOutages(service, due - 2 * hour, awake);
  whatsapp(service, 'reconnecting');
  for (const days of [0, 1, 2]) await scheduler.tick(due + days * day);
  assert.equal(store.get<any>('schedule:evening', null).next, due + 3 * day);
  whatsapp(service, 'connected', due + 2 * day + hour);
  service.ingest([fixture('during', { timestamp: due - hour }), fixture('later', { timestamp: due + 40 * hour })]);
  await scheduler.tick(due + 3 * day);
  assert.deepEqual(read, ['during', 'later']); store.close();
});
test('a digest waits for a model that is away instead of giving its period up', async () => {
  const { service, store } = setup({ analyze: async () => { throw new ModelUnavailable('down'); } }, { maxDigestAttempts: 1 });
  service.ingest([fixture('a', { historical: true })]);
  const scheduler = new Scheduler(service), due = Date.parse('2026-09-07T17:00:00Z');
  await scheduler.tick(due - minute);
  for (let at = due; at < due + 3 * hour; at += minute) await scheduler.tick(at);
  assert.deepEqual(texts(service), []);
  assert.equal(store.get<any>('schedule:evening', null).from, due - day);
  // Neither is one that keeps it waiting, as long as messages meet the same.
  service.model.analyze = async () => { throw new DOMException('timed out', 'TimeoutError'); };
  store.set('model:failingSince', due);
  await scheduler.tick(due + 3 * hour); assert.equal(store.get<any>('schedule:evening', null).from, due - day);
  store.set('model:failingSince', null); service.model.analyze = async messages => analysis(messages);
  await scheduler.tick(due + 4 * hour);
  assert.equal(texts(service).length, 1); assert.match(texts(service)[0]!, /^Сводка/);
  assert.equal(store.get<any>('schedule:evening', null).next, due + day); store.close();
});
/** A linked client whose socket the test speaks for. */
async function client(service: Service) {
  const link = new WhatsApp(service), handlers: Record<string, (update: any) => void> = {};
  Object.assign(link as any, { fetchVersion: async () => ({ version: [2, 3000, 999], isLatest: true }),
    createSocket: () => ({ ws: { isOpen: false }, ev: { on: (name: string, fn: (update: any) => void) => { handlers[name] = fn; } }, end: () => {}, authState: { creds: {} } }) });
  await link.connect();
  handlers['connection.update']!({ connection: 'open' });
  const message = (id: string, at: number) => ({ key: { remoteJid: group, id }, message: { conversation: 'מחר טיול' }, messageTimestamp: Math.floor(at / 1000) });
  const pending = () => service.store.pending([group]).map(m => m.external_id);
  return { link, handlers, message, pending };
}
test('what WhatsApp held back while the service was offline is read like the rest', async () => {
  const { service, store } = setup(), { link, handlers, message, pending } = await client(service), at = Date.now();
  handlers['messages.upsert']!({ type: 'append', messages: [message('old', at - 15 * day), message('offline', at - 9 * day)] });
  handlers['messages.upsert']!({ type: 'notify', messages: [message('live', at - minute), message('ahead of this clock', at + 5 * hour)] });
  assert.deepEqual(pending(), ['offline', 'live', 'ahead of this clock']);
  assert.equal(store.stats().messages, 4, 'what is too old to alert about is kept as history');
  link.stop(); store.close();
});
test('history is new only to a device linked again, and only since the last one was heard', async () => {
  const { INITIAL_BOOTSTRAP, RECENT, FULL, ON_DEMAND } = proto.HistorySync.HistorySyncType;
  for (const [heard, syncType, expected] of [
    [2 * day, INITIAL_BOOTSTRAP, ['missed']], [2 * day, RECENT, ['missed']], [2 * day, FULL, ['missed']],
    // Asked for by this app, or shared by a group with a new member.
    [2 * day, ON_DEMAND, []], [2 * day, undefined, []],
    // Never linked before: all of it is from before.
    [null, RECENT, []],
  ] as const) {
    const { service, store } = setup(), at = Date.now();
    if (heard) { whatsapp(service, 'needs_attention:401', at - heard); sqliteAuth(store); (new WhatsApp(service) as any).forgetSession(); }
    const { link, handlers, message, pending } = await client(service);
    // Still so after a reconnect in the middle of a slow sync.
    store.set('wa:heard', at);
    handlers['messaging-history.set']!({ syncType, chats: [], messages: [message('missed', at - day), message('before', at - 3 * day)] });
    assert.deepEqual(pending(), expected, `${heard} ${syncType}`);
    assert.equal(store.stats().messages, 2);
    link.stop(); store.close();
  }
});
test('nothing is told about an event while messages that may change it are being read', async () => {
  const calls: string[] = []; let telegram: Telegram;
  const { service, store } = setup({ analyze: async messages => { await telegram.deliver(now); return { ...analysis(messages), findings: analysis(messages).findings.map(f => ({ ...f, eventKey: messages[0]!.external_id, title: messages[0]!.external_id, priority: messages[0]!.external_id === 'urgent' ? 'urgent' as const : f.priority })) }; } });
  telegram = new Telegram(service, { telegramToken: 't', telegramChats: ['111', '222'], telegramUsers: ['1'] }, (async (_url: string, init: { body: string }) => { calls.push(JSON.parse(init.body).text.split('\n')[0]); return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } })); }) as unknown as typeof fetch);
  service.recipients = ['111'];
  service.ingest([fixture('first', { timestamp: now - 4000 }), fixture('urgent', { timestamp: now - 3000 }), fixture('last', { timestamp: now - 2000 })]);
  store.enqueue('reply', '111', 'Ответ', false, false, now);
  await service.analyzePending(now);
  assert.deepEqual(calls.map(c => c.replace(/<[^>]+>/g, '')), ['Ответ', '🚨 Ребёнок: urgent'], 'an answer and an emergency do not wait');
  await telegram.deliver(now);
  assert.deepEqual(calls.slice(2).map(c => c.replace(/<[^>]+>/g, '')), ['🔔 Ребёнок: first', '🔔 Ребёнок: last']); store.close();
});
