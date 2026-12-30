import test from 'node:test';
import assert from 'node:assert/strict';
import { settle, type Found, type Planned } from '../src/agenda.js';
import { daysAhead, isRestDay } from '../src/calendar.js';
import { validateConfig } from '../src/config.js';
import { DELETED } from '../src/db.js';
import { JsonModel } from '../src/llm.js';
import { Scheduler } from '../src/scheduler.js';
import type { FamilyService } from '../src/service.js';
import type { Digest, Model } from '../src/types.js';
import { analysis, digest, fixture, group, now, reachable, setup } from './helpers.js';

const found = (id: string, extra: Partial<Found> = {}): Found => ({ id, day: '2026-12-22', shown: true, children: ['Ребёнок'], text: `Дело ${id}`, chats: [group], sources: [{ id: `s-${id}`, revision: 0 }], ...extra });
const known = (id: number, extra: Partial<Planned> = {}): Planned => ({ id, day: '2026-12-22', children: ['Ребёнок'], text: `Известное ${id}`, chats: [group], sources: [{ id: `s-k${id}`, revision: 0 }], ...extra });
const nothing = { same: [], replaced: [] } as Pick<Digest, 'same' | 'replaced'>;
const texts = (items: { text: string }[]) => items.map(item => item.text);

test('a shown finding the model says nothing about is told in its own words, and one not shown is not told', () => {
  const { told, kept } = settle(nothing, [found('n1'), found('n2', { shown: false })], [known(1)]);
  assert.deepEqual(texts(told), ['Дело n1']);
  assert.deepEqual(kept, [known(1)]);
});
test('what is one and the same is told once, with every chat and source behind it', () => {
  const other = 'kindergarten@g.us';
  const { told } = settle({ ...nothing, same: [{ ids: ['n1', 'n2'], text: 'Дело n1 и дело n2' }] }, [found('n1'), found('n2', { chats: [other], shown: false })], []);
  assert.deepEqual(told, [{ day: '2026-12-22', shown: true, text: 'Дело n1 и дело n2', children: ['Ребёнок'], chats: [group, other], sources: [{ id: 's-n1', revision: 0 }, { id: 's-n2', revision: 0 }] }]);
});
test('a finding without a day joined to a known thing takes its day, and replaces it', () => {
  const { told, kept } = settle({ ...nothing, same: [{ ids: ['n1', 'k1'], text: 'Известное дело 1' }] }, [found('n1', { day: null, shown: false })], [known(1), known(2)]);
  assert.deepEqual(told.map(t => [t.text, t.day, t.sources.map(s => s.id)]), [['Известное дело 1', '2026-12-22', ['s-n1', 's-k1']]]);
  assert.deepEqual(kept, [known(2)]);
});
test('things are not joined across days or children, nor on unknown, single or only known ids', () => {
  const findings = [found('n1'), found('n2', { day: '2026-12-23' }), found('n3', { children: ['Другой ребёнок'] })], agenda = [known(1), known(2)];
  for (const ids of [['n1', 'n2'], ['n1', 'n3'], ['n1'], ['n1', 'n1'], ['n1', 'n9'], ['n8', 'n9'], ['k1', 'k2']]) {
    const { told, kept } = settle({ ...nothing, same: [{ ids, text: 'Дело и известное: 1, 2, 3' }] }, findings, agenda);
    assert.deepEqual(texts(told), ['Дело n1', 'Дело n2', 'Дело n3'], ids.join());
    assert.deepEqual(kept, agenda, ids.join());
  }
});
test('what is changed or called off leaves the agenda, and the finding that says so is told', () => {
  for (const [how, day, text] of [['changed', '2026-12-28', 'Дело n1 Раньше сообщали: Известное 1'], ['called_off', null, 'Дело n1']] as const) {
    const { told, kept } = settle({ ...nothing, replaced: [{ id: 'k1', by: 'n1', how }] }, [found('n1', { day, shown: false })], [known(1), known(2)]);
    assert.deepEqual(texts(told), [text], how);
    assert.deepEqual(kept, [known(2)], how);
  }
});
test('things are not joined into a text that leaves something out', () => {
  const findings = [found('n1', { text: 'Ярмарка в пятницу, 1 января. Можно дать мелкие деньги, до 10 шекелей.' }), found('n2', { text: 'Ярмарка в пятницу, 1 января. Начало в 10:30, https://example.org/fair.' })];
  const join = (text: string, items = findings) => texts(settle({ ...nothing, same: [{ ids: ['n1', 'n2'], text }] }, items, []).told);
  const whole = 'Ярмарка в пятницу, 1 января, начало в 10:30: https://example.org/fair. Можно дать мелкие деньги, до 10 шекелей.';
  assert.deepEqual(join(whole), [whole]);
  for (const text of ['Ярмарка: 1, 10, 10:30, https://example.org/fair', whole.replace('10:30', '10'), whole.replace('до 10 шекелей', 'немного'), whole.replace('/fair', '')]) assert.deepEqual(join(text), texts(findings), text);
  // One short task lost in a long text.
  const short = [findings[1]!, found('n1', { text: 'Принести форму с подписью в пятницу.' })];
  assert.deepEqual(join(whole, short), texts(short));
});
test('one finding replaces another of the same digest, and what is called off is not kept for its day', () => {
  const moved = settle({ ...nothing, replaced: [{ id: 'n1', by: 'n2', how: 'changed' }] }, [found('n1'), found('n2', { day: '2026-12-24' })], []);
  assert.deepEqual(moved.told.map(t => [t.text, t.day, t.sources.map(source => source.id)]), [['Дело n2 Раньше сообщали: Дело n1', '2026-12-24', ['s-n1', 's-n2']]]);
  const off = settle({ ...nothing, replaced: [{ id: 'k1', by: 'n1', how: 'called_off' }] }, [found('n1')], [known(1)]);
  assert.deepEqual(off.told.map(t => [t.text, t.day]), [['Дело n1', null]]); assert.deepEqual(off.kept, []);
  const round = settle({ ...nothing, replaced: [{ id: 'n1', by: 'n2', how: 'called_off' }, { id: 'n2', by: 'n1', how: 'called_off' }] }, [found('n1'), found('n2')], []);
  assert.deepEqual(texts(round.told), ['Дело n2'], 'never both');
});
test('another hour on the same day, or one said without the day, replaces what was told, with the rest of it', () => {
  for (const day of ['2026-12-22', null]) {
    const { told, kept } = settle({ ...nothing, replaced: [{ id: 'k1', by: 'n1', how: 'changed' }] }, [found('n1', { day, text: 'Автобус в 8:30.' })], [known(1, { text: 'Автобус в 8:00, взять 10 шекелей.' })]);
    assert.deepEqual(told.map(t => [t.text, t.day]), [['Автобус в 8:30. Раньше сообщали: Автобус в 8:00, взять 10 шекелей.', '2026-12-22']]);
    assert.deepEqual(kept, []);
  }
});
test('what was moved and then called off is told as off, in whatever order the reply lists it', () => {
  const chain = [{ id: 'k1', by: 'n1', how: 'changed' as const }, { id: 'n1', by: 'n2', how: 'called_off' as const }];
  for (const replaced of [chain, [...chain].reverse()]) {
    const { told, kept } = settle({ ...nothing, replaced }, [found('n1', { day: '2026-12-24' }), found('n2', { day: '2026-12-24' })], [known(1)]);
    assert.deepEqual(told.map(t => [t.text, t.day]), [['Дело n2', null]]); assert.deepEqual(kept, []);
  }
});
test('a change for one child leaves what both were told', () => {
  const both = known(1, { children: ['Ребёнок', 'Другой ребёнок'] });
  assert.deepEqual(settle({ ...nothing, replaced: [{ id: 'k1', by: 'n1', how: 'called_off' }] }, [found('n1')], [both]).kept, [both]);
});
test('nothing is replaced by what is unknown, or for other children', () => {
  const cases: [string, string, Partial<Found>][] = [['k1', 'n9', {}], ['k9', 'n1', {}], ['n1', 'n1', {}], ['k1', 'n1', { children: ['Другой ребёнок'] }]];
  for (const how of ['changed', 'called_off'] as const) for (const [id, by, extra] of cases) {
    const { told, kept } = settle({ ...nothing, replaced: [{ id, by, how }] }, [found('n1', { shown: false, ...extra })], [known(1)]);
    assert.deepEqual(told, [], `${id} ${by} ${how}`);
    assert.deepEqual(kept, [known(1)]);
  }
});

