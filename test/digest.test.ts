import test from 'node:test';
import assert from 'node:assert/strict';
import { attachedLine, digestParts, period, plainText, type DigestView } from '../src/digest.js';
import { DELETED, UNREAD_PICTURE } from '../src/db.js';
import { Telegram } from '../src/telegram.js';
import { Scheduler } from '../src/scheduler.js';
import { fixture, group, now, setup } from './helpers.js';

const timezone = 'Asia/Jerusalem';
const view = (extra: Partial<DigestView> = {}): DigestView => ({ from: Date.parse('2026-12-23T20:00:00+02:00'), to: Date.parse('2026-12-24T20:01:00+02:00'), timezone, empty: false, today: '2026-12-24', days: [], actions: [], groups: [], attached: [], ...extra });
const none = { videos: 0, people: 0, albums: 0, images: 0, documents: 0, voices: 0 };
const one = (v: DigestView) => { const parts = digestParts(v); assert.equal(parts.length, 1); return parts[0]!; };

test('a digest is named by the days it tells about', () => {
  const at = (from: string, to: string) => period(Date.parse(`${from}:00+02:00`), Date.parse(`${to}:00+02:00`), timezone);
  assert.equal(at('2026-12-23T20:00', '2026-12-24T20:00'), 'четверг, 24 декабря');
  assert.equal(at('2026-12-24T20:00', '2026-12-27T20:00'), '25–27 декабря');
  assert.equal(at('2026-12-30T20:00', '2027-01-02T20:00'), '31 декабря – 2 января');
  assert.equal(at('2026-12-22T17:00', '2026-12-24T20:00'), '22–24 декабря', 'something said before the evening is of its own day');
  assert.equal(at('2026-12-23T10:00', '2026-12-24T10:00'), '23 декабря, 10:00 – 24 декабря, 10:00');
  assert.equal(at('2026-12-24T14:00', '2026-12-24T19:00'), '24 декабря, 14:00–19:00');
});
test('every paragraph with Hebrew starts from the left, and a name keeps its own order', () => {
  for (const name of ['הורי גן 26-27', '26-27 הורי גן', '"גן" (שמש)', '(3) גן "שמש"']) {
    const { html, plain } = one(view({ actions: [{ children: [], text: `Записаться: קייטנה` }], groups: [{ group: name, children: [], summary: `שלום сказали всем.` }], attached: [{ ...none, group: name, children: ['Ребёнок/ילד'], videos: 1 }] }));
    const escaped = name;
    assert.ok(html.includes(`<summary>\u200e<b>\u2068${escaped}\u2069</b></summary><p>\u200e\u2068שלום\u2069 сказали`), html);
    assert.ok(html.includes(`<b>Ребёнок</b> · \u2068${escaped}\u2069 — 1 видео`), html);
    for (const row of plain.split('\n').filter(text => /[\u0590-\u05ff]/.test(text))) assert.equal(row[0], '\u200e', row);
  }
});
test('a date inside Hebrew words stands out without breaking them up', () => {
  const { html } = one(view({ actions: [{ children: [], text: 'Прийти на «מסיבה 24.12 בגן».' }] }));
  assert.ok(html.includes('«\u2068מסיבה <b>24.12</b> בגן\u2069»'), html);
});
test('marks of direction in a name cannot turn the text around it', () => {
  const { html } = one(view({ groups: [{ group: '\u202eגן\u2069', children: [], summary: 'Тихо\u202e.' }] }));
  assert.doesNotMatch(html, /[\u202a-\u202e]/);
  assert.equal(html.split('\u2068').length, html.split('\u2069').length);
});
test('what a model or a chat wrote never becomes markup', () => {
  const evil = '</p><a href="https://evil.example">x</a> & <b>';
  const { html } = one(view({ actions: [{ children: [evil], text: evil }], groups: [{ group: evil, children: [evil], summary: evil }], attached: [{ ...none, group: evil, children: [], voices: 1 }] }));
  const tags = new Set([...html.matchAll(/<\/?([a-z0-9]+)/g)].map(tag => tag[1]));
  assert.deepEqual([...tags].sort(), ['a', 'b', 'details', 'h2', 'h3', 'hr', 'li', 'ol', 'p', 'summary']);
  assert.equal(html.split('<p>').length, html.split('</p>').length);
  for (const [, href] of html.matchAll(/<a href="([^"]*)"/g)) assert.equal(new URL(href!).origin, 'https://evil.example');
});
test('dates and times stand out, and a link is named by the site it leads to', () => {
  const { html, plain } = one(view({ actions: [{ children: ['Ребёнок'], text: `До 28 декабря, 17:00–18:30 или 3.1.2027 заплатить 20.10 ₪ и записаться (https://bank.example@www.site.example/a?b='1'&c=2).` }] }));
  assert.deepEqual([...html.matchAll(/<b>([^<]*)<\/b>/g)].map(found => found[1]), ['Ребёнок:', '28 декабря', '17:00–18:30', '3.1.2027']);
  assert.match(html, /<a href="https:\/\/bank\.example@www\.site\.example\/a\?b=%271%27&amp;c=2">site\.example<\/a>/);
  const links = (text: string) => [...one(view({ actions: [{ children: [], text }] })).html.matchAll(/href="([^"]*)"/g)].map(found => found[1]);
  assert.deepEqual(links('Форма “https://forms.example/ABC”, лагерь (https://site.example/Camp_(2026)).'), ['https://forms.example/ABC', 'https://site.example/Camp_(2026)']);
  assert.match(plain, /https:\/\/bank\.example@www\.site\.example\/a\?b=/, 'the plain text keeps the whole address');
});
test('videos and photos of people are mentioned, and only the rest was not read', () => {
  const about = { group: 'Класс', children: [] };
  assert.equal(attachedLine({ ...about, ...none, videos: 2, people: 5 }), '2 видео, 5 фото с людьми');
  assert.equal(attachedLine({ ...about, ...none, images: 1, documents: 2, voices: 5 }), 'не прочитано: 1 картинка, 2 документа, 5 голосовых');
  assert.equal(attachedLine({ ...about, ...none, people: 1, albums: 2 }), '1 фото с людьми, 2 документа с фото людей');
  assert.equal(attachedLine({ ...about, ...none, people: 1, voices: 1 }), '1 фото с людьми; не прочитано: 1 голосовое');
});
test('a long digest is cut between blocks, and its list goes on counting', () => {
  const actions = Array.from({ length: 40 }, (_, i) => ({ children: [], text: `Дело ${i + 1} ${'слово '.repeat(60)}` }));
  const parts = digestParts(view({ actions, groups: [{ group: 'Класс', children: [], summary: 'Итог.' }] }));
  assert.ok(parts.length > 2);
  for (const { plain } of parts) assert.ok(plain.length <= 4096);
  for (const { html } of parts) for (const tag of ['ol', 'li', 'details', 'p', 'h3']) assert.equal(html.split(new RegExp(`<${tag}[ >]`)).length, html.split(`</${tag}>`).length, tag);
  assert.equal(parts.flatMap(part => [...part.html.matchAll(/<li>/g)]).length, 40);
  for (const { html } of parts) {
    const first = /<ol start="(\d+)"><li>Дело (\d+)/.exec(html);
    if (html.includes('<ol')) { assert.ok(first, html); assert.equal(first[1], first[2]); }
    assert.doesNotMatch(html, /(<\/h3>|<hr\/>)$/, 'a heading goes with what it is about');
  }
  assert.match(plainText(parts), /40\. Дело 40/);
  for (let words = 1; words < 90; words++) {
    const cut = digestParts(view({ actions: [{ children: [], text: 'слово '.repeat(words) }], groups: [{ group: 'Класс', children: [], summary: 'Итог '.repeat(20) }], attached: [{ ...none, group: 'Класс', children: [], videos: 1 }] }), 400);
    for (const { html } of cut) assert.doesNotMatch(html, /(<\/h3>|<hr\/>)$/);
  }
});
test('people are counted by group, and a quiet day says so', async () => {
  const { service, store } = setup({ analyze: async () => ({ overview: '', memories: [], findings: [] }), digest: async () => ({ same: [], replaced: [], groups: [] }) });
  service.ingest([fixture('photo', { kind: 'image', attachment: '{}' }), fixture('album', { kind: 'document', attachment: '{}' }), fixture('clip', { kind: 'video' }), fixture('voice', { kind: 'audio' })]);
  for (const m of store.messages(0, now, [group])) if (['photo', 'album'].includes(m.external_id)) assert.ok(store.finishAttachment(m.id, 'people'));
  service.ingest([fixture('gone', { kind: 'video' })]);
  store.db.prepare('UPDATE messages SET text=? WHERE external_id=?').run(DELETED, 'gone');
  assert.match((await service.summarize(now - 3600000, now)).text, /Ничего важного\.\n\n📎 Ребёнок · Класс — 1 видео, 1 фото с людьми, 1 документ с фото людей; не прочитано: 1 голосовое$/);
  store.close();
});
test('a group where nothing but photos of people was sent still has its line', async () => {
  const { service, store } = setup({ analyze: async () => assert.fail('there is nothing to read'), digest: async () => assert.fail('there is nothing to tell') });
  service.ingest([fixture('photo', { kind: 'image', text: UNREAD_PICTURE, attachment: '{}' }), fixture('another', { kind: 'image', text: UNREAD_PICTURE, attachment: '{}' })]);
  for (const m of store.messages(0, now, [group])) assert.ok(store.finishAttachment(m.id, 'people'));
  assert.match((await service.summarize(now - 3600000, now)).text, /Ничего важного\.\n\n📎 Ребёнок · Класс — 2 фото с людьми$/);
  store.close();
});

