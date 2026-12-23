import test from 'node:test';
import assert from 'node:assert/strict';
import { lastHeard, watchOutages } from '../src/outage.js';
import { Scheduler } from '../src/scheduler.js';
import type { Message } from '../src/types.js';
import { proto } from '@whiskeysockets/baileys';
import { Telegram } from '../src/telegram.js';
import { sqliteAuth, WhatsApp } from '../src/whatsapp.js';
import { setup, fixture, now, group, analysis, reachable } from './helpers.js';

const minute = 60000, hour = 60 * minute, day = 24 * hour, awake = hour;
type Service = ReturnType<typeof setup>['service'];
const texts = (service: Service) => service.store.db.prepare("SELECT text FROM outbox WHERE chat_id='111' ORDER BY rowid").all().map(r => String(r.text));
const sent = (service: Service) => service.store.db.exec('UPDATE outbox SET sent_at=1');
function whatsapp(service: Service, status: string, openedAt = 0) {
  service.store.set('wa:status', status);
  if (openedAt) service.store.set('wa:lastConnected', new Date(openedAt).toISOString());
}

/** What the night changes has a test of its own. */
const dayOnly = { quietHours: { start: 0, end: 0 } };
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
    const { service, store } = setup({}, dayOnly);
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
    const { service, store } = setup({}, dayOnly);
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
  assert.equal(lastHeard(store), now - 5 * hour);
  assert.match(texts(service)[0]!, /последняя связь была 7 сентября в 10:00/); store.close();
});
test('a clock running behind does not move back what was heard', () => {
  const { service, store } = setup();
  whatsapp(service, 'connected', now - day); watchOutages(service, now, awake);
  whatsapp(service, 'connected', now - day - 3 * hour); watchOutages(service, now - 3 * hour, awake);
  assert.equal(lastHeard(store), now); store.close();
});
test('a model outage is told once with what waits, and once when it answers again', async () => {
  let down = true;
  const { service, store } = setup(reachable(() => down));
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
  assert.match(texts(service)[1]!, /^✅ Модель снова отвечает/); store.close();
});
test('a short fault followed by a message the model refuses is not an outage', async () => {
  let down = true;
  const { service, store } = setup(reachable(() => down, { analyze: async () => { throw new Error('HTTP 400'); } }));
  service.ingest([fixture('a')]);
  for (let i = 0; i < 240; i++) { await service.analyzePending(now + i * minute).catch(() => {}); down = false; watchOutages(service, now + i * minute, awake); }
  assert.deepEqual(texts(service), []); store.close();
});
test('one message the model cannot read is tried ever more rarely', async () => {
  const tried: number[] = [];
  let at = now;
  const { service, store } = setup({ analyze: async messages => {
    if (messages[0]!.external_id === 'bad') { tried.push((at - now) / minute); throw new Error('timeout'); }
    return { overview: '', memories: [], findings: [] };
  } });
  service.ingest([fixture('bad')]);
  for (let i = 0; i <= 300; i++) { at = now + i * minute; await service.analyzePending(at).catch(() => {}); watchOutages(service, at, awake); }
  assert.deepEqual(tried, [0, 1, 2, 3, 5, 9, 17, 33, 65, 125, 185, 245]);
  assert.deepEqual(texts(service), []); store.close();
});
test('after an outage everything is read in order, whenever the model comes back', async () => {
  // It may come back between any two of its requests.
  for (let returns = 1; returns <= 12; returns++) {
    let asked = 0; const read: string[] = [];
    const { service, store } = setup(reachable(() => ++asked <= returns, { analyze: async messages => { read.push(messages[0]!.external_id); return { overview: '', memories: [], findings: [] }; } }),
      { groups: [{ id: group, name: 'Класс' }, { id: 'b@g.us', name: 'Сад' }] });
    service.ingest(['a', 'b', 'c', 'd'].map((id, i) => fixture(id, { timestamp: now - 5000 + i * 1000, ...(i % 2 ? { chatId: 'b@g.us' } : {}) })));
    for (let i = 0; i < 10; i++) await service.analyzePending(now + i * minute).catch(() => {});
    assert.deepEqual(read, ['a', 'b', 'c', 'd'], String(returns)); store.close();
  }
});
test('a message is not settled before an earlier one that arrives while it is being read', async () => {
  const read: string[] = [];
  const { service, store } = setup({ analyze: async messages => {
    read.push(messages[0]!.external_id);
    if (read.length === 1) service.ingest([fixture('original', { timestamp: now - hour })]);
    return analysis(messages);
  } });
  service.ingest([fixture('correction', { timestamp: now - minute })]);
  await service.analyzePending(now);
  assert.deepEqual(read, ['correction', 'original', 'correction']);
  assert.equal(store.db.prepare('SELECT count(*) n FROM analyses').get()!.n, 2); store.close();
});
test('a message that keeps timing out is tried once in a pass, and the rest is read past it', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const read: string[] = [];
  const { service, store } = setup({ analyze: async messages => {
    const id = messages[0]!.external_id; read.push(id);
    // Three requests of ninety seconds each, against three seconds for the others.
    t.mock.timers.tick(id === 'slow' ? 270000 : 3000);
    if (id === 'slow') throw new DOMException('timed out', 'TimeoutError');
    return { overview: '', memories: [], findings: [] };
  } });
  service.ingest([fixture('slow', { timestamp: now - day }), ...Array.from({ length: 140 }, (_, i) => fixture(`m${i}`, { timestamp: now - 20 * hour + i * minute }))]);
  for (let pass = 0; pass < 3; pass++) await assert.rejects(service.analyzePending());
  assert.equal(read.filter(id => id === 'slow').length, 3); assert.equal(read.length, 143);
  assert.ok(Date.now() - now < 21 * minute); store.close();
});
test('a message corrected during its last failure is read again before what was said after it', async () => {
  const read: string[] = []; let pass = 0;
  const { service, store } = setup({ analyze: async messages => {
    read.push(messages[0]!.text);
    if (messages[0]!.text !== 'bus') return { overview: '', memories: [], findings: [] };
    if (pass === 2) {
      store.db.prepare("UPDATE messages SET text='bus corrected',edited_at=?,revision=revision+1 WHERE external_id='bus'").run(now - 2 * minute);
      service.ingest([fixture('after', { text: 'as usual', timestamp: now - minute })]);
    }
    throw new Error('HTTP 400');
  } });
  service.ingest([fixture('bus', { text: 'bus', timestamp: now - hour })]);
  for (; pass < 3; pass++) await service.analyzePending(now + pass * minute).catch(() => {});
  assert.deepEqual(read, ['bus', 'bus', 'bus', 'bus corrected', 'as usual']); store.close();
});
test('what arrives or is corrected while the queue is read takes its place in the order', async () => {
  const read: string[] = [];
  const { service, store } = setup({ analyze: async messages => {
    read.push(messages[0]!.text);
    if (read.length === 2) service.ingest([fixture('new', { text: 'new', timestamp: now - minute }), fixture('late', { text: 'late', timestamp: now - 20 * hour })]);
    // One already read, and the one being read.
    if (read.length === 3) for (const id of ['1', '3']) store.db.prepare("UPDATE messages SET text=text||' corrected',analyzed=0,edited_at=?,revision=revision+1 WHERE external_id=?").run(now - hour, id);
    return { overview: '', memories: [], findings: [] };
  } });
  service.ingest(['1', '2', '3', '4'].map((id, i) => fixture(id, { text: id, timestamp: now - (30 - i) * hour })));
  await service.analyzePending(now);
  assert.deepEqual(read, ['1', '2', '3', '4', 'late', '1 corrected', '3 corrected', 'new']);
  assert.equal(store.stats().pendingAnalysis, 0); store.close();
});
test('a model that fails late in a long pass has been away since then, not since the pass began', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  let down = false, count = 0;
  const { service, store } = setup(reachable(() => down, { analyze: async () => { t.mock.timers.tick(hour); if (++count === 4) down = true; return { overview: '', memories: [], findings: [] }; } }));
  service.ingest([1, 2, 3, 4, 5].map(i => fixture(`m${i}`, { timestamp: now - (30 - i) * hour })));
  await assert.rejects(service.analyzePending());
  assert.equal(store.get('model:failingSince', null), now + 4 * hour);
  watchOutages(service, Date.now() + minute, awake); assert.deepEqual(texts(service), []); store.close();
});
test('a device the parents unlinked and link again weeks later is not an outage', () => {
  const { service, store } = setup(), link = new WhatsApp(service) as any;
  whatsapp(service, 'connected', now - day); watchOutages(service, now, awake);
  sqliteAuth(store); link.forgetSession(); whatsapp(service, 'disabled'); watchOutages(service, now + 19 * day, awake);
  for (const [i, status] of ['connecting', 'scan_qr', 'connecting'].entries()) { whatsapp(service, status); watchOutages(service, now + 19 * day + i * minute, awake); }
  whatsapp(service, 'connected', now + 19 * day + 5 * minute); watchOutages(service, now + 20 * day, awake);
  assert.deepEqual(texts(service), []);
  // From here on it is an ordinary connection again.
  whatsapp(service, 'reconnecting'); watchOutages(service, now + 20 * day + 3 * hour, awake);
  assert.equal(texts(service).length, 1); store.close();
});
test('a new link that is lost within its first moments is reported from then on', () => {
  const { service, store } = setup({}, dayOnly), link = new WhatsApp(service) as any;
  whatsapp(service, 'connected', now - day); watchOutages(service, now, awake);
  sqliteAuth(store); link.forgetSession();
  const opened = now + 5 * day;
  whatsapp(service, 'connected', opened); watchOutages(service, opened + minute, awake);
  whatsapp(service, 'reconnecting'); watchOutages(service, opened + 2.9 * hour, awake);
  assert.deepEqual(texts(service), []);
  watchOutages(service, opened + 3 * hour, awake);
  assert.match(texts(service)[0]!, /не на связи с 12 сентября в 15:00/);
  // Also when WhatsApp itself had dropped the link before, and then one word that it is over.
  sent(service); whatsapp(service, 'connected', opened + 4 * hour); watchOutages(service, opened + 5 * hour, awake);
  whatsapp(service, 'needs_attention:401'); watchOutages(service, opened + 5 * hour + minute, awake); sent(service); link.forgetSession();
  whatsapp(service, 'connecting'); watchOutages(service, opened + 9 * hour, awake);
  whatsapp(service, 'connected', opened + 9 * hour); watchOutages(service, opened + 9 * hour + minute, awake);
  whatsapp(service, 'reconnecting'); for (const at of [11, 12, 13]) watchOutages(service, opened + at * hour, awake); sent(service);
  whatsapp(service, 'connected', opened + 14 * hour); watchOutages(service, opened + 15 * hour, awake);
  assert.deepEqual(texts(service).map(t => t.split(' ').slice(0, 3).join(' ')), ['⚠️ WhatsApp не', '✅ WhatsApp снова', '⚠️ WhatsApp отключил', '⚠️ WhatsApp не', '✅ WhatsApp снова']);
  store.close();
});
test('that it is over is told in the morning, if it still is and to whom was warned', () => {
  const ok = 'connected', lost = 'reconnecting', dropped = 'needs_attention:401';
  // Lost at 15:00 and told by 18:00, back at 23:00. What happens overnight, in hours after 15:00.
  for (const [name, first, night, expected] of [
    ['still there', lost, [], ['⚠️', '✅']],
    ['a routine reconnect at 3:00', lost, [[12, lost], [12.01, ok]], ['⚠️', '✅']],
    ['the same after a 401', dropped, [[12, lost], [12.01, ok]], ['⚠️', '✅']],
    ['lost again at 5:00', lost, [[14, lost]], ['⚠️', '⚠️']],
    ['lost from 2:00 to 6:00', lost, [[11, lost], [15, ok]], ['⚠️', '✅']],
    ['dropped at 5:00', lost, [[14, dropped]], ['⚠️', '⚠️']],
  ] as const) for (const reached of [2, 1]) {
    const { service, store } = setup();
    const tick = (at: number, status: string) => {
      whatsapp(service, status, status === ok && store.get('wa:status', '') !== ok ? now + at * hour : 0);
      watchOutages(service, now + at * hour, awake);
    };
    whatsapp(service, ok, now - day); watchOutages(service, now, awake);
    tick(1, first); tick(3, first);
    store.db.prepare('UPDATE outbox SET sent_at=1 WHERE chat_id IN (?,?)').run('111', reached === 2 ? '222' : '');
    let status: string = ok, next = 0;
    for (let minutes = 8 * 60; minutes < 18 * 60; minutes++) {
      while (next < night.length && night[next]![0] * 60 <= minutes) status = night[next++]![1];
      tick(minutes / 60, status);
      if (minutes < 16 * 60) assert.ok(!texts(service).some(t => t.startsWith('✅')), 'no good news in the queue at night');
    }
    const told = (chat: string) => store.db.prepare('SELECT text FROM outbox WHERE chat_id=? ORDER BY rowid').all(chat).map(r => String(r.text).split(' ')[0]);
    assert.deepEqual(told('111'), expected, name);
    // The other parent never got the first warning.
    assert.deepEqual(told('222'), reached === 2 ? expected : expected.slice(1).filter(t => t === '⚠️'), `${name}, one parent reached`);
    store.close();
  }
});
test('a model that fails again overnight is told again', () => {
  const { service, store } = setup();
  const tick = (at: number, failing: number | null) => { store.set('model:failingSince', failing === null ? null : now + failing * hour); watchOutages(service, now + at * hour, awake); };
  tick(3, 0); sent(service); tick(8, null); tick(11, 11); tick(14, 11); tick(16, 11);
  assert.deepEqual(texts(service).map(t => t.split(' ')[0]), ['⚠️', '⚠️']);
  sent(service); tick(18, null); assert.equal(texts(service).length, 3); store.close();
});
test('whatever was told about one device, the loss of the next one is told once', () => {
  const lost = { away: ['reconnecting', 'не на связи'], dropped: ['needs_attention:401', 'отключил этого помощника'] } as const;
  for (const first of [null, 'away', 'dropped'] as const) for (const second of ['away', 'dropped'] as const) for (const lived of [minute, day]) {
    const { service, store } = setup(), link = new WhatsApp(service) as any, name = `${first} ${second} ${lived / minute}`;
    const lose = (kind: keyof typeof lost, at: number) => {
      whatsapp(service, lost[kind][0]);
      for (const later of [minute, 3 * hour, 4 * hour, 9 * hour]) { watchOutages(service, at + later, awake); sent(service); }
    };
    sqliteAuth(store); whatsapp(service, 'connected', now - day); watchOutages(service, now, awake);
    if (first) lose(first, now);
    link.forgetSession(); whatsapp(service, 'scan_qr'); watchOutages(service, now + 5 * day, awake);
    const opened = now + 6 * day;
    whatsapp(service, 'connected', opened); watchOutages(service, opened + minute / 2, awake); watchOutages(service, opened + lived, awake); sent(service);
    lose(second, opened + lived);
    const warned = texts(service).filter(t => t.startsWith('⚠️'));
    assert.equal(warned.length, first ? 2 : 1, name);
    assert.ok(warned.at(-1)!.includes(lost[second][1]), name);
    if (first) assert.ok(warned[0]!.includes(lost[first][1]), name);
    // One word that the first is over, unless the second device never stayed long enough.
    assert.equal(texts(service).filter(t => t.startsWith('✅')).length, first && lived === day ? 1 : 0, name);
    store.close();
  }
});
test('what was missed counts from when the last working link was heard', () => {
  const { service, store } = setup(), link = new WhatsApp(service) as any;
  whatsapp(service, 'connected', now - day); watchOutages(service, now, awake);
  sqliteAuth(store); link.forgetSession(); whatsapp(service, 'connected', now + day); watchOutages(service, now + day + minute, awake);
  // Nothing said since then has been delivered over the link that lived for a minute.
  link.forgetSession(); assert.equal(store.get('wa:missedSince', null), now); store.close();
});
test('a queue that emptied by age ends the outage only when the model answers', async () => {
  let down = true;
  const { service, store } = setup(reachable(() => down));
  service.ingest([fixture('a')]);
  await assert.rejects(service.analyzePending(now)); watchOutages(service, now + 3 * hour, awake);
  assert.equal(texts(service).length, 1); sent(service);
  for (const expected of [1, 2]) {
    await service.analyzePending(now + 15 * day); watchOutages(service, now + 15 * day, awake);
    assert.equal(texts(service).length, expected); down = false;
  }
  store.close();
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
test('every message is in exactly one digest, however late it arrives', async () => {
  const due = Date.parse('2026-09-07T17:00:00Z'), read: string[] = [];
  const { service, store } = setup({ analyze: async messages => { read.push(...messages.map((m: Message) => m.external_id)); return analysis(messages); } });
  const scheduler = new Scheduler(service);
  await scheduler.tick(due - hour);
  // In time; then days late, with one still said after the last digest; then nothing.
  const arrivals = [
    [['in time', due - 2 * hour], ['ahead of this clock', due + minute]],
    [['before the first digest', due - 3 * hour], ['during', due + 5 * hour], ['fresh', due + 2 * day - minute]],
    [],
    [['very late', due - 5 * hour]],
  ] as [string, number][][];
  const expected = [['in time'], ['before the first digest', 'ahead of this clock', 'during', 'fresh'], [], ['very late']];
  for (const [i, batch] of arrivals.entries()) {
    service.ingest(batch.map(([id, timestamp]) => fixture(id, { timestamp })));
    // Older history of a group followed in between is not news.
    if (i === 1) service.ingest([fixture('history', { timestamp: due - 10 * hour, historical: true })]);
    await scheduler.tick(due + 2 * i * day);
    assert.deepEqual(read.splice(0), expected[i], String(i));
  }
  const digests = texts(service);
  assert.equal(digests.length, 3, 'and none for a period without any');
  assert.match(digests[1]!, /^Сводка · 07\.09\.2026, 17:00 — 09\.09\.2026, 20:00/, 'the period starts with the oldest of them');
  store.close();
});
test('the first digest after an upgrade includes what arrives late', async () => {
  const due = Date.parse('2026-09-07T17:00:00Z'), read: string[] = [];
  const { service, store } = setup({ analyze: async messages => { read.push(...messages.map((m: Message) => m.external_id)); return analysis(messages); } });
  store.set('schedule:evening', { signature: `0 20 * * *:${service.config.timezone}`, next: due, from: due - day, retryAt: 0, attempts: 0 });
  service.ingest([fixture('told yesterday', { timestamp: due - day - hour }), fixture('today', { timestamp: due - 2 * hour })]);
  const scheduler = new Scheduler(service);
  service.ingest([fixture('late', { timestamp: due - 2 * day })]);
  await scheduler.tick(due); assert.deepEqual(read, ['late', 'today']); store.close();
});
test('a message that arrives while a digest is being written belongs to the next one', async () => {
  const due = Date.parse('2026-09-07T17:00:00Z'), read: string[] = [];
  const { service, store } = setup({ analyze: async messages => {
    read.push(...messages.map((m: Message) => m.external_id));
    service.ingest([fixture('meanwhile', { timestamp: due - 1000 })]);
    return analysis(messages);
  } });
  const scheduler = new Scheduler(service);
  await scheduler.tick(due - hour); service.ingest([fixture('a', { timestamp: due - hour })]);
  await scheduler.tick(due); await scheduler.tick(due + day);
  assert.deepEqual(read, ['a', 'meanwhile']); store.close();
});
test('a digest waits for a model that is away instead of giving its period up', async () => {
  const due = Date.parse('2026-09-07T17:00:00Z');
  for (const timeout of [false, true]) {
    let down = true;
    const { service, store } = setup(reachable(() => down, { analyze: async messages => analysis(messages) }), { maxDigestAttempts: 1 });
    if (timeout) { const late = async () => { throw new DOMException('timed out', 'TimeoutError'); }; const { analyze, searchTerms } = service.model; Object.assign(service.model, { analyze: (...a: Parameters<typeof analyze>) => down ? late() : analyze(...a), searchTerms: (q: string) => down ? late() : searchTerms(q) }); }
    service.ingest([fixture('a', { historical: true })]);
    const scheduler = new Scheduler(service);
    await scheduler.tick(due - minute);
    for (let at = due; at < due + 3 * hour; at += minute) await scheduler.tick(at);
    assert.deepEqual(texts(service), []);
    assert.equal(store.get<any>('schedule:evening', null).from, due - day);
    down = false; await scheduler.tick(due + 3 * hour);
    assert.equal(texts(service).length, 1); assert.match(texts(service)[0]!, /^Сводка/);
    assert.equal(store.get<any>('schedule:evening', null).next, due + day); store.close();
  }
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
test('missed history is read as it was said, though WhatsApp sends the newest first', async () => {
  const { service, store } = setup(), at = Math.floor(Date.now() / 1000) * 1000;
  whatsapp(service, 'needs_attention:401', at - 2 * day); sqliteAuth(store); (new WhatsApp(service) as any).forgetSession();
  const { link, handlers, message, pending } = await client(service);
  const about = (id: string, when: number, protocolMessage: object) => ({ ...message(`${id}-changed`, when), message: { protocolMessage: { key: { id }, ...protocolMessage } } });
  handlers['messaging-history.set']!({ syncType: proto.HistorySync.HistorySyncType.RECENT, chats: [], messages: [
    about('deleted', at - hour, { type: 0 }), about('edited', at - 2 * hour, { type: 14, timestampMs: at - 2 * hour, editedMessage: { conversation: 'איסוף ב-12:00' } }),
    message('second', at - 5 * hour), message('first', at - 5 * hour), message('deleted', at - 6 * hour), message('edited', at - 7 * hour),
  ] });
  assert.deepEqual(pending(), ['first', 'second', 'edited']);
  assert.equal(store.pending([group]).at(-1)!.text, 'איסוף ב-12:00');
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
test('a session dropped twice, or by the parents, still misses nothing', () => {
  for (const status of ['connected', 'needs_attention:401', 'disabled', 'connecting']) {
    const { service, store } = setup(), link = new WhatsApp(service) as any;
    sqliteAuth(store); store.set('wa:heard', now - hour); store.set('wa:status', status);
    link.forgetSession(); store.set('wa:status', 'disabled'); watchOutages(service, now + day, awake); link.forgetSession();
    assert.equal(store.get('wa:missedSince', null), now - hour, status); store.close();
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