const at = (day: number, time = '18:00') => Date.parse(`2026-12-${day}T${time}:00Z`);
const ahead = (when: string, config = {}) => daysAhead(validateConfig(config), Date.parse(when));
test('a digest is the last to speak of the days up to the next one', () => {
  assert.deepEqual(ahead('2026-12-20T18:00Z'), { first: '2026-12-21', last: '2026-12-21' });
  assert.deepEqual(ahead('2026-12-24T18:00Z'), { first: '2026-12-25', last: '2026-12-27' });
  assert.deepEqual(ahead('2026-12-24T18:00Z', { skipRestDays: false }), { first: '2026-12-25', last: '2026-12-25' });
  assert.deepEqual(ahead('2026-12-22T08:00Z'), { first: '2026-12-22', last: '2026-12-23' });
  assert.deepEqual(ahead('2026-12-21T18:00Z', { digests: [] }), { first: '2026-12-22', last: '2026-12-22' });
  assert.deepEqual(ahead('2026-12-21T18:00Z', { digests: [{ name: 'weekly', cron: '0 20 * * 0' }] }), { first: '2026-12-22', last: '2026-12-27' });
  // Rosh Hashana: no digest on its eve, on either of its days, or on Shabbat.
  const rest = [11, 12, 13, 14].map(day => isRestDay(Date.parse(`2026-09-${day}T17:00:00Z`), 'Asia/Hebron'));
  assert.deepEqual(rest, [true, true, true, false]);
  assert.deepEqual(ahead('2026-09-10T17:00Z'), { first: '2026-09-11', last: '2026-09-14' });
});

