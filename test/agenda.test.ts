import test from 'node:test';
import assert from 'node:assert/strict';
import { settle, type Found, type Known, type Planned } from '../src/agenda.js';
import { daysAhead, isRestDay } from '../src/calendar.js';
import { validateConfig } from '../src/config.js';
import { DELETED } from '../src/db.js';
import { JsonModel } from '../src/llm.js';
import { Scheduler } from '../src/scheduler.js';
import type { FamilyService } from '../src/service.js';
import type { Digest, Model } from '../src/types.js';
import { analysis, digest, fixture, group, now, reachable, setup } from './helpers.js';

const found = (id: string, extra: Partial<Found> = {}): Found => ({ id, day: '2026-12-22', shown: true, children: ['Ребёнок'], text: `Дело ${id}`, chats: [group], since: extra.said ?? 0, said: 0, sources: [{ id: `s-${id}`, revision: 0 }], ...extra });
const known = (id: number, extra: Partial<Known> = {}): Known => ({ id, day: '2026-12-22', children: ['Ребёнок'], text: `Известное ${id}`, chats: [group], sources: [{ id: `s-k${id}`, revision: 0 }], ...extra });
const nothing = { same: [], replaced: [] } as Pick<Digest, 'same' | 'replaced'>;
const doubt = ' Новые сообщения могли это изменить, проверьте в группе.';
const texts = (items: { text: string }[]) => items.map(item => item.text);