const env = { telegramToken: 'mock', telegramChats: ['111'], telegramUsers: ['11'] };
/** A Telegram that answers with `refuse`, when it returns an error code. */
const telegram = (refuse: (method: string, body: any) => number | undefined) => {
  const sent: { method: string; body: any }[] = [];
  const request = (async (url: string, init: RequestInit) => {
    const method = String(url).split('/').pop()!, body = JSON.parse(String(init.body)), code = refuse(method, body);
    if (/^send(Rich)?Message$/.test(method)) sent.push({ method, body });
    return code ? Response.json({ ok: false, error_code: code, description: 'no' }, { status: code }) : Response.json({ ok: true, result: { message_id: 1 } });
  }) as unknown as typeof fetch;
  return { sent, request };
};
const parts = [{ html: '<h2>Сводка</h2>', plain: 'Сводка' }, { html: '<p>Конец</p>', plain: 'Конец' }];
test('a digest Telegram refuses arrives as plain text, once and in its place', async () => {
  const { service, store } = setup(), { sent, request } = telegram((method, body) => method === 'sendRichMessage' && body.rich_message.html.includes('Сводка') ? 400 : undefined);
  store.enqueueRich('digest', '111', parts, true, true);
  const bot = new Telegram(service, env, request);
  await bot.deliver(); await bot.deliver();
  assert.deepEqual(sent.map(s => s.body.text ?? s.body.rich_message.html), ['<h2>Сводка</h2>', 'Сводка', '<p>Конец</p>']);
  assert.ok(sent.every(s => s.body.disable_notification === true));
  assert.equal(sent[1]!.body.parse_mode, undefined);
  assert.equal(store.stats().pendingDelivery, 0);
  assert.equal(store.db.prepare("SELECT count(*) n FROM outbox WHERE last_error LIKE 'Rich message refused (400 no)%'").get()!.n, 1);
  store.close();
});
test('a digest that could not be delivered for another reason waits as it is', async () => {
  const { service, store } = setup(), { sent, request } = telegram(() => 502);
  store.enqueueRich('digest', '111', parts, true, true);
  await new Telegram(service, env, request).deliver();
  assert.deepEqual(sent.map(s => s.method), ['sendRichMessage']);
  assert.equal(store.stats().pendingDelivery, 2); assert.equal(store.stats().deliveryFailures, 1);
  store.close();
});
test('on schedule, by command and from the menu a digest is a rich message', async () => {
  const { service, store } = setup();
  service.ingest([fixture('a', { timestamp: Date.now() - 60000, historical: true })]);
  const rich = () => store.db.prepare('SELECT text,rich FROM outbox WHERE rich IS NOT NULL').all() as { text: string; rich: string }[];
  const { sent, request } = telegram(() => undefined), bot = new Telegram(service, env, request);
  const dm = { id: 11, type: 'private' };
  await bot.handle({ update_id: 1, message: { chat: dm, from: { id: 11 }, text: '/summary 24h' } });
  assert.equal(rich().length, 1); assert.equal(sent.at(-1)!.method, 'sendRichMessage');
  await bot.handle({ update_id: 2, callback_query: { id: 'c', data: 'summary', from: { id: 11 }, message: { message_id: 5, chat: dm } } });
  assert.equal(rich().length, 2);
  const scheduler = new Scheduler(service);
  await scheduler.tick();
  const key = `schedule:${service.config.digests[0]!.name}`;
  store.set(key, { ...store.get<object>(key, {}), next: Date.now() });
  await scheduler.tick();
  assert.equal(rich().length, 4, 'one for each parent');
  for (const { text, rich: html } of rich()) { assert.match(html, /^<h2>Сводка за /); assert.match(text, /^Сводка за /); }
  store.close();
});