const other = 'kindergarten@g.us';
const twoGroups = { groups: [{ id: group, name: 'Класс', children: ['Ребёнок'] }, { id: other, name: 'Сад', children: ['Ребёнок'] }] };
/** Reads a message "2026-12-25 Сдать деньги" as a task of that day, and one without a date as a task of none. */
const analyze: Model['analyze'] = async messages => ({ overview: 'Обзор.', memories: [], findings: messages.map(m => {
  const [, day, title] = /^(\d{4}-\d{2}-\d{2})? ?(.*)$/.exec(m.text)!;
  return { ...analysis(messages).findings[0]!, title: title!, detail: 'Подробности.', dueAt: null, day: day ?? null, sources: [m.id] };
}) });
const say = (service: FamilyService, id: string, text: string, when: number, extra = {}) => service.ingest([fixture(id, { text, timestamp: when - 60000, ...extra })]);
const sent = (service: FamilyService) => (service.store.db.prepare("SELECT text FROM outbox WHERE chat_id='111' ORDER BY rowid").all() as { text: string }[]).map(row => row.text);
const rows = (service: FamilyService) => service.store.db.prepare('SELECT * FROM agenda ORDER BY id').all();
/** A family with a digest every evening, whose first one is on Monday, 21 December, and tells of `said`. */
async function monday(said: string, overrides: Partial<Model> = {}, config = {}) {
  const all = setup({ analyze, ...overrides }, config), scheduler = new Scheduler(all.service);
  await scheduler.tick(at(21, '08:00'));
  say(all.service, 'a', said, at(21));
  await scheduler.tick(at(21));
  return { ...all, scheduler };
}