test('a shown finding the model says nothing about is told in its own words, and one not shown is not told', () => {
  const { told, kept } = settle(nothing, [found('n1'), found('n2', { shown: false })], [known(1)]);
  assert.deepEqual(texts(told), ['Дело n1']);
  assert.deepEqual(kept, [known(1)]);
});
test('what is one and the same is told once, with every chat and source behind it', () => {
  const other = 'kindergarten@g.us';
  const { told } = settle({ ...nothing, same: [{ ids: ['n1', 'n2'] }] }, [found('n1'), found('n2', { chats: [other], shown: false, text: 'Дело n1, взять форму.' })], []);
  assert.deepEqual(told, [{ day: '2026-12-22', shown: true, text: 'Дело n1, взять форму.', children: ['Ребёнок'], chats: [group, other], sources: [{ id: 's-n1', revision: 0 }, { id: 's-n2', revision: 0 }] }]);
});
test('a finding without a day joined to a known thing takes its day, and replaces it', () => {
  const { told, kept } = settle({ ...nothing, same: [{ ids: ['n1', 'k1'] }] }, [found('n1', { day: null, shown: false })], [known(1), known(2)]);
  assert.deepEqual(told.map(t => [t.text, t.day, t.sources.map(s => s.id)]), [['Известное 1. Дело n1', '2026-12-22', ['s-n1', 's-k1']]]);
  assert.deepEqual(kept, [known(2)]);
});
test('things are not joined across days or children, nor on unknown or single ids', () => {
  const findings = [found('n1'), found('n2', { day: '2026-12-23' }), found('n3', { children: ['Другой ребёнок'] })], agenda = [known(1), known(2)];
  for (const ids of [['n1', 'n2'], ['n1', 'n3'], ['n1'], ['n1', 'n1'], ['n1', 'n9'], ['n8', 'n9']]) {
    const { told, kept } = settle({ ...nothing, same: [{ ids }] }, findings, agenda);
    assert.deepEqual(texts(told), ['Дело n1', 'Дело n2', 'Дело n3'], ids.join());
    assert.deepEqual(kept, agenda, ids.join());
  }
});
test('what is changed or called off leaves the agenda, and the finding that says so is told', () => {
  for (const [how, day, text] of [['changed', '2026-12-28', 'Дело n1. Раньше сообщали: Известное 1'], ['called_off', null, 'Дело n1. Раньше сообщали: Известное 1']] as const) {
    const { told, kept } = settle({ ...nothing, replaced: [{ id: 'k1', by: 'n1', how }] }, [found('n1', { day, shown: false })], [known(1), known(2)]);
    assert.deepEqual(texts(told), [text], how);
    assert.deepEqual(kept, [known(2)], how);
  }
});
test('what was told twice before is reminded of once, and is not told as news', async () => {
  const joined = settle({ ...nothing, same: [{ ids: ['k1', 'k2'] }] }, [], [known(1), known(2), known(3)]);
  assert.deepEqual(joined.told.map(t => [t.text, t.again]), [['Известное 1. Известное 2', true]]); assert.deepEqual(joined.kept, [known(3)]);
  const { service, store, scheduler } = await monday('2026-12-24 Концерт', { digest: async (notes, context, agenda = []) => ({ ...await digest(notes, context), same: agenda.length > 1 ? [{ ids: agenda.map(item => item.id) }] : [] }) });
  say(service, 'b', '2026-12-24 Концерт', at(22)); await scheduler.tick(at(22));
  assert.equal(rows(service).length, 2);
  say(service, 'c', 'Новости', at(22, '19:00')); await scheduler.tick(at(22, '19:00'));
  const summary = await service.summarize(at(22, '18:30'), at(22, '19:30')); store.replan(summary.plan);
  assert.doesNotMatch(summary.text, /Концерт/); assert.equal(rows(service).length, 1);
  await scheduler.tick(at(23));
  assert.equal(sent(service).at(-1)!.match(/Концерт/g)!.length, 1); store.close();
});
test('of several texts about one thing the fullest is told, and every sentence of the others that adds to it', () => {
  const join = (...said: string[]) => texts(settle({ ...nothing, same: [{ ids: said.map((_, i) => `n${i}`) }] }, said.map((text, i) => found(`n${i}`, { text })), []).told);
  const sale = 'Ярмарка — пятница, 1 января. Можно дать мелкие деньги, до 10 шекелей.';
  assert.deepEqual(join('Ярмарка — пятница, 1 января.', sale), [sale], 'nothing new');
  assert.deepEqual(join('Повторить до стр. 30.', 'Контрольная 5 января, 30 вопросов, повторить всё.'), ['Контрольная 5 января, 30 вопросов, повторить всё. Повторить до стр. 30.']);
  assert.deepEqual(join('Выезд в 08:00.', 'Экскурсия, выезд в 8:00.'), ['Экскурсия, выезд в 8:00.']);
  assert.deepEqual(join('Ярмарки в пятницу, 1 января. Начало в 10:30.', sale), [`${sale} Начало в 10:30.`]);
  // One word, one amount, one link or one "no" is something new.
  for (const [one, two] of [['Принести подписанную форму и фотографию на память.', 'Принести форму, паспорт и фотографию.'], ['Сдать 2000 шекелей за поездку и форму.', 'Сдать 200 шекелей.'], ['Записаться по ссылке https://example.org/fair до вечера.', 'Записаться по ссылке https://example.org/form.'], ['Тренировка в среду состоится в зале.', 'Тренировка в среду не состоится.']] as const) {
    const [told] = join(one, two);
    for (const text of [one, two]) assert.ok(told!.includes(text), `${told} / ${text}`);
  }
  // What would not fit one message together is told apart, and nothing is cut.
  const long = ['Раз '.repeat(400).trim(), 'Два '.repeat(400).trim()];
  assert.deepEqual(join(...long), long);
});
test('of several texts about one thing the one written for them all is told, with whatever it has lost', () => {
  const join = (written: string | undefined, ...said: string[]) => texts(settle({ ...nothing, same: [{ ids: said.map((_, i) => `n${i}`), text: written }] }, said.map((text, i) => found(`n${i}`, { text })), []).told);
  const school = 'Ярмарка поделок — среда, 13 января. Можно купить бумажный фонарь с лентой (6₪), брелок (8₪) или открытку (5₪). Лимит — до 20₪ на ученика; рекомендуют принести мелкие деньги. Всё без упаковки, кроме открытки.';
  const parents = 'Школьная ярмарка поделок — среда, 13 января. В школе Ребёнок сможет купить бумажный фонарь (6₪), брелок (8₪), открытку (5₪). Лимит — до 20₪; рекомендуется дать мелкие деньги. Все без упаковки, кроме открытки.\nСо слов родителей.';
  const once = 'Ярмарка поделок в школе — среда, 13 января. Бумажный фонарь с лентой (6₪), брелок (8₪), открытка (5₪). Лимит — до 20₪ на ученика, дать мелкие деньги. Всё без упаковки, кроме открытки.';
  assert.deepEqual(join(once, school, parents), [once], 'two wordings of one fair are one text');
  // Something to bring, an amount, a day, a link or a "no" that is not in it is told after it.
  const trip = 'Экскурсия — вторник, 5 января. Сбор в 8:00.';
  for (const lost of ['Взять форму с подписью.', 'Приходить к 7:45.', 'Сдать 200 шекелей.', 'Записаться по ссылке https://example.org/form.', 'Сбор не у школы.', 'Собрание в понедельник.', 'Экскурсия, взять бутылку воды и кепку.', 'Сдать деньги наличными.'])
    assert.deepEqual(join(trip, trip, `${trip} ${lost}`), [`${trip} ${lost}`], lost);
  assert.deepEqual(join(`${trip} Взять бутылку воды.`, trip, 'Взять бутылку воды и кепку.'), [`${trip} Взять бутылку воды. Взять бутылку воды и кепку.`]);
  // The same link reads the same whatever stands after it.
  const linked = 'Записаться до 5 января: https://example.org/form.';
  assert.deepEqual(join('Записаться по https://example.org/form, до 5 января.', linked, 'Записаться (https://example.org/form) до 5 января.'), ['Записаться по https://example.org/form, до 5 января.']);
  assert.deepEqual(join('Сдать форму: https://forms.gle/abcdef', 'Сдать форму: https://forms.gle/AbCdEf'.concat('.'), 'Сдать форму.'), ['Сдать форму: https://forms.gle/AbCdEf.'], 'an address in other letters is another one');
  assert.deepEqual(join('Сдать форму: HTTPS://forms.gle/AbCdXX', 'Сдать форму: HTTPS://forms.gle/AbCdEf', 'Сдать форму.'), ['Сдать форму: HTTPS://forms.gle/AbCdEf']);
  assert.deepEqual(join('Сдать 50 шекелей необязательно.', 'Необходимо сдать 50 шекелей.', 'Сдать 50 шекелей.'), ['Необходимо сдать 50 шекелей.']);
  // What nobody said is not told: then it is made of their own words.
  for (const wrong of ['Экскурсия — среда, 5 января. Сбор в 8:00.', 'Экскурсия — вторник, 5 января. Сбор в 8:30.', `${trip} Записаться: https://example.net/x`, `${trip} Не опаздывать.`, `${trip} Приходить необязательно.`])
    assert.deepEqual(join(wrong, trip, 'Экскурсия — вторник, 5 января.'), [trip], wrong);
  assert.deepEqual(join(undefined, trip, 'Экскурсия — вторник, 5 января.'), [trip]);
  // That only parents say so is kept, and is not said of what the school announced too.
  assert.deepEqual(join(trip, `${trip}\nСо слов родителей.`, `${trip}\nСо слов родителей.`), [`${trip} Со слов родителей.`]);
});
test('a text written for several is of no use once one of them says something else or is left out', () => {
  const moved = settle({ same: [{ ids: ['n1', 'n2'], text: 'Общий текст.' }], replaced: [{ id: 'k1', by: 'n1', how: 'changed' }] }, [found('n1', { text: 'Сбор в школе.' }), found('n2', { text: 'Сбор в школе.' })], [known(1, { text: 'Сбор в парке.' })]);
  assert.deepEqual(texts(moved.told), ['Сбор в школе. Раньше сообщали: Сбор в парке.']);
  const absent = settle({ ...nothing, same: [{ ids: ['n1', 'n2', 'n9'], text: 'Общий текст.' }] }, [found('n1', { text: 'Сбор в школе.' }), found('n2', { text: 'Сбор в школе.' })], []);
  assert.deepEqual(texts(absent.told), ['Сбор в школе.']);
  // Yesterday's change still names the old place, and today's text may have taken that one.
  const before = 'Сбор у главного входа. Раньше сообщали: Сбор у бокового входа.';
  const later = settle({ ...nothing, same: [{ ids: ['k1', 'n1'], text: 'Сбор у бокового входа. Взять воду.' }] }, [found('n1', { text: 'Взять воду.' })], [known(1, { text: before })]);
  assert.deepEqual(texts(later.told), [`${before} Взять воду.`]);
});
test('one finding replaces another of the same digest, and what is called off is not kept for its day', () => {
  const moved = settle({ ...nothing, replaced: [{ id: 'n1', by: 'n2', how: 'changed' }] }, [found('n1'), found('n2', { day: '2026-12-24' })], []);
  assert.deepEqual(moved.told.map(t => [t.text, t.day, t.sources.map(source => source.id)]), [['Дело n2. Раньше сообщали: Дело n1', '2026-12-24', ['s-n1', 's-n2']]]);
  const off = settle({ ...nothing, replaced: [{ id: 'k1', by: 'n1', how: 'called_off' }] }, [found('n1')], [known(1)]);
  assert.deepEqual(off.told.map(t => [t.text, t.day]), [['Дело n1. Раньше сообщали: Известное 1', null]]); assert.deepEqual(off.kept, []);
  const round = settle({ ...nothing, replaced: [{ id: 'n1', by: 'n2', how: 'called_off' }, { id: 'n2', by: 'n1', how: 'called_off' }] }, [found('n1'), found('n2')], []);
  assert.deepEqual(texts(round.told), ['Дело n2. Раньше сообщали: Дело n1'], 'neither is lost');
});
test('another hour on the same day, or one said without the day, replaces what was told, with the rest of it', () => {
  for (const day of ['2026-12-22', null]) {
    const { told, kept } = settle({ ...nothing, replaced: [{ id: 'k1', by: 'n1', how: 'changed' }] }, [found('n1', { day, text: 'Автобус в 8:30.' })], [known(1, { text: 'Автобус в 8:00, взять 10 шекелей.' })]);
    assert.deepEqual(told.map(t => [t.text, t.day]), [['Автобус в 8:30. Раньше сообщали: Автобус в 8:00, взять 10 шекелей.', '2026-12-22']]);
    assert.deepEqual(kept, []);
  }
});
test('the last word on a thing stands, however the reply puts it', () => {
  const day = '2026-12-24', first = { id: 'k1', by: 'n1' }, chained = { id: 'n1', by: 'n2' }, direct = { id: 'k1', by: 'n2' };
  for (const second of [chained, direct]) for (const [one, two, left] of [['changed', 'called_off', null], ['called_off', 'changed', day]] as const) {
    const links = [{ ...first, how: one }, { ...second, how: two }];
    for (const replaced of [links, [...links].reverse()]) for (const last of [day, null]) {
      const { told, kept } = settle({ ...nothing, replaced }, [found('n1', { day, said: 1 }), found('n2', { day: last, said: 2, shown: false })], [known(1, { day })]);
      assert.deepEqual(told.map(t => [t.text, t.day]), [['Дело n2. Раньше сообщали: Дело n1. Раньше сообщали: Известное 1', left]], JSON.stringify(replaced)); assert.deepEqual(kept, []);
    }
  }
  // What was said before cannot call off what was said after it.
  assert.deepEqual(texts(settle({ ...nothing, replaced: [{ id: 'n2', by: 'n1', how: 'called_off' }] }, [found('n1', { said: 1 }), found('n2', { said: 2 })], []).told), ['Дело n1', 'Дело n2']);
});
test('what may have been said before or after stays, and says that it is not certain', () => {
  const day = '2026-12-24', moved = '2026-12-27';
  // The announcement was written before its change, and edited or added to after it.
  const old = found('n1', { day, since: 1, said: 3 });
  for (const [how, next] of [['changed', moved], ['changed', null], ['called_off', day], ['called_off', null]] as const) {
    const { told, kept } = settle({ ...nothing, replaced: [{ id: 'n1', by: 'n2', how }] }, [old, found('n2', { day: next, said: 2, shown: false })], []);
    assert.deepEqual(told.map(t => [t.text, t.day]), [['Дело n1.' + doubt, day], ['Дело n2', next]], how); assert.deepEqual(kept, []);
  }
  // Called off and back on, in messages of which nobody can say which was the last: whatever the
  // reply makes of them, the day is kept.
  const spans: [number, number][] = [[1, 1], [1, 3], [2, 2], [2, 4], [3, 3]], hows = ['changed', 'called_off'] as const;
  for (const [s1, e1] of spans) for (const [s2, e2] of spans) for (const one of hows) for (const two of hows) for (const second of ['k1', 'n1']) for (const turn of [false, true]) for (const last of [day, null]) {
    const replaced = [{ id: 'k1', by: 'n1', how: one }, { id: second, by: 'n2', how: two }], once = s1 === e2 && s2 === e1, sure = e1 <= s2 ? two : e2 <= s1 ? one : null;
    const { told, kept } = settle({ ...nothing, replaced: turn ? replaced.reverse() : replaced }, [found('n1', { day, since: s1, said: e1 }), found('n2', { day: last, since: s2, said: e2 })], [known(1, { day })]);
    const all = [...told, ...kept], about = JSON.stringify({ s1, e1, s2, e2, replaced, last });
    for (const text of ['Дело n1', 'Дело n2', 'Известное 1']) assert.ok(all.some(item => item.text.includes(text)), about);
    // On again, or not certainly off, while the reply puts one in the place of the other.
    if (one !== two && !once && sure !== 'called_off') assert.ok(all.some(item => item.day === day), about);
  }
  // A message that comes days late does not undo what was said after it.
  const late = settle({ ...nothing, replaced: [{ id: 'k1', by: 'n1', how: 'called_off' }] }, [found('n1', { day: null, said: 1 })], [known(1, { said: 2 })]);
  assert.deepEqual([texts(late.told), texts(late.kept)], [['Дело n1'], ['Известное 1.' + doubt]]);
  // What would not fit one message together is told apart, and nothing is cut. It says so once.
  const long = known(1, { text: 'Раз '.repeat(745).trim() }), off = [found('n1', { day: null, text: 'Отмена поездки в четверг, 24 декабря' })];
  const apart = settle({ ...nothing, replaced: [{ id: 'k1', by: 'n1', how: 'called_off' }] }, off, [long]);
  assert.deepEqual([texts(apart.told), texts(apart.kept)], [['Отмена поездки в четверг, 24 декабря'], [long.text + '.' + doubt]]);
  assert.deepEqual(settle({ ...nothing, unsure: true }, [], apart.kept).kept, apart.kept);
});
test('what is said of one note of a thing is said of every note of it', () => {
  const day = '2026-12-24', moved = '2026-12-27';
  for (const [how, next, left] of [['changed', moved, moved], ['called_off', null, null], ['called_off', day, null]] as const) for (const id of ['n1', 'k1']) {
    const { told, kept } = settle({ same: [{ ids: ['k1', 'n1'] }], replaced: [{ id, by: 'n2', how }] }, [found('n1', { day, said: 1 }), found('n2', { day: next, said: 2 })], [known(1, { day }), known(2, { day })]);
    assert.deepEqual([told.map(t => t.day), texts(kept)], [[left], ['Известное 2']], `${how} ${id}`);
    for (const text of ['Дело n2', 'Дело n1', 'Известное 1']) assert.ok(told[0]!.text.includes(text));
  }
  // Notes of different days are not one thing, and what is said of one is not said of the other.
  assert.deepEqual(texts(settle({ same: [{ ids: ['k1', 'n1'] }], replaced: [{ id: 'n1', by: 'n2', how: 'called_off' }] }, [found('n1', { day: moved, said: 1 }), found('n2', { day: null, said: 2 })], [known(1, { day })]).kept), ['Известное 1']);
});
test('what is for everybody stays so when one child\'s group says it too, or changes it', () => {
  const all = found('n1', { children: [] }), one = found('n2', { chats: ['class@g.us'] });
  assert.deepEqual(settle({ ...nothing, same: [{ ids: ['n1', 'n2'] }] }, [all, one], []).told.map(t => t.children), [[]]);
  assert.deepEqual(settle({ ...nothing, replaced: [{ id: 'k1', by: 'n1', how: 'changed' }] }, [found('n1')], [known(1, { children: [] })]).told.map(t => t.children), [[]]);
});
test('what an edited message said before explains what it says now, and is not told as true', () => {
  const edited = { ...known(1), changed: true };
  assert.deepEqual(settle(nothing, [found('n1')], [edited]).kept, []);
  assert.deepEqual(texts(settle({ ...nothing, same: [{ ids: ['n1', 'k1'] }] }, [found('n1')], [edited]).told), ['Дело n1']);
  assert.deepEqual(texts(settle({ ...nothing, replaced: [{ id: 'k1', by: 'n1', how: 'called_off' }] }, [found('n1', { shown: false })], [edited]).told), ['Дело n1. Раньше сообщали: Известное 1']);
});
test('a change for one child leaves what both were told, and says so, unless it comes from the chat that told it', () => {
  const both = known(1, { children: ['Ребёнок', 'Другой ребёнок'] }), school = 'school@g.us', klass = 'class@g.us';
  for (const how of ['changed', 'called_off'] as const) {
    const change = { ...nothing, replaced: [{ id: 'k1', by: 'n1', how }] };
    for (const [item, chats] of [[both, [klass]], [{ ...both, chats: [school, klass] }, [klass]], [{ ...both, children: [] }, [klass]]] as const) {
      const { told, kept } = settle(change, [found('n1', { chats: [...chats], shown: false })], [item]);
      assert.deepEqual([texts(told), texts(kept)], [['Дело n1'], ['Известное 1.' + doubt]], how);
    }
    // The chat was assigned to a child only after it had told everybody.
    for (const item of [both, known(1, { children: [] })]) assert.deepEqual(settle(change, [found('n1')], [item]).kept, []);
    // One of the chats that told the same children speaks for them.
    assert.deepEqual(settle(change, [found('n1', { chats: [klass] })], [known(1, { chats: [school, klass] })]).kept, []);
  }
});
test('one change of two days leaves each on its own', () => {
  const [one, two, later] = ['2026-12-24', '2026-12-25', '2026-12-27'], known2 = [known(1, { day: one }), known(2, { day: two })];
  const all = (how: 'changed' | 'called_off') => ['k1', 'k2'].map(id => ({ id, by: 'n1', how }));
  for (const turn of [false, true]) {
    const by = (how: 'changed' | 'called_off', day: string | null) => {
      const { told, kept } = settle({ ...nothing, replaced: turn ? all(how).reverse() : all(how) }, [found('n1', { day })], known2);
      return [told.map(t => t.day), kept.map(k => [k.day, k.text.endsWith(doubt)])];
    };
    assert.deepEqual(by('changed', one), [[one], [[two, true]]]);
    assert.deepEqual(by('changed', null), [[null], [[one, true], [two, true]]]);
    // Both moved to one day, or both off, is another thing.
    assert.deepEqual(by('changed', later), [[later], []]);
    for (const day of [one, null]) assert.deepEqual(by('called_off', day), [[null], []]);
  }
});
test('nothing is replaced by what is unknown, or for other children', () => {
  const cases: [string, string, Partial<Found>][] = [['k1', 'n9', {}], ['k9', 'n1', {}], ['n1', 'n1', {}], ['k1', 'n1', { children: ['Другой ребёнок'], chats: ['class@g.us'] }]];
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
  let down = false;
  const { service, store, scheduler } = await monday('2026-12-24 Концерт', reachable(() => down, { analyze }));
  assert.equal(sent(service).length, 1);
  say(service, 'b', '2026-12-23 Собрание', at(21, '20:00'));
  await scheduler.tick(at(22)); down = true;
  store.edit(group, 'a', '2026-12-24 Концерт в другом зале', at(22, '20:00'));
  for (let when = at(23); when < at(25, '12:00'); when += 900000) await scheduler.tick(when);
  const reminders = sent(service).filter(text => text.startsWith('Напоминание'));
  assert.equal(reminders.length, 1);
  assert.match(reminders[0]!, /Концерт\. Подробности\. Новые сообщения могли это изменить, проверьте в группе\./); store.close();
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
test('what stood when a period was given up is not certain any more', async () => {
  let broken = false;
  const { service, store, scheduler } = await monday('2026-12-24 Экскурсия', { analyze: async (messages, context) => { if (broken) throw new Error('bad reply'); return analyze(messages, context); } }, { maxDigestAttempts: 2 });
  broken = true; say(service, 'b', 'Экскурсия отменена', at(22));
  await scheduler.tick(at(22)); await scheduler.tick(at(22, '18:05'));
  broken = false; await scheduler.tick(at(23));
  assert.match(sent(service).at(-1)!, /Завтра, четверг, 24 декабря\n1\. Ребёнок: Экскурсия\. Подробности\. Новые сообщения могли это изменить, проверьте в группе\./);
  assert.equal(rows(service).length, 1); store.close();
});
test('a period given up does not lose what an edit has moved meanwhile', async () => {
  let broken = false;
  const { service, store, scheduler } = await monday('2026-12-22 Экскурсия', { analyze: async (messages, context) => { if (broken) throw new Error('bad reply'); return analyze(messages, context); } }, { maxDigestAttempts: 1 });
  store.edit(group, 'a', '2026-12-25 Экскурсия', at(21, '18:02'));
  broken = true; for (const day of [22, 23]) await scheduler.tick(at(day));
  broken = false; await scheduler.tick(at(24));
  assert.match(sent(service).at(-1)!, /Завтра, пятница, 25 декабря\n1\. Ребёнок: Экскурсия/); store.close();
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
  for (const [extra, told] of [[{}, false], [{ dueAt: '2026-12-21T19:00:00+02:00' }, false], [{ dueAt: '2026-12-21T22:00:00+02:00' }, true], [{ basis: 'report', priority: 'important' }, true], [{ basis: 'report', priority: 'routine' }, false], [{ basis: 'question', dueAt: '2026-12-21T22:00:00+02:00' }, false]] as const) {
    const { service, store } = await monday('Сообщение', { analyze: finding(extra) });
    assert.equal(/Дело\. Подробности\./.test(sent(service)[0]!), told, JSON.stringify(extra));
    assert.equal(rows(service).length, 0); store.close();
  }
});
test('a thing told in two groups stands while one of them is followed', async () => {
  const { service, store } = setup({ analyze, digest: async (notes, context) => ({
    ...await digest(notes, context), same: [{ ids: ['n1', 'n2'] }] }) }, twoGroups);
  const timer = new Scheduler(service);
  await timer.tick(at(21, '08:00'));
  say(service, 'a', '2026-12-23 Праздник', at(21));
  say(service, 'b', '2026-12-23 Праздник', at(21), { chatId: other });
  await timer.tick(at(21));
  assert.equal(rows(service).length, 1);
  const all = service.groups;
  for (const left of [group, other]) {
    service.setGroups(all.filter(g => g.id === left));
    assert.match(service.reminders(at(22))[0]!.plain, /1\. Ребёнок: Праздник\. Подробности\.$/, left);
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
  Object.assign(reply, { same: [['n1', 'n2'], { ids: ['n1', 'k1'], text: 5 }, { ids: ['n2', 'k2'], text: ' Концерт. ' }], replaced: [] });
  assert.deepEqual((await model.digest([], {})).same, [{ ids: ['n1', 'n2'] }, { ids: ['n1', 'k1'], text: undefined }, { ids: ['n2', 'k2'], text: 'Концерт.' }]);
});
test('a digest that was waited for in vain is not asked for again at once, and an alert or a question is', async () => {
  for (const [forDigests, question, asked] of [[true, false, 1], [false, false, 3], [true, true, 3]] as const) {
    let calls = 0;
    const model = new JsonModel({ llmBaseUrl: 'http://x', llmApiKey: '', llmModel: 'm', llmJsonMode: true }, (async () => { calls++; throw new DOMException('late', 'TimeoutError'); }) as typeof fetch, forDigests);
    await assert.rejects(question ? model.searchTerms('когда?') : model.digest([], {}), { name: 'TimeoutError' });
    assert.equal(calls, asked);
  }
});
test('a digest whose last step has no readable answer or comes too late is tried again, and then told without it', async () => {
  for (const error of [new Error('bad reply'), new DOMException('late', 'TimeoutError')]) {
    let broken = false;
    const { service, store, scheduler } = await monday('2026-12-23 Концерт', { digest: async (notes, context) => { if (broken) throw error; return digest(notes, context); } });
    broken = true;
    say(service, 'b', '2026-12-25 Собрание', at(22));
    await scheduler.tick(at(22)); await scheduler.tick(at(22, '18:05'));
    assert.equal(sent(service).length, 1);
    await scheduler.tick(at(22, '18:10'));
    assert.equal(sent(service).length, 2);
    assert.match(sent(service)[1]!, /Завтра, среда, 23 декабря\n1\. Ребёнок: Концерт\. Подробности\. Новые сообщения могли это изменить, проверьте в группе\.[\s\S]*2\. Ребёнок: Собрание\. Подробности\.\n[\s\S]*Обзор\./);
    assert.deepEqual(rows(service).map(row => row.text), ['Собрание. Подробности.' + doubt, 'Концерт. Подробности.' + doubt]); store.close();
  }
});
test('what a digest without its last step could not settle is not certain later either', async () => {
  let broken = false;
  const { service, store, scheduler } = await monday('2026-12-24 Экскурсия', { digest: async (notes, context) => { if (broken) throw new Error('bad reply'); return digest(notes, context); } });
  broken = true; say(service, 'b', 'Экскурсия отменена', at(22));
  for (const time of ['18:00', '18:05', '18:10']) await scheduler.tick(at(22, time));
  broken = false; await scheduler.tick(at(23));
  assert.match(sent(service).at(-1)!, /Завтра, четверг, 24 декабря\n1\. Ребёнок: Экскурсия\. Подробности\. Новые сообщения могли это изменить, проверьте в группе\./);
  assert.equal(sent(service).at(-1)!.match(/могли это изменить/g)!.length, 1); store.close();
});
test('a cancellation is not lost when the last step fails once', async () => {
  let failures = 1;
  const { service, store, scheduler } = await monday('2026-12-24 Экскурсия', { digest: async (notes, context, agenda = []) => {
    if (agenda.length && failures-- > 0) throw new Error('bad reply');
    return { ...await digest(notes, context), replaced: agenda.length ? [{ id: agenda[0]!.id, by: 'n1', how: 'called_off' as const }] : [] };
  } });
  say(service, 'b', 'Экскурсия отменена', at(22));
  await scheduler.tick(at(22)); await scheduler.tick(at(22, '18:05'));
  assert.match(sent(service)[1]!, /Экскурсия отменена/); assert.equal(rows(service).length, 0); store.close();
});
test('a digest that was due before the rest days began, and cannot be sent any more, leaves the reminder', async () => {
  // Off or without a model from 20:00 on Thursday until quiet hours, and until Friday.
  for (const [back, told] of [[at(24, '20:30'), true], [at(25, '08:00'), false]] as const) {
    const { service, store, scheduler } = await monday('2026-12-27 Принести форму', {}, { skipRestDays: true });
    for (const day of [22, 23]) await scheduler.tick(at(day));
    await scheduler.tick(back); await scheduler.tick(back + 60000);
    assert.equal(sent(service).length, told ? 2 : 1);
    if (told) assert.match(sent(service)[1]!, /^Напоминание[\s\S]*Воскресенье, 27 декабря\n1\. Ребёнок: Принести форму/);
    store.close();
  }
});
test('an announcement edited into a cancellation is told, also when nobody wrote anything else', async () => {
  for (const linked of [true, false]) {
    const { service, store, scheduler } = await monday('2026-12-25 Экскурсия', {
      analyze: async (messages, context) => { const read = await analyze(messages, context); return /отменена/.test(messages[0]!.text) ? { ...read, findings: read.findings.map(f => ({ ...f, actionable: false })) } : read; },
      digest: async (notes, context, agenda = []) => ({ ...await digest(notes, context), replaced: linked && agenda.length ? [{ id: agenda[0]!.id, by: 'n1', how: 'called_off' as const }] : [] }) });
    store.edit(group, 'a', 'Экскурсия отменена', at(22, '10:00'));
    await scheduler.tick(at(22));
    assert.match(sent(service)[1]!, linked ? /1\. Ребёнок: Экскурсия отменена\. Подробности\. Раньше сообщали: Экскурсия\. Подробности\./ : /В группах/);
    assert.equal(rows(service).length, 0); store.close();
  }
});
test('the model that reads the messages is shown what the family is going to be reminded of', async () => {
  const seen: { chat: string; agenda: unknown }[] = [];
  const { service, store } = setup({ analyze: async (messages, context) => { seen.push({ chat: messages[0]!.chat_id, agenda: (context as { agenda?: unknown }).agenda }); return analyze(messages, context); } },
    { groups: [{ id: group, name: 'Класс', children: ['Ребёнок'] }, { id: other, name: 'Сад', children: ['Другой ребёнок'] }] });
  const timer = new Scheduler(service);
  await timer.tick(at(21, '08:00'));
  say(service, 'a', '2026-12-25 Экскурсия', at(21)); await timer.tick(at(21));
  say(service, 'b', 'Перенесли', at(22)); say(service, 'c', 'Новости', at(22), { chatId: other }); await timer.tick(at(22));
  assert.deepEqual(seen, [{ chat: group, agenda: undefined }, { chat: group, agenda: [{ day: '2026-12-25', text: 'Экскурсия. Подробности.' }] }, { chat: other, agenda: undefined }]); store.close();
});
test('what is written in quiet hours does not say tomorrow, for it is read on another day', async () => {
  const { service, store } = await monday('2026-12-23 Концерт');
  assert.match(service.reminders(at(22, '19:00'))[0]!.plain, /Завтра, среда, 23 декабря/);
  const late = service.reminders(at(22, '21:00'))[0]!.plain;
  assert.match(late, /\nСреда, 23 декабря/); assert.doesNotMatch(late, /Завтра/); store.close();
});