test('what was announced days ahead is told at once and reminded of the evening before', async () => {
  const { service, store, scheduler } = await monday('2026-12-25 Сдать деньги');
  assert.match(sent(service)[0]!, /Сделать\n1\. Ребёнок: Сдать деньги\. Подробности\./);
  await scheduler.tick(at(22)); await scheduler.tick(at(23));
  assert.equal(sent(service).length, 1, 'nothing new and nothing due');
  await scheduler.tick(at(24));
  assert.equal(sent(service).length, 2);
  assert.match(sent(service)[1]!, /Завтра, пятница, 25 декабря\n1\. Ребёнок: Сдать деньги/);
  assert.doesNotMatch(sent(service)[1]!, /За этот период/);
  await scheduler.tick(at(25)); await scheduler.tick(at(26));
  assert.equal(rows(service).length, 0); assert.equal(sent(service).length, 2); store.close();
});
test('before rest days a digest names what comes after them', async () => {
  const { service, store, scheduler } = await monday('2026-12-27 Принести форму', {}, { skipRestDays: true });
  for (const day of [22, 23]) await scheduler.tick(at(day));
  assert.equal(sent(service).length, 1);
  await scheduler.tick(at(24));
  assert.match(sent(service)[1]!, /Воскресенье, 27 декабря\n1\. Ребёнок: Принести форму/);
  store.close();
});
test('an edited source is read again, and its new day is the one reminded of', async () => {
  const { service, store, scheduler } = await monday('2026-12-24 Экскурсия');
  store.edit(group, 'a', '2026-12-26 Экскурсия', at(22, '10:00'));
  await scheduler.tick(at(22));
  assert.equal(sent(service).length, 2, 'read again though nothing new was said');
  assert.match(sent(service)[1]!, /Экскурсия/);
  assert.deepEqual(rows(service).map(row => row.day), ['2026-12-26']);
  await scheduler.tick(at(23));
  assert.equal(sent(service).length, 2, 'the old day is not reminded of');
  await scheduler.tick(at(24)); await scheduler.tick(at(25));
  assert.match(sent(service).at(-1)!, /Завтра, суббота, 26 декабря\n1\. Ребёнок: Экскурсия/);
  assert.equal(sent(service).length, 3); store.close();
});
test('a deleted source is not reminded of, by a digest or without one', async () => {
  const { service, store, scheduler } = await monday('2026-12-24 Экскурсия');
  assert.equal(service.reminders(at(23)).length, 1);
  store.edit(group, 'a', DELETED, at(22, '10:00'), true);
  assert.equal(service.reminders(at(23)).length, 0);
  await scheduler.tick(at(22)); await scheduler.tick(at(23));
  assert.equal(sent(service).length, 1); assert.equal(rows(service).length, 0); store.close();
});
test('what is called off is not reminded of any more', async () => {
  const { service, store, scheduler } = await monday('2026-12-24 Экскурсия', { digest: async (notes, context, agenda = []) => ({
    ...await digest(notes, context), replaced: agenda.length ? [{ id: agenda[0]!.id, by: 'n1', how: 'called_off' as const }] : [] }) });
  say(service, 'b', 'Экскурсия отменена', at(22));
  await scheduler.tick(at(22));
  assert.match(sent(service)[1]!, /Экскурсия отменена/);
  assert.equal(rows(service).length, 0);
  await scheduler.tick(at(23));
  assert.equal(sent(service).length, 2); store.close();
});
test('while the model is away, what is due is told once, an hour past the digest', async () => {
  let down = false;
  const { service, store, scheduler } = await monday('2026-12-23 Концерт', reachable(() => down, { analyze }));
  down = true;
  say(service, 'b', 'Новости', at(22));
  for (let when = at(22); when < at(22, '19:00'); when += 60000) await scheduler.tick(when);
  assert.equal(sent(service).length, 1);
  for (let when = at(22, '19:00'); when < at(22, '23:00'); when += 60000) await scheduler.tick(when);
  for (const chat of service.recipients) assert.equal(store.db.prepare("SELECT count(*) n FROM outbox WHERE chat_id=? AND text LIKE 'Напоминание%'").get(chat)!.n, 1);
  assert.match(sent(service)[1]!, /^Напоминание[\s\S]*Завтра, среда, 23 декабря\n1\. Ребёнок: Концерт/);
  assert.equal(sent(service).length, 2);
  down = false;
  await scheduler.tick(at(22, '23:15'));
  assert.equal(sent(service).length, 3); assert.match(sent(service)[2]!, /^Сводка/); store.close();
});
test('an outage that outlasts the next evening is reminded through, and an edited source is said to be', async () => {
  const { service, store, scheduler } = await monday('2026-12-24 Концерт', reachable(() => down, { analyze }));
  say(service, 'b', '2026-12-23 Собрание', at(21, '20:00'));
  let down = false;
  await scheduler.tick(at(22)); down = true;
  store.edit(group, 'a', '2026-12-24 Концерт в другом зале', at(22, '20:00'));
  for (let when = at(23); when < at(25, '12:00'); when += 900000) await scheduler.tick(when);
  const reminders = sent(service).filter(text => text.startsWith('Напоминание'));
  assert.equal(reminders.length, 1);
  assert.match(reminders[0]!, /Концерт\. Подробности\. Сообщение об этом с тех пор изменили, проверьте в группе\./); store.close();
});
test('every evening of an outage has its own reminder', async () => {
  let down = false;
  const { service, store, scheduler } = await monday('2026-12-23 Концерт', reachable(() => down, { analyze }));
  store.replan({ today: '2026-12-21', drop: [], add: [{ day: '2026-12-24', children: ['Ребёнок'], text: 'Экскурсия.', chats: [group], sources: JSON.parse(String(rows(service)[0]!.sources)) }] });
  down = true;
  say(service, 'b', 'Новости', at(22));
  for (let when = at(22); when < at(24, '08:00'); when += 900000) await scheduler.tick(when);
  const reminders = sent(service).filter(text => text.startsWith('Напоминание'));
  assert.equal(reminders.length, 2);
  assert.match(reminders[0]!, /Завтра, среда, 23 декабря\n1\. Ребёнок: Концерт\. Подробности\.$/);
  assert.match(reminders[1]!, /Завтра, четверг, 24 декабря\n1\. Ребёнок: Экскурсия\.$/); store.close();
});
test('a digest that is given up sends its notice and what is due', async () => {
  let broken = false;
  const { service, store, scheduler } = await monday('2026-12-23 Концерт', { analyze: async (messages, context) => { if (broken) throw new Error('bad reply'); return analyze(messages, context); } }, { maxDigestAttempts: 2 });
  broken = true;
  say(service, 'b', 'Новости', at(22));
  await scheduler.tick(at(22)); assert.equal(sent(service).length, 1);
  await scheduler.tick(at(22, '18:05'));
  assert.equal(sent(service).length, 3);
  assert.match(sent(service)[1]!, /не сформирована/);
  assert.match(sent(service)[2]!, /^Напоминание[\s\S]*Концерт/); store.close();
});
test('a digest asked for by hand shows what is due and leaves the agenda as it was', async () => {
  const { service, store } = await monday('2026-12-23 Концерт');
  const before = rows(service);
  say(service, 'b', '2026-12-28 Собрание', at(22));
  const summary = await service.summarize(at(21, '19:00'), at(22));
  assert.match(summary.text, /Завтра, среда, 23 декабря\n1\. Ребёнок: Концерт/);
  assert.match(summary.text, /Собрание/);
  assert.equal(summary.due, true);
  assert.deepEqual(rows(service), before); store.close();
});
test('what is over is not a thing to do, but a deadline later that evening and what parents report are', async () => {
  const finding = (extra: object): Model['analyze'] => async messages => ({ overview: 'Обзор.', memories: [], findings: [{ ...analysis(messages).findings[0]!, title: 'Дело', detail: 'Подробности.', dueAt: null, day: '2026-12-21', ...extra }] });
  for (const [extra, told] of [[{}, false], [{ dueAt: '2026-12-21T19:00:00+02:00' }, false], [{ dueAt: '2026-12-21T22:00:00+02:00' }, true], [{ basis: 'report' }, true], [{ basis: 'question', dueAt: '2026-12-21T22:00:00+02:00' }, false]] as const) {
    const { service, store } = await monday('Сообщение', { analyze: finding(extra) });
    assert.equal(/Дело\. Подробности\./.test(sent(service)[0]!), told, JSON.stringify(extra));
    assert.equal(rows(service).length, 0); store.close();
  }
});
test('a thing told in two groups stands while one of them is followed', async () => {
  const { service, store } = setup({ analyze, digest: async (notes, context) => ({
    ...await digest(notes, context), same: [{ ids: ['n1', 'n2'], text: 'Праздник, общий для класса и сада. Подробности.' }] }) }, twoGroups);
  const timer = new Scheduler(service);
  await timer.tick(at(21, '08:00'));
  say(service, 'a', '2026-12-23 Праздник', at(21));
  say(service, 'b', '2026-12-23 Праздник', at(21), { chatId: other });
  await timer.tick(at(21));
  assert.equal(rows(service).length, 1);
  const all = service.groups;
  for (const left of [group, other]) {
    service.setGroups(all.filter(g => g.id === left));
    assert.match(service.reminders(at(22))[0]!.plain, /общий для класса и сада/, left);
  }
  service.setGroups([]);
  assert.deepEqual(service.reminders(at(22)), []); store.close();
});
test('a question and what is over are not things to do, and a deadline alone gives the day', async () => {
  const { service, store } = setup({ analyze: async messages => {
    const base = { ...analysis(messages).findings[0]!, dueAt: null, day: '2026-12-22' };
    return { overview: 'Обзор.', memories: [], findings: [
      { ...base, title: 'Вопрос', basis: 'question' as const }, { ...base, title: 'Прошедшее', day: '2026-12-20' },
      { ...base, title: 'Срок', day: null, dueAt: '2026-12-22T09:00:00+02:00' }] };
  } });
  say(service, 'a', 'Новости', at(21));
  const { text, plan } = await service.summarize(at(21, '00:00'), at(21));
  assert.match(text, /Завтра, вторник, 22 декабря\n1\. Ребёнок: Срок\./);
  assert.doesNotMatch(text, /Вопрос|Прошедшее|Сделать/);
  assert.deepEqual(plan.add.map(item => item.day), ['2026-12-22']); store.close();
});

/** A model API that answers with `reply` and keeps what it was asked. */
const api = (reply: unknown, forDigests: boolean) => {
  const asked: { system: string; data: any }[] = [];
  const model = new JsonModel({ llmBaseUrl: 'http://mock/v1', llmApiKey: 'mock', llmModel: 'model', llmJsonMode: true }, (async (_url: string, init: RequestInit) => {
    const [system, user] = JSON.parse(String(init.body)).messages;
    asked.push({ system: system.content, data: JSON.parse(user.content) });
    return Response.json({ choices: [{ message: { content: JSON.stringify(reply) }, finish_reason: 'stop' }] });
  }) as unknown as typeof fetch, forDigests);
  return { model, asked };
};
test('only the digest model is asked for the day, and a day that is no date is none', async () => {
  const { service, store } = setup();
  service.ingest([fixture('a')]);
  const messages = store.messages(0, now, [group]), finding = analysis(messages).findings[0]!;
  const reply = { overview: '', memories: [], findings: ['2026-02-31', 'скоро', '2026-02-28'].map(day => ({ ...finding, day })) };
  for (const forDigests of [true, false]) {
    const { model, asked } = api(reply, forDigests);
    const result = await model.analyze(messages, {});
    assert.deepEqual(result.findings.map(f => f.day), [null, null, '2026-02-28']);
    for (const words of ['"day"', 'context.agenda']) assert.equal(asked[0]!.system.includes(words), forDigests, words);
  }
  store.close();
});
test('the digest model is shown what is known only when there is something, and may say nothing of it', async () => {
  const { model, asked } = api({ groups: [] }, true);
  const item = { id: 'k1', day: '2026-12-22', children: ['Ребёнок'], text: 'Концерт' };
  assert.deepEqual(await model.digest([], {}), { same: [], replaced: [], groups: [] });
  await model.digest([], {}, [item]);
  assert.equal('known' in asked[0]!.data, false);
  assert.deepEqual(asked[1]!.data.known, [item]);
});
test('one unreadable entry of a reply costs neither the others nor the digest', async () => {
  const reply = { same: 'none', replaced: [{ id: 'k1', by: 'n1', how: 'postponed' }, { id: 'k2', by: 'n1', how: 'called_off' }, null], groups: [] };
  const model = new JsonModel({ llmBaseUrl: 'http://x', llmApiKey: '', llmModel: 'm', llmJsonMode: true }, (async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }))) as typeof fetch, true);
  assert.deepEqual(await model.digest([], {}), { same: [], replaced: [{ id: 'k2', by: 'n1', how: 'called_off' }], groups: [] });
});
test('a digest that was waited for in vain is not asked for again at once, and an alert is', async () => {
  for (const [forDigests, asked] of [[true, 1], [false, 3]] as const) {
    let calls = 0;
    const model = new JsonModel({ llmBaseUrl: 'http://x', llmApiKey: '', llmModel: 'm', llmJsonMode: true }, (async () => { calls++; throw new DOMException('late', 'TimeoutError'); }) as typeof fetch, forDigests);
    await assert.rejects(model.digest([], {}), { name: 'TimeoutError' });
    assert.equal(calls, asked);
  }
});
