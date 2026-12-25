import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { getMediaKeys, proto } from '@whiskeysockets/baileys';
import { AttachmentReader, attachmentSource, downloadAttachment, MAX_ATTACHMENT_BYTES, PEOPLE, PictureModel, pictureType, Unasked, unpackVoice, VoiceModel, type Withheld } from '../src/attachments.js';
import { loadEnv } from '../src/config.js';
import { DELETED, PEOPLE_PHOTO, UNREAD_PICTURE, UNREAD_VOICE } from '../src/db.js';
import { JsonModel } from '../src/llm.js';
import { Scheduler } from '../src/scheduler.js';
import { AttachmentRefused, ModelUnavailable, type Message } from '../src/types.js';
import { WhatsApp } from '../src/whatsapp.js';
import { setup, fixture, now, group, analysis, recognise } from './helpers.js';

const minute = 60000, hour = 60 * minute, day = 24 * hour;
const PHOTO = '[Фотография без текста]', SILENCE = '[Голосовое сообщение без слов]';
const words = 'Экскурсия в четверг';
const told = (caption: string) => [caption, `[Текст на картинке, даты еврейскими буквами могут быть прочитаны неточно]\n${words}`].filter(Boolean).join('\n');
const heard = `[Голосовое сообщение, расшифровка может быть неточной]\n${words}`;
const kinds = [
  { kind: 'image', unread: UNREAD_PICTURE, wordless: PHOTO, read: told('') },
  { kind: 'audio', unread: UNREAD_VOICE, wordless: SILENCE, read: heard },
] as const;
type Env = ReturnType<typeof setup>;

/** A message with an attachment to read; the source doubles as its name in the fake download. */
function post({ store }: Env, id: string, extra: Record<string, unknown> = {}, at = now) {
  store.insert(fixture(id, { kind: 'image', text: UNREAD_PICTURE, attachment: id, ...extra }), at);
  return String(row(store, id).id);
}
const voice = { kind: 'audio', text: UNREAD_VOICE };
const row = (store: Env['store'], externalId: string) => store.db.prepare('SELECT * FROM messages WHERE external_id=?').get(externalId)!;
const attachment = (store: Env['store'], externalId: string) =>
  store.db.prepare('SELECT a.* FROM attachments a JOIN messages m ON m.id=a.message_id WHERE m.external_id=?').get(externalId);

function png(width: number, height: number) {
  const b = Buffer.alloc(24);
  b.writeUInt32BE(0x89504e47, 0); b.writeUInt32BE(0x0d0a1a0a, 4); b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20);
  return b;
}
/** A 440 Hz tone of 0.3 seconds, OGG/Opus. */
const tone = Buffer.from('T2dnUwACAAAAAAAAAAAcku4EAAAAAODNtIkBE09wdXNIZWFkAQE4AYA+AAAAAABPZ2dTAAAAAAAAAAAAAByS7gQBAAAARJm+4QT///8aT3B1c1RhZ3MLAAAAbGlib3B1cyAxLjQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABPZ2dTAAR4OQAAAAAAAByS7gQCAAAAhfZZpBBmLDE4OTo2LjUzNjE0MjYlSIJbA2xHJOoD7ggpJGCQQf3qA5vDmzd3z+Gdzein+ju3rJM3rEd3EN8kijRfFs1HPcwRB9H5A2DiNPtyIoBTvh13OVuQt1A8Kt3TToPV2V0MYvMzoLziOd+41YLgWQ5kZmqxPRGYSKM/96yVAO+iF3ERA4ubrhAOIrF+XTIuJmCaZmVMQNfkXBqYO9F/G1QX4hJIm6Nfcy3SM1UcFdyLGs1YO26WJeSelV2XVOw5K/YWJ4VkkAK0qcut3xKYjD5jPT3gSJujX3Wc/ElKL5SZwajRAbI2EOXwUsQxKisGrTdywPUWTfuGQSDcB/X4crh+SwJSKImH8JKd6YBIm6Nfcy3SMTO/pqefySYJgN5WOp4DxUh8llmaR7HXAI1aLtqBJG/VKoVlld7ZMr7V6OLyGgT46gRIm35ysJO6i0eJSXUN1l4ewjI46X5uPGAYKRvDRbugJxgAi9yceX9s5GBWedPI6dTTCsWSy8lImCJBSJsrH3Mt0i3PZWQ+Hg4Bt/99DckVdq4mGfxIzhFP06GDcSsiXXHEjddjzE6oYuHjwXuS/VHASJsrH3Mt0jM5RdX7uUsZSCu/OsnYKMLejBXT3QFNbq1d/VCNGusds8sVOKQngkibKx9zLdIxSjewl/lFQAOPp1StgbxbQFnxhph3wpIyp8brcK8km12zamLtq20lsqFnjwrASJsrH3Mt0jEOxk/drKdDIwMBfxqewzvDG47OFzklbC3bSRh1H7gKQe/I74rJ21GHFmBrSJsrH3Wc/Etlc3QrsTFDZxHiVWx/g3OaXFqbJbYRsO5mq733T7t3RgIYvIzdnaHyG97d828gSJsrH3Mt0i3vTO3S3fNBOktJ4ReWCpD9huvseDn4zxF36eBfDX/9J7zLe5p1mHcSh0ibKx9zLdIzVGBxK/qnMqmsQr6/lHbk+EdiFE6D4DvNcqQpQJ7ZOEgSO/XcKTtIR0cpoGBImysfcy3SMUo3j4mbH3a8iJS551BcslW9JIlCwkBVVgLirhohncgH644yFAI9qELsa0ibKx9zLdIxM79Qwk0Nh2/j+05o5kgiX9F/du4sHQdTdqekN+tZ8BUKcH0jxvX9NaS3fcMsgECyv2qf0vKKkLsz/WWGFUilKNpH7Mn4sCTi68WGCl7s7SFAgkA=', 'base64');

test('what an attachment says joins what the sender wrote', () => {
  for (const [kind, caption, state, text, expected, analyzed, rewordings] of [
    ['image', 'На четверг', 'read', words, told('На четверг'), 0, 1],
    ['image', UNREAD_PICTURE, 'read', words, told(''), 0, 1],
    ['image', UNREAD_PICTURE, 'wordless', '', PHOTO, 1, 1],
    ['image', 'Наш сад', 'wordless', '', 'Наш сад', 0, 0],
    ['image', UNREAD_PICTURE, 'people', '', PEOPLE_PHOTO, 1, 1],
    ['image', 'Наш сад', 'people', '', 'Наш сад', 0, 0],
    ['image', UNREAD_PICTURE, 'failed', '', UNREAD_PICTURE, 0, 0],
    ['audio', UNREAD_VOICE, 'read', words, heard, 0, 1],
    ['audio', UNREAD_VOICE, 'wordless', '', SILENCE, 1, 1],
    ['audio', UNREAD_VOICE, 'failed', '', UNREAD_VOICE, 0, 0],
  ] as const) {
    const env = setup(), id = post(env, 'a', { kind, text: caption });
    assert.equal(env.store.finishAttachment(id, state, text, now + minute), true);
    const message = row(env.store, 'a'), name = `${kind} ${state} ${caption}`;
    assert.deepEqual([message.text, message.analyzed, message.revision, message.edited_at], [expected, analyzed, 1 + rewordings, null], name);
    assert.equal(attachment(env.store, 'a')!.source, null, name);
    assert.equal(env.store.finishAttachment(id, 'read', 'ещё раз'), false, 'finished once');
    env.store.close();
  }
});
test('a caption edited before or after the reading keeps the words of the picture', () => {
  for (const before of [true, false]) {
    const env = setup(), id = post(env, 'a', { text: 'Старая подпись' });
    const edit = () => env.store.edit(group, 'a', 'Новая подпись', now);
    if (before) edit();
    env.store.finishAttachment(id, 'read', words, now + minute);
    if (!before) edit();
    assert.equal(row(env.store, 'a').text, told('Новая подпись'), `${before}`);
    const { revision } = row(env.store, 'a');
    edit();
    assert.equal(row(env.store, 'a').revision, revision, 'the same edit delivered again');
    env.store.close();
  }
});
test('a deleted message loses its attachment, whether it was read or not', () => {
  for (const { kind, unread } of kinds) for (const before of [true, false]) {
    const env = setup(), id = post(env, 'a', { kind, text: unread });
    if (!before) env.store.finishAttachment(id, 'read', words, now);
    env.store.edit(group, 'a', DELETED, now + minute, true);
    assert.equal(attachment(env.store, 'a'), undefined);
    if (before) assert.equal(env.store.finishAttachment(id, 'read', words, now + 2 * minute), false);
    assert.equal(row(env.store, 'a').text, DELETED);
    env.store.close();
  }
});
test('history gets nothing to read', () => {
  for (const extra of [{}, voice]) {
    const env = setup();
    post(env, 'a', { ...extra, historical: true });
    assert.equal(attachment(env.store, 'a'), undefined); env.store.close();
  }
});
test('search finds the words of an attachment and no longer the placeholder', () => {
  for (const [extra, term] of [[{}, 'распознано'], [voice, 'расшифровано']] as const) {
    const env = setup(), id = post(env, 'a', extra);
    assert.equal(env.store.search(term, [group]).length, 1);
    env.store.finishAttachment(id, 'read', words, now);
    assert.equal(env.store.search('четверг', [group]).length, 1);
    assert.equal(env.store.search(term, [group]).length, 0);
    env.store.close();
  }
});

const other = 'club@g.us';
function watching(reads: string[] = ['image', 'audio']) {
  const read: string[] = [], calls: { text: string; earlier: string[]; later: string[] }[] = [];
  const env = setup({ analyze: async (messages, _context, earlier = [], later = []) => {
    read.push(...messages.map(m => m.text));
    calls.push({ text: messages[0]!.text, earlier: earlier.map(m => m.text), later: later.map(m => m.text) });
    return { overview: '', memories: [], findings: [] };
  } }, { groups: [{ id: group, name: 'Класс' }, { id: other, name: 'Кружок' }] });
  env.service.reads = new Set(reads);
  return { ...env, read, calls };
}
test('a chat waits five minutes for an attachment, the others do not', async () => {
  for (const { kind, unread, read } of kinds) {
    const env = watching(), id = post(env, 'a', { kind, text: unread });
    env.service.ingest([fixture('later', { timestamp: now - 30000, text: 'после вложения' }), fixture('club', { chatId: other, timestamp: now - 20000, text: 'другой чат' })]);
    await env.service.analyzePending(now);
    assert.deepEqual(env.read, ['другой чат']);
    await env.service.analyzePending(now + 5 * minute - 1);
    assert.deepEqual(env.read, ['другой чат']);
    await env.service.analyzePending(now + 5 * minute);
    assert.deepEqual(env.read, ['другой чат', unread, 'после вложения']);
    env.store.finishAttachment(id, 'read', words, now + 6 * minute);
    await env.service.analyzePending(now + 7 * minute);
    assert.deepEqual(env.read.slice(3), [read]);
    env.store.close();
  }
});
test('which kinds are waited for', async () => {
  for (const [name, reads, attempts, waits] of [
    ['nothing is read', [], 0, false],
    ['only the other kind is read', ['audio'], 0, false],
    ['tried already, and the time is not up', ['image'], 1, true],
  ] as const) {
    const env = watching([...reads]), id = post(env, 'a');
    for (let i = 0; i < attempts; i++) env.store.retryAttachment(id, i + 1, now);
    await env.service.analyzePending(now + minute);
    assert.equal(env.read.length, waits ? 0 : 1, name);
    env.store.close();
  }
});
test('the wait is five minutes even while other attachments are being read', async () => {
  const env = watching();
  post(env, 'a');
  const club = post(env, 'club', { chatId: other, ...voice });
  env.service.ingest([fixture('later', { timestamp: now - 30000, text: 'после картинки' })]);
  env.store.finishAttachment(club, 'read', words, now + 5 * minute - 30000);
  await env.service.analyzePending(now + 5 * minute - 1);
  assert.deepEqual(env.read, [heard]);
  await env.service.analyzePending(now + 5 * minute);
  assert.deepEqual(env.read, [heard, UNREAD_PICTURE, 'после картинки']);
  env.store.close();
});
test('a wordless attachment costs no model call', async () => {
  for (const extra of [{}, voice]) {
    const env = watching(), id = post(env, 'a', extra);
    env.store.finishAttachment(id, 'wordless', '', now);
    await env.service.analyzePending(now + minute);
    assert.deepEqual(env.read, []); env.store.close();
  }
});

test('nothing is asked about a photo of people without a caption, and its caption is read like any message', async () => {
  const env = watching(), at = (id: string) => row(env.store, id);
  env.service.ingest([fixture('trip', { timestamp: now - 3 * minute, text: 'Экскурсия' })]);
  for (let i = 0; i < 20; i++) env.store.finishAttachment(post(env, `album${i}`, { timestamp: now - 2 * minute + i }), 'people', '', now);
  env.store.finishAttachment(post(env, 'captioned', { timestamp: now - minute, text: 'Подпись' }), 'people', '', now);
  await env.service.analyzePending(now);
  // An album does not crowd out what was said before it either.
  assert.deepEqual(env.calls, [{ text: 'Экскурсия', earlier: [], later: [] }, { text: 'Подпись', earlier: ['Экскурсия'], later: [] }]);
  // A caption taken away leaves nothing to read, and one put there is.
  env.store.edit(group, 'captioned', UNREAD_PICTURE, now + 1000);
  assert.deepEqual([at('captioned').text, at('captioned').analyzed], [PEOPLE_PHOTO, 1]);
  env.store.edit(group, 'album0', 'Новая подпись', now + 1000);
  assert.deepEqual([at('album0').text, at('album0').analyzed], ['Новая подпись', 0]);
  await env.service.analyzePending(now + minute);
  assert.deepEqual(env.calls.slice(2).map(c => c.text), ['Новая подпись']); env.store.close();
});
test('a question does not find photos of people without a caption', async () => {
  let asked: string[] = [];
  const env = setup({ answer: async (_question, messages) => { asked = messages.map(m => m.external_id); return { answer: 'Да', sources: [] }; } });
  for (let i = 0; i < 20; i++) env.store.finishAttachment(post(env, `album${i}`), 'people', '', now);
  env.store.finishAttachment(post(env, 'captioned', { text: 'Не забудьте воду' }), 'people', '', now);
  await env.service.ask('Почему завтра не будет занятий?');
  assert.deepEqual(asked, ['captioned']); env.store.close();
});
test('a digest asks the text model nothing about photos of people, and tells of none a second time', async () => {
  const batches: string[][] = [];
  const env = setup({ analyze: async (messages: Message[]) => { batches.push(messages.map(m => m.external_id)); return analysis(messages); } });
  env.store.finishAttachment(post(env, 'a'), 'people', '', now);
  assert.equal((await env.service.summarize(now - hour, now)).messageCount, 1);
  assert.deepEqual(batches, []);
  env.store.finishAttachment(post(env, 'b', { text: 'Подпись' }), 'people', '', now);
  await env.service.summarize(now - hour, now);
  assert.deepEqual(batches, [['b']]);
  assert.deepEqual(env.store.messages(now, now + hour, [group], 100, undefined, now - 1), []);
  env.store.close();
});
test('an attachment read late is read with what was said since, and that is not read again', async () => {
  for (const { kind, unread, read } of kinds) {
    const env = watching(), id = post(env, 'a', { kind, text: unread, timestamp: now - 2 * minute });
    env.service.ingest([fixture('off', { timestamp: now - minute, text: 'Отменяется' })]);
    await env.service.analyzePending(now + 5 * minute);
    assert.deepEqual(env.calls, [{ text: unread, earlier: [], later: [] }, { text: 'Отменяется', earlier: [unread], later: [] }]);
    env.store.finishAttachment(id, 'read', words, now + 6 * minute);
    await env.service.analyzePending(now + 7 * minute);
    assert.deepEqual(env.calls.slice(2), [{ text: read, earlier: [], later: ['Отменяется'] }]);
    env.store.close();
  }
});
test('what stands behind an attachment still waited for is known to what stands before it', async () => {
  const env = watching();
  env.service.ingest([fixture('trip', { timestamp: now - 3 * minute, text: 'Экскурсия' })]);
  const id = post(env, 'a', { timestamp: now - 2 * minute });
  env.service.ingest([fixture('off', { timestamp: now - minute, text: 'Отменяется' })]);
  await env.service.analyzePending(now);
  assert.deepEqual(env.calls, [{ text: 'Экскурсия', earlier: [], later: [UNREAD_PICTURE, 'Отменяется'] }]);
  env.store.finishAttachment(id, 'wordless', '', now);
  await env.service.analyzePending(now);
  assert.deepEqual(env.calls.slice(1), [{ text: 'Отменяется', earlier: ['Экскурсия', PHOTO], later: [] }]);
  // With nothing to wait for, what is pending is read next, and nobody is told of it before.
  env.service.ingest([fixture('one', { timestamp: now - 2000, text: 'Раз' }), fixture('two', { timestamp: now - 1000, text: 'Два' })]);
  await env.service.analyzePending(now);
  assert.deepEqual(env.calls.slice(2).map(c => c.later), [[], []]);
  env.store.close();
});
test('what counts as said since', () => {
  const said = now - day;
  for (const [name, extra, after, expected, prepare] of [
    ['right after', {}, 1, true],
    ['the same second', {}, 0, true],
    ['the same second, but it came first', {}, 0, false, (env: Env) => env.store.db.prepare("UPDATE messages SET rowid=-1 WHERE external_id='x'").run()],
    ['hours later', {}, 20 * hour, true],
    ['before it', {}, -1, false],
    ['before it, and edited since', {}, -1, true, (env: Env) => { env.store.edit(group, 'x', 'Отменяется', now); env.store.markAnalyzed([String(row(env.store, 'x').id)]); }],
    ['another chat', { chatId: other }, 1000, false],
    ['history', { historical: true }, 1000, false],
    ['not read yet itself', {}, 1000, false, (env: Env) => env.store.db.prepare("UPDATE messages SET analyzed=0 WHERE external_id='x'").run()],
    ['deleted', {}, 1000, false, (env: Env) => env.store.edit(group, 'x', DELETED, now, true)],
    ['wordless photo', { kind: 'image', text: UNREAD_PICTURE, attachment: 'x' }, 1000, false, (env: Env) => env.store.finishAttachment(String(row(env.store, 'x').id), 'wordless', '', now)],
    ['wordless recording', { ...voice, attachment: 'x' }, 1000, false, (env: Env) => env.store.finishAttachment(String(row(env.store, 'x').id), 'wordless', '', now)],
  ] as const) {
    const env = setup();
    post(env, 'a', { timestamp: said });
    env.store.insert(fixture('x', { ...extra, timestamp: said + after }), now);
    env.store.db.prepare("UPDATE messages SET analyzed=1 WHERE external_id='x'").run();
    prepare?.(env);
    assert.deepEqual(env.store.saidAfter([row(env.store, 'a') as unknown as Message], 18000).map(m => m.external_id), expected ? ['x'] : [], name);
    env.store.close();
  }
});
test('of more said since than fits, what stands right under each attachment and the newest are kept', () => {
  const env = setup(), from = now - day;
  // Two attachments, 100 messages after each, and room for about 60.
  const late = [0, 1].map(i => { post(env, `late${i}`, { timestamp: from + i * hour }); return row(env.store, `late${i}`) as unknown as Message; });
  env.service.ingest([0, 1].flatMap(i => Array.from({ length: 100 }, (_, j) => fixture(`${i}-${j}`, { timestamp: from + i * hour + j + 1, text: 'я'.repeat(100) }))));
  env.store.db.prepare("UPDATE messages SET analyzed=1 WHERE external_id NOT LIKE 'late%'").run();
  const all = env.store.saidAfter(late, 1e6), size = JSON.stringify(all[0]).length;
  assert.equal(all.length, 200);
  const kept = env.store.saidAfter(late, size * 60);
  assert.ok(kept.length >= 58 && kept.length <= 61, `${kept.length}`);
  assert.deepEqual(kept.map(m => m.timestamp), kept.map(m => m.timestamp).sort((a, b) => a - b));
  const names = kept.map(m => m.external_id);
  for (const name of ['0-0', '0-15', '1-0', '1-15', '1-99', '1-85']) assert.ok(names.includes(name), name);
  for (const name of ['0-50', '0-99', '1-50']) assert.ok(!names.includes(name), name);
  // One far too long to fit takes nothing from the others.
  env.store.edit(group, '1-99', 'я'.repeat(5000), now); env.store.markAnalyzed([String(row(env.store, '1-99').id)]);
  assert.deepEqual(env.store.saidAfter([late[1]!], size * 4.5).map(m => m.external_id), ['1-0', '1-1', '1-2', '1-98']);
  env.store.close();
});
test('an edit of what was said since has the attachment read anew', async () => {
  const seen: string[][] = [];
  const env = setup({ analyze: async (messages, _context, _earlier, later = []) => {
    seen.push(later.map(m => m.text));
    if (seen.length === 1) { env.store.edit(group, 'x', 'Не отменяется', now); env.store.markAnalyzed([String(row(env.store, 'x').id)]); }
    return analysis(messages);
  } });
  env.service.ingest([fixture('x', { timestamp: now - minute, text: 'Отменяется' })]);
  env.store.markAnalyzed([String(row(env.store, 'x').id)]);
  env.store.finishAttachment(post(env, 'a', { timestamp: now - hour }), 'read', words, now);
  await env.service.analyzePending(now);
  assert.deepEqual(seen, [['Отменяется'], ['Не отменяется']]);
  assert.equal(env.store.db.prepare('SELECT 1 FROM outbox').all().length, 2);
  env.store.close();
});
test('the model is told what was said since only when there is something, and nothing about how attachments are read', async () => {
  const env = setup(), bodies: { messages: { content: string }[] }[] = [];
  const model = new JsonModel({ llmBaseUrl: 'http://mock/v1', llmApiKey: '', llmModel: 'mock', llmJsonMode: true }, (async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(init.body as string));
    return Response.json({ choices: [{ message: { content: '{"overview":"","findings":[],"memories":[]}' }, finish_reason: 'stop' }] });
  }) as typeof fetch);
  post(env, 'a');
  const [message] = env.store.pending([group]);
  assert.equal(message!.attachment, 'waiting');
  await model.analyze([message!], {});
  await model.analyze([message!], {}, [], [{ ...message!, text: 'Отменяется' }]);
  const [without, with_] = bodies.map(b => ({ told: b.messages[0]!.content, data: JSON.parse(b.messages[1]!.content) }));
  assert.ok(!without!.told.includes('later is what else was said') && !('later' in without!.data));
  assert.ok(with_!.told.includes('later is what else was said'));
  assert.equal(with_!.data.later[0].text, 'Отменяется');
  assert.ok(bodies.every(b => !b.messages[1]!.content.includes('attachment')));
  env.store.close();
});
test('a long picture or document is cut to stay in the context, a long text is not kept', async () => {
  const env = watching();
  for (const [name, kind, at] of [['picture', 'image', 4], ['theirpdf', 'document', 3], ['text', 'text', 2]] as const) env.store.insert(fixture(name, { kind, text: name + 'я'.repeat(3000), timestamp: now - at * minute }), now);
  env.service.ingest([fixture('reply', { timestamp: now - minute, text: 'Отменяется' })]);
  await env.service.analyzePending(now);
  assert.deepEqual(env.calls.at(-1)!.earlier.map(t => [t.slice(0, 7), t.length]), [['picture', 1999], ['theirpd', 1999]]);
  env.store.close();
});

test('an attachment read after a digest is in the next one, once', async () => {
  for (const { kind, unread } of kinds) {
    const batches: string[][] = [];
    const env = setup({ analyze: async (messages: Message[]) => { batches.push(messages.map(m => m.external_id)); return analysis(messages); } });
    const scheduler = new Scheduler(env.service), due = Date.parse('2026-09-07T17:00:00Z');
    await scheduler.tick(due - minute);
    const early = post(env, 'early', { kind, text: unread, timestamp: due - 2 * hour }, due - 2 * hour);
    const late = post(env, 'late', { kind, text: unread, timestamp: due - hour }, due - hour);
    env.store.finishAttachment(early, 'read', words, due - 30 * minute);
    await scheduler.tick(due);
    env.store.finishAttachment(late, 'read', words, due + hour);
    await scheduler.tick(due + day);
    env.service.ingest([fixture('next', { timestamp: due + day + hour })]);
    await scheduler.tick(due + 2 * day);
    assert.deepEqual(batches, [['early', 'late'], ['late'], ['next']]);
    env.store.close();
  }
});
test('a digest reads a late attachment with what was said since, and tells none of that again', async () => {
  const calls: { read: string[]; later: string[]; known: boolean }[] = [];
  const env = setup({ analyze: async (messages, context, _earlier, later = []) => {
    calls.push({ read: messages.map(m => m.external_id), later: later.map(m => m.external_id), known: 'knownEvents' in (context as object) });
    const old = later.map(m => ({ ...analysis([m]).findings[0]!, title: `повтор ${m.external_id}` }));
    return { ...analysis(messages), findings: [...analysis(messages).findings, ...old] };
  } });
  const scheduler = new Scheduler(env.service), due = Date.parse('2026-09-07T17:00:00Z');
  await scheduler.tick(due - 3 * day);
  const late = post(env, 'late', { timestamp: due - 2 * day - hour }, due - 2 * day), again = post(env, 'again', { timestamp: due - day - minute }, due - day);
  const say = (id: string, at: number) => { env.service.ingest([fixture(id, { timestamp: at })]); env.store.markAnalyzed([String(row(env.store, id).id)]); };
  say('before', due - 2 * day - 2 * hour); say('cancelled', due - day - hour);
  await scheduler.tick(due - 2 * day); await scheduler.tick(due - day);
  calls.length = 0;
  for (const id of [late, again]) env.store.finishAttachment(id, 'read', words, due - hour);
  env.service.ingest([fixture('today', { timestamp: due - minute })]);
  await scheduler.tick(due);
  assert.deepEqual(calls, [{ read: ['late'], later: ['cancelled', 'again', 'today'], known: true }, { read: ['again'], later: ['today'], known: true }, { read: ['today'], later: [], known: false }]);
  const text = String(env.store.db.prepare('SELECT text FROM outbox ORDER BY rowid DESC LIMIT 1').get()!.text);
  assert.match(text, /экскурсии/); assert.doesNotMatch(text, /повтор/);
  await scheduler.tick(due + day);
  assert.equal(calls.length, 3); env.store.close();
});
test('an attachment read while one digest is written is in the other, and in the next of the first', async () => {
  const batches: string[] = [];
  let late = '';
  const env = setup({ analyze: async (messages: Message[]) => {
    batches.push(messages.map(m => `${m.external_id}:${m.attachment}`).join());
    if (batches.length === 1) env.store.finishAttachment(late, 'read', words, due);
    return analysis(messages);
  } }, { digests: [{ name: 'first', cron: '0 20 * * *' }, { name: 'second', cron: '0 20 * * *' }] });
  const scheduler = new Scheduler(env.service), due = Date.parse('2026-09-07T17:00:00Z');
  await scheduler.tick(due - minute);
  late = post(env, 'late', { timestamp: due - hour }, due - hour);
  await scheduler.tick(due);
  assert.deepEqual(batches, ['late:waiting', 'late:read']);
  await scheduler.tick(due + day);
  assert.deepEqual(batches.slice(2), ['late:read']);
  await scheduler.tick(due + 2 * day);
  assert.equal(batches.length, 3);
  env.store.close();
});
test('each reading is later than the one before, whatever the clock does', () => {
  const env = setup(), seen: number[] = [];
  for (const [name, at] of [['a', now], ['b', now], ['c', now - hour]] as const) {
    env.store.finishAttachment(post(env, name), 'read', words, at);
    seen.push(env.store.lastRead());
  }
  assert.ok(seen[0]! < seen[1]! && seen[1]! < seen[2]!, seen.join());
  env.store.close();
});
test('a digest counts only the attachments that stayed unread', async () => {
  const env = setup();
  for (const { kind, unread } of kinds) for (const state of ['read', 'wordless', 'failed', null] as const) {
    const id = post(env, `${kind} ${state}`, { kind, text: unread });
    if (state) env.store.finishAttachment(id, state, state === 'read' ? words : '', now);
  }
  env.service.ingest([fixture('video', { kind: 'video', text: 'ролик' })]);
  assert.match((await env.service.summarize(now - day, now)).text, /📎 Ребёнок · Класс — 1 видео; не прочитано: 2 картинки, 2 голосовых$/);
  env.store.close();
});
test('an emergency heard late is not news once staff has answered it, and one said after the answer is', async () => {
  for (const [name, minutes, expected] of [['said before the answer', 10, 0], ['before it, and new', 10, 1], ['said after it', 1, 1]] as const) {
    const env = setup({ analyze: async (messages, context) => {
      const result = analysis(messages), staff = messages[0]!.external_id === 'answer';
      Object.assign(result.findings[0]!, { title: 'Дети заперты во дворе', priority: 'urgent', basis: staff ? 'announcement' : 'report' });
      const known = (context as { knownEvents?: { id: string }[] }).knownEvents ?? [];
      result.findings[0]!.event = known[0]?.id ?? null;
      if (name === 'before it, and new' && messages[0]!.kind === 'audio') result.findings[0]!.change = 'Забрать сейчас.';
      return result;
    } });
    env.service.ingest([fixture('report', { timestamp: now - 20 * minute }), fixture('answer', { timestamp: now - 5 * minute })]);
    await env.service.analyzePending(now);
    env.store.db.prepare('UPDATE outbox SET sent_at=1').run();
    env.store.finishAttachment(post(env, 'voice', { ...voice, timestamp: now - minutes * minute }), 'read', words, now);
    await env.service.analyzePending(now);
    assert.equal(env.store.db.prepare("SELECT count(*) n FROM outbox WHERE sent_at IS NULL AND chat_id='111'").get()!.n, expected, name);
    env.store.close();
  }
});
test('only an alert from a voice message says that it may be misheard', async () => {
  const line = 'Из голосового сообщения: время и имена могли расслышаться неверно.';
  for (const [kind, expected] of [['audio', true], ['image', false], ['text', false]] as const) {
    const env = setup();
    if (kind === 'text') env.service.ingest([fixture('a')]);
    else env.store.finishAttachment(post(env, 'a', { kind, text: kind === 'audio' ? UNREAD_VOICE : UNREAD_PICTURE }), 'read', words, now);
    await env.service.analyzePending(now);
    const sent = env.store.db.prepare('SELECT text FROM outbox').all().map(r => String(r.text));
    assert.equal(sent.length, 2, kind);
    assert.ok(sent.every(text => text.includes(line) === expected), kind);
    env.store.close();
  }
});

test('a voice notice replaced by a text before it was sent keeps its warning with its words', async () => {
  const line = 'Из голосового сообщения: время и имена могли расслышаться неверно.';
  const env = setup({ analyze: async (messages, context) => {
    const result = recognise(analysis(messages), context), change = 'Сбор у других ворот.';
    if (messages[0]!.kind === 'text') Object.assign(result.findings[0]!, { changed: ['place'], change });
    return result;
  } });
  env.store.finishAttachment(post(env, 'a', { kind: 'audio', text: UNREAD_VOICE }), 'read', words, now);
  env.service.ingest([fixture('b', { timestamp: now - 1000, text: 'ворота другие' })]);
  await env.service.analyzePending(now);
  const sent = env.store.db.prepare('SELECT text FROM outbox').all().map(r => String(r.text));
  assert.equal(sent.length, 2);
  for (const text of sent) assert.match(text, new RegExp(`Сбор у других ворот\\.\nРаньше: .*Взять воду.*\n${line}$`));
  env.store.close();
});

/** A reader whose clock, downloads and answers the test sets. */
function reading(env = setup(), answer: (source: string) => string | undefined | Promise<string> = () => words,
  fetched: (source: string) => Buffer | Promise<Buffer> = () => Buffer.from('file'), kind: 'image' | 'audio' = 'image') {
  const clock = { at: now }, asked: string[] = [], downloads: string[] = [], warnings: string[] = [];
  env.store.set('wa:status', 'connected');
  let current = '';
  const reader = new AttachmentReader(env.service, kind, { read: async () => { asked.push(current); return answer(current); } },
    { warn: (_details: object, text: string) => { warnings.push(text); } } as never,
    async source => { current = source; downloads.push(source); return fetched(source); });
  const tick = (at = clock.at) => { clock.at = at; return reader.tick(() => clock.at); };
  return { ...env, reader, tick, clock, asked, downloads, warnings };
}
const state = (env: Env, id: string) => attachment(env.store, id)!.state;
const fail = (error: unknown) => () => { throw error; };

test('attachments are read oldest first and their words stored', async () => {
  for (const { kind, unread, read } of kinds) {
    const env = reading(setup(), undefined, undefined, kind), extra = { kind, text: unread };
    post(env, 'second', extra, now - minute); post(env, 'first', extra, now - 2 * minute); post(env, 'third', extra);
    await env.tick();
    assert.deepEqual(env.asked, ['first', 'second', 'third']);
    assert.equal(row(env.store, 'first').text, read); env.store.close();
  }
});
test('a reader takes only its own kind', async () => {
  for (const [kind, expected] of [['image', 'picture'], ['audio', 'recording']] as const) {
    const env = reading(setup(), undefined, undefined, kind);
    post(env, 'picture'); post(env, 'recording', voice);
    await env.tick();
    assert.deepEqual(env.downloads, [expected]);
    env.store.close();
  }
});
test('each answer ends the reading', async () => {
  for (const { kind, unread, wordless, read } of kinds) {
    for (const [name, answer, expected, text] of [
      ['words', () => words, 'read', read],
      ['no words', () => '', 'wordless', wordless],
      ['cannot be read', fail(new AttachmentRefused('damaged')), 'failed', unread],
      ['cannot be made out', () => undefined, 'failed', unread],
    ] as const) {
      const env = reading(setup(), answer, undefined, kind);
      post(env, 'a', { kind, text: unread }); await env.tick();
      assert.deepEqual([state(env, 'a'), row(env.store, 'a').text], [expected, text], `${kind} ${name}`);
      env.store.close();
    }
  }
});
test('a model that is away pauses all reading, ever longer up to five minutes, and is asked about each in turn', async () => {
  const env = reading(setup(), fail(new ModelUnavailable('down')));
  post(env, 'a'); post(env, 'b');
  await env.tick();
  for (const [i, pause] of [1, 2, 4, 5, 5].entries()) {
    const { at } = env.clock;
    await env.tick(at + pause * minute - 1);
    assert.equal(env.asked.length, i + 1, `not before ${pause} minutes`);
    await env.tick(at + pause * minute);
    assert.equal(env.asked.length, i + 2, `after ${pause} minutes`);
  }
  assert.deepEqual(env.asked, ['a', 'b', 'a', 'b', 'a', 'b']);
  assert.deepEqual([state(env, 'a'), state(env, 'b')], ['waiting', 'waiting']); env.store.close();
});
test('a model that is back after a long outage is asked again within a quarter of an hour', async () => {
  let away = true;
  const env = reading(setup(), () => { if (away) throw new ModelUnavailable('down'); return words; });
  post(env, 'a');
  for (let i = 0; i < 300; i++) await env.tick(now + i * minute);
  away = false;
  for (let i = 0; i < 15; i++) await env.tick(env.clock.at + minute);
  assert.equal(state(env, 'a'), 'read'); env.store.close();
});
test('an attachment that always brings the model down does not hold the others back', async () => {
  const env = reading(setup(), source => { if (source === 'a') throw new ModelUnavailable('down'); return words; });
  post(env, 'a', {}, now - 2 * minute); post(env, 'b', {}, now - minute); post(env, 'c');
  for (let i = 0; i <= 3; i++) await env.tick(now + i * minute);
  assert.deepEqual(['a', 'b', 'c'].map(id => state(env, id)), ['waiting', 'read', 'read']);
  env.store.close();
});
test('a request refused for its settings costs no attachment, one refused for its file does', async () => {
  for (const status of [400, 413, 422]) {
    let wrong = true, asked = 0;
    const model = new PictureModel({ visionBaseUrl: 'http://mock/v1', visionModel: 'sees', visionApiKey: '' }, (async (_url: unknown, init: RequestInit) => {
      asked++;
      const [{ content }, { content: [{ image_url: { url } }] }] = JSON.parse(init.body as string).messages, bad = url.endsWith(png(9, 9).toString('base64'));
      return wrong || bad ? new Response('', { status }) : Response.json({ choices: [{ message: { content: content.includes('{"people":') ? '{"people":"no"}' : '{"kind":"text","text":"слова"}' }, finish_reason: 'stop' }] });
    }) as typeof fetch);
    const env = setup(), clock = { at: now }, error = () => env.store.get('attachments:image:error', null);
    env.store.set('wa:status', 'connected');
    const reader = new AttachmentReader(env.service, 'image', model, undefined, async source => source === 'bad' ? png(9, 9) : png(5, 5));
    const run = async (minutes: number) => { for (let i = 0; i < minutes; i++) { clock.at += minute; await reader.tick(() => clock.at); } };
    const album = Array.from({ length: 12 }, (_, i) => `good${i}`);
    for (const name of album) post(env, name);
    post(env, 'bad');
    await run(24 * 60);
    assert.ok([...album, 'bad'].every(name => state(env, name) === 'waiting'));
    assert.equal(error(), `Attachment model returned HTTP ${status}`);
    assert.ok(asked < 300, `${asked} requests in a day`);
    // One answer between two outages says nothing against the rest.
    wrong = false; while (!album.some(name => state(env, name) === 'read')) { clock.at += minute; const before = asked; await reader.tick(() => { if (asked > before + 1) wrong = true; return clock.at; }); }
    await run(24 * 60);
    assert.equal(album.filter(name => state(env, name) === 'waiting').length, 11);
    wrong = false;
    await run(60);
    assert.ok(album.every(name => state(env, name) === 'read'));
    for (let i = 0; i < 4; i++) { post(env, `more${i}`, {}, clock.at); await run(60); }
    assert.deepEqual([state(env, 'bad'), error()], ['failed', null]);
    env.store.close();
  }
});
test('trouble is told once, without a word of what an attachment says', async () => {
  let error: Error | undefined = new ModelUnavailable('Attachment model returned HTTP 401');
  const env = reading(setup(), () => { if (error) throw error; return words; });
  const status = () => env.store.get('attachments:image:error', null);
  post(env, 'a');
  await env.tick(); await env.tick(now + minute);
  assert.deepEqual([env.warnings.length, status()], [1, 'Attachment model returned HTTP 401']);
  error = undefined;
  await env.tick(now + hour);
  assert.deepEqual([env.warnings.length, status()], [1, null]);
  error = new AttachmentRefused('The picture cannot be made out'); post(env, 'b', {}, now + hour);
  await env.tick();
  assert.equal(env.warnings.length, 2); env.store.close();
});
test('an attachment is put off before it is touched, in case it brings the service down', async () => {
  let during: unknown[] = [];
  const env = reading(setup(), undefined, () => { const { attempts, next_at } = attachment(env.store, 'a')!; during = [attempts, next_at]; return Buffer.from('file'); });
  post(env, 'a'); await env.tick();
  assert.deepEqual(during, [1, now + minute]); env.store.close();
});
const late = Object.assign(new Error('late'), { name: 'TimeoutError' });
test('a failure speaks against an attachment only when the model has answered since the last one', async () => {
  for (const [error, status, givenUp] of [
    [new Error('quotes what the picture says'), 'Attachment model gives answers that cannot be used', true],
    [late, 'Attachment model does not answer in time', true],
    [new ModelUnavailable('Attachment model is unreachable'), 'Attachment model is unreachable', false],
  ] as const) {
    let broken = true;
    const env = reading(setup(), source => { if (broken || source === 'a') throw error; return words; });
    const error_ = () => env.store.get('attachments:image:error', null);
    // One attachment at a time, whenever the reader itself would have come to it.
    const turn = async (name: string) => {
      env.store.db.prepare("UPDATE attachments SET next_at=CASE WHEN message_id=? THEN 0 ELSE 9e15 END").run(String(row(env.store, name).id));
      await env.tick(env.clock.at + 10 * minute);
    };
    post(env, 'a'); post(env, 'b');
    for (const name of ['a', 'b', 'a', 'b', 'a', 'b']) await turn(name);
    assert.deepEqual([state(env, 'a'), state(env, 'b'), error_()], ['waiting', 'waiting', status]);
    broken = false;
    for (const [i, name] of ['b', 'more0', 'more1'].entries()) {
      if (i) post(env, name, {}, env.clock.at);
      await turn(name);
      assert.equal(state(env, name), 'read');
      // The first failure after each success counts, the second does not.
      await turn('a'); if (i < 2 || !givenUp) await turn('a');
      assert.equal(state(env, 'a'), givenUp && i === 2 ? 'failed' : 'waiting', `${error.message} ${i}`);
    }
    assert.ok(!env.warnings.some(w => w.includes('quotes')));
    env.store.close();
  }
});
test('an answer from before an outage says nothing about what fails after it', async () => {
  let error: Error = late;
  const env = reading(setup(), source => { if (source === 'a') throw error; return words; });
  const next = async (name?: string) => { if (name) post(env, name, {}, env.clock.at); await env.tick(env.clock.at + 2 * hour); await env.tick(env.clock.at + 2 * hour); };
  post(env, 'a'); await env.tick();
  // Each success is followed by one failure that counts, and by one that does not.
  await next('b'); await next('c');
  error = new ModelUnavailable('Attachment model returned HTTP 503'); await next('d');
  error = new Error('bad'); await next();
  assert.equal(state(env, 'a'), 'waiting');
  await next('e');
  assert.equal(state(env, 'a'), 'failed'); env.store.close();
});
test('a connection lost halfway through an answer is not the fault of the attachment', async () => {
  const server = createServer((_request, response) => { response.writeHead(200, { 'content-type': 'application/json' }); response.write('{"choices":', () => response.destroy()); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const model = new PictureModel({ visionBaseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, visionModel: 'sees', visionApiKey: '' });
  try { await assert.rejects(model.read(png(10, 10)), (e: Error) => e.constructor === ModelUnavailable); }
  finally { server.close(); }
});
test('a file is not sent on to where a model redirects', async () => {
  const asked: string[] = [];
  const server = createServer((request, response) => { asked.push(request.url!); request.resume(); response.writeHead(307, { location: '/elsewhere' }).end(); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const model = new PictureModel({ visionBaseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, visionModel: 'sees', visionApiKey: '' });
  try { await assert.rejects(model.read(png(10, 10)), ModelUnavailable); assert.deepEqual(asked, ['/v1/chat/completions']); }
  finally { server.closeAllConnections(); server.close(); }
});
test('a download that fails on the network is retried without limit and holds nothing back', async () => {
  const env = reading(setup(), undefined, source => { if (source === 'a') throw new TypeError('fetch failed'); return Buffer.from('file'); });
  post(env, 'a', {}, now - minute); post(env, 'b');
  await env.tick();
  assert.equal(state(env, 'b'), 'read');
  for (let i = 1; i <= 20; i++) await env.tick(now + i * 2 * hour);
  assert.equal(attachment(env.store, 'a')!.attempts, 21);
  assert.equal(state(env, 'a'), 'waiting'); env.store.close();
});
test('an attachment that can never be had fails at once', async () => {
  for (const [name, fetched] of [
    ...[400, 403, 404, 410].map(statusCode => [`HTTP ${statusCode}`, fail({ output: { statusCode } })] as const),
    ['refused', fail(new AttachmentRefused('too large'))] as const,
  ]) {
    const env = reading(setup(), undefined, fetched);
    post(env, 'a'); await env.tick();
    assert.equal(state(env, 'a'), 'failed', name);
    assert.deepEqual(env.asked, [], name);
    env.store.close();
  }
});
test('a message deleted, or its group turned off, during the download is never shown to the model', async () => {
  for (const [name, change] of [
    ['deleted', (env: Env) => env.store.edit(group, 'a', DELETED, now, true)],
    ['turned off', (env: Env) => env.service.setGroups([])],
  ] as const) {
    for (const { kind, unread } of kinds) {
      const base = setup();
      const env = reading(base, undefined, () => { change(base); return Buffer.from('file'); }, kind);
      post(env, 'a', { kind, text: unread }); await env.tick();
      assert.deepEqual(env.downloads, ['a'], name);
      assert.deepEqual(env.asked, [], name);
      env.store.close();
    }
  }
});
test('nothing is fetched or sent unless WhatsApp is connected, and what waits goes on after', async () => {
  // A link that was taken back is "connecting" again after a restart, until WhatsApp refuses it.
  for (const status of ['disabled', 'connecting', 'scan_qr', 'reconnecting', 'needs_attention:401', 'needs_attention:440']) {
    let during = () => {};
    const env = reading(setup(), undefined, () => { during(); return Buffer.from('file'); });
    const be = (status: string) => env.store.set('wa:status', status);
    post(env, 'a');
    be(status); await env.tick();
    assert.deepEqual([env.downloads, env.asked], [[], []], status);
    be('connected'); during = () => be(status); await env.tick();
    assert.deepEqual([env.downloads, env.asked], [['a'], []], status);
    be('connected'); during = () => {}; await env.tick(now + hour);
    assert.equal(state(env, 'a'), 'read', status); env.store.close();
  }
});
test('a recording that is no longer wanted once it is unpacked is not sent', async () => {
  const { model, sent } = hearing(() => Response.json({ text: 'слова' })), asked: number[] = [];
  assert.equal(await model.read(tone, () => { asked.push(sent.length); return false; }), undefined);
  assert.deepEqual([asked, sent.length], [[0], 0]);
  assert.equal(await model.read(tone, () => true), 'слова');
});
test('answers that cannot be used are asked for twelve times in most of a day, whatever else goes wrong', async () => {
  // Before the first of them the model is away, or the file cannot be fetched, for long.
  for (const trouble of [undefined, 'model', 'download']) {
    let clear = !trouble, useless = 0;
    const env = reading(setup(), () => { if (!clear) throw new ModelUnavailable('Attachment model returned HTTP 503'); useless++; throw new Error('truncated'); },
      () => { if (!clear && trouble === 'download') throw new TypeError('fetch failed'); return Buffer.from('file'); });
    const run = async (hours: number) => { for (let i = 0; i < hours * 12; i++) await env.tick(env.clock.at + 5 * minute); };
    post(env, 'a');
    if (trouble) { await run(24); clear = true; }
    await run(18);
    assert.deepEqual([state(env, 'a'), useless > 2 && useless < 12], ['waiting', true], `${trouble} ${useless}`);
    await run(14 * 24);
    assert.deepEqual([state(env, 'a'), useless], ['failed', 12], `${trouble}`); env.store.close();
  }
});
test('turning a group off drops what waits there for good, the one being read included', async () => {
  const base = setup({}, { groups: [{ id: group, name: 'Класс' }, { id: 'other@g.us', name: 'Сад' }] }), both = base.service.groups;
  const env = reading(base, () => { base.service.setGroups(both.slice(1)); return words; });
  post(env, 'a'); post(env, 'b'); post(env, 'elsewhere', { chatId: 'other@g.us' }, now + hour);
  await env.tick();
  for (const name of ['a', 'b']) assert.deepEqual([state(env, name), attachment(env.store, name)!.source, row(env.store, name).text], ['failed', null, UNREAD_PICTURE]);
  base.service.setGroups(both); await env.tick(now + 2 * hour);
  assert.deepEqual([env.asked, state(env, 'a')], [['a', 'elsewhere'], 'failed']); env.store.close();
});
test('two ticks at once do not read twice, and a stopped reader reads no further', async () => {
  let release!: (text: string) => void;
  const env = reading(setup(), () => new Promise<string>(resolve => { release = resolve; }));
  post(env, 'a', {}, now - minute); post(env, 'b');
  const first = env.tick();
  await env.tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(env.downloads, ['a']);
  env.reader.stop();
  release('');
  await first;
  assert.deepEqual(env.asked, ['a']);
  assert.equal(state(env, 'b'), 'waiting'); env.store.close();
});
test('an attachment waiting too long is given up and its source forgotten', () => {
  const env = setup();
  post(env, 'a'); post(env, 'b', voice);
  env.store.expireAttachments(now);
  assert.equal(state(env, 'a'), 'waiting');
  env.store.expireAttachments(now + 1);
  for (const id of ['a', 'b']) assert.deepEqual([state(env, id), attachment(env.store, id)!.source], ['failed', null]);
  env.store.close();
});
test('the stats count the attachments still waiting', () => {
  const env = setup(), id = post(env, 'a');
  post(env, 'b', voice);
  assert.equal(env.store.stats().pendingAttachments, 2);
  env.store.finishAttachment(id, 'failed');
  assert.equal(env.store.stats().pendingAttachments, 1);
  env.store.close();
});

/** Segments of a JPEG: a marker, then its length and body. */
const segment = (marker: number, body: number[]) => [0xff, marker, 0, body.length + 2, ...body];
const frame = (marker: number, width: number, height: number) => segment(marker, [8, height >> 8, height & 255, width >> 8, width & 255, 1, 1, 0x11, 0]);
const jpeg = (...parts: number[][]) => Buffer.from([0xff, 0xd8, ...parts.flat()]);

test('a picture is judged by its bytes and its size', () => {
  for (const [name, bytes, expected] of [
    ['PNG', png(640, 480), 'image/png'],
    ['baseline JPEG', jpeg(segment(0xe0, [1, 2]), frame(0xc0, 640, 480)), 'image/jpeg'],
    ['progressive JPEG', jpeg(frame(0xc2, 640, 480)), 'image/jpeg'],
    // Read as a frame header, the table would claim a picture far too large.
    ['table before the frame', jpeg(segment(0xc4, [255, 255, 255, 255, 255, 255, 255, 255, 255]), frame(0xc0, 640, 480)), 'image/jpeg'],
    ['fill bytes', jpeg([0xff, 0xff], frame(0xc0, 640, 480)), 'image/jpeg'],
    ['PNG at the limit', png(10000, 5000), 'image/png'],
    ['PNG over it', png(10000, 5001), undefined],
    ['JPEG at the limit', jpeg(frame(0xc0, 10000, 5000)), 'image/jpeg'],
    ['JPEG over it', jpeg(frame(0xc0, 10000, 5001)), undefined],
    ['no width', png(0, 10), undefined],
    ['cut PNG', png(10, 10).subarray(0, 20), undefined],
    ['cut JPEG', jpeg(frame(0xc0, 10, 10)).subarray(0, 8), undefined],
    ['segment longer than the file', jpeg([0xff, 0xe0, 0xff, 0xff, 0, 0, 0, 0, 0, 0, 0, 0]), undefined],
    ['segments of no length', jpeg(Array.from({ length: 40 }, (_, i) => i % 4 === 0 ? 0xff : i % 4 === 1 ? 0xe0 : 0)), undefined],
    ['nothing', Buffer.alloc(0), undefined],
  ] as const) assert.equal(pictureType(bytes), expected, name);
  for (let i = 0; i < 500; i++) {
    const noise = randomBytes(i % 64);
    assert.equal(pictureType(noise), undefined);
    assert.doesNotThrow(() => pictureType(Buffer.concat([Buffer.from([0xff, 0xd8]), noise])));
  }
});

/** Checks the header against the data, and returns the samples. */
function samplesOf(wav: Uint8Array) {
  const b = Buffer.from(wav);
  assert.deepEqual([b.toString('latin1', 0, 4), b.toString('latin1', 8, 16), b.toString('latin1', 36, 40)], ['RIFF', 'WAVEfmt ', 'data']);
  assert.deepEqual([b.readUInt32LE(16), b.readUInt16LE(20), b.readUInt16LE(22), b.readUInt32LE(24), b.readUInt32LE(28), b.readUInt16LE(32), b.readUInt16LE(34)],
    [16, 1, 1, 16000, 32000, 2, 16]);
  assert.deepEqual([b.readUInt32LE(4), b.readUInt32LE(40)], [b.length - 8, b.length - 44]);
  return Array.from({ length: (b.length - 44) / 2 }, (_, i) => b.readInt16LE(44 + i * 2));
}
test('a voice message is unpacked into a sound file', async () => {
  const samples = samplesOf(await unpackVoice(tone));
  assert.ok(Math.abs(samples.length / 16000 - 0.3) < 0.05, `${samples.length} samples`);
  assert.ok(samples.some(s => Math.abs(s) > 1000), 'not silent');
  await assert.rejects(unpackVoice(tone, 0.1), AttachmentRefused);
});
/** An OGG page of so many equal packets, and the head of a stream. */
function page(sequence: number, packets: Buffer[]) {
  const header = Buffer.alloc(27); header.write('OggS', 0, 'latin1'); header.writeUInt32LE(7, 14); header.writeUInt32LE(sequence, 18); header[26] = packets.length;
  return Buffer.concat([header, Buffer.from(packets.map(p => p.length)), ...packets]);
}
function opus(channels: number, family = 0, pages = 1, packet = [0x1f, 2]) {
  const head = Buffer.alloc(19); head.write('OpusHead', 0, 'latin1'); head[8] = 1; head[9] = channels; head.writeUInt32LE(48000, 12); head[18] = family;
  // Two bytes that stand for 120 milliseconds.
  const packets = Array.from({ length: 255 }, () => Buffer.from(packet));
  return Buffer.concat([page(0, [head]), page(1, [Buffer.concat([Buffer.from('OpusTags'), Buffer.alloc(8)])]), ...Array.from({ length: pages }, (_, i) => page(i + 2, packets))]);
}
test('a small file that would unpack into gigabytes is refused', { timeout: 60000 }, async () => {
  for (const [name, file, reason] of [
    ['more than two channels', opus(3), /channels/],
    ['255 of them', opus(255, 255), /channels/],
    ['two in a layout of its own', opus(2, 1), /channels/],
    ['many channels in a second stream', Buffer.concat([tone, opus(255, 255)]), /channels/],
    ['twenty minutes in thirty kilobytes', opus(2, 0, 40), /long/],
  ] as const) await assert.rejects(unpackVoice(file), (e: Error) => e instanceof AttachmentRefused && reason.test(e.message), name);
});
test('a voice message of nothing but damage is given up early, and one with a little is not', async () => {
  const original = console.error, logged: unknown[] = [];
  console.error = (...line: unknown[]) => { logged.push(line); };
  try {
    // A packet that says it holds no frame, which is not allowed.
    await assert.rejects(unpackVoice(opus(1, 0, 400, [0x1f, 0])), /damaged/i);
    assert.ok(logged.length > 100 && logged.length < 1000, `${logged.length} lines`);
    assert.ok(samplesOf(await unpackVoice(Buffer.concat([opus(1), page(3, Array.from({ length: 20 }, () => Buffer.from([0x1f, 0])))]))).length > 0);
  } finally { console.error = original; }
});
test('a damaged voice message is refused or gives a sound file, and never hangs', { timeout: 30000 }, async () => {
  for (const [name, bytes] of [
    ['empty', Buffer.alloc(0)],
    ['not OGG', Buffer.from('ID3, which is not sent by WhatsApp')],
    ['header alone', Buffer.from('OggS')],
    ...[1, 100, 70000].map(size => [`noise of ${size}`, Buffer.concat([Buffer.from('OggS'), randomBytes(size)])] as const),
    ...[30, 100, Math.floor(tone.length / 2), tone.length - 1].map(size => [`cut at ${size}`, tone.subarray(0, size)] as const),
  ] as const) {
    try { samplesOf(await unpackVoice(bytes)); }
    catch (e) { assert.ok(e instanceof AttachmentRefused, `${name}: ${e}`); }
  }
  for (const bytes of [Buffer.alloc(0), Buffer.from('not OGG')]) await assert.rejects(unpackVoice(bytes), AttachmentRefused);
});

const mediaKey = Buffer.alloc(32, 7);
test('only a path and a key are kept of an attachment', () => {
  const media = { directPath: '/v/abc', mediaKey, url: 'https://example.org/elsewhere' };
  for (const message of [
    { imageMessage: media }, { audioMessage: { ...media, ptt: true } }, { ephemeralMessage: { message: { imageMessage: media } } }, { ephemeralMessage: { message: { audioMessage: { ...media, ptt: true } } } },
  ] as proto.IMessage[]) assert.deepEqual(JSON.parse(attachmentSource(message)!), { path: '/v/abc', key: mediaKey.toString('base64') });
  for (const bad of [
    { mediaKey }, { directPath: '@example.org/x', mediaKey }, { directPath: 'https://example.org/x', mediaKey }, { directPath: '//example.org/x', mediaKey },
    { directPath: `/${'a'.repeat(2000)}`, mediaKey }, { directPath: '/v', mediaKey: Buffer.alloc(31) }, { directPath: '/v' },
  ]) for (const message of [{ imageMessage: bad }, { audioMessage: { ...bad, ptt: true } }]) assert.equal(attachmentSource(message), undefined, JSON.stringify(bad).slice(0, 60));
  for (const message of [{ videoMessage: media }, { documentMessage: media }, { audioMessage: media }, {}, null]) assert.equal(attachmentSource(message as proto.IMessage), undefined);
});
test('what was sent to be seen or heard once is not kept', () => {
  for (const key of ['imageMessage', 'audioMessage'] as const) {
    const media = { directPath: '/v/abc', mediaKey, ...(key === 'audioMessage' ? { ptt: true } : {}) };
    const once: [string, proto.IMessage][] = [['flag on the media', { [key]: { ...media, viewOnce: true } }],
      ...(['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension'] as const).map(wrapper => [wrapper, { [wrapper]: { message: { [key]: media } } }] as [string, proto.IMessage])];
    for (const [name, message] of once) {
      assert.equal(attachmentSource(message), undefined, `${key} ${name}`);
      assert.equal(attachmentSource({ ephemeralMessage: { message } }), undefined, `${key} ephemeral ${name}`);
      // Wrappers may hold one another in any order, a few deep.
      for (const [inner, expected] of [[message, false], [{ [key]: media }, true]] as const) {
        const deep = { ephemeralMessage: { message: { associatedChildMessage: { message: { ephemeralMessage: { message: inner } } } } } };
        assert.equal(!!attachmentSource(proto.Message.decode(proto.Message.encode(proto.Message.create(deep)).finish())), expected, `${key} deep ${name}`);
      }
    }
  }
});
/** A file as WhatsApp keeps it: encrypted, with the start of its MAC after it. */
async function encrypted(plain: Buffer, kind: 'image' | 'audio') {
  const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, kind);
  const cipher = createCipheriv('aes-256-cbc', cipherKey, iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([body, createHmac('sha256', macKey!).update(iv).update(body).digest().subarray(0, 10)]);
}
test('a download asks only the host of WhatsApp and refuses what is too large', async () => {
  const original = globalThis.fetch, asked: string[] = [];
  const source = attachmentSource({ imageMessage: { directPath: '/v/abc?x=1', mediaKey, url: 'https://example.org/elsewhere' } })!;
  try {
    for (const { kind } of kinds) for (const size of [100, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_BYTES + 1]) {
      const plain = Buffer.alloc(size, 1), body = await encrypted(plain, kind);
      globalThis.fetch = (async (url: unknown) => { asked.push(String(url)); return new Response(body); }) as typeof fetch;
      if (size > MAX_ATTACHMENT_BYTES) await assert.rejects(downloadAttachment(source, kind), AttachmentRefused);
      else assert.ok((await downloadAttachment(source, kind)).equals(plain), `${kind} ${size}`);
    }
  } finally { globalThis.fetch = original; }
  assert.deepEqual(asked, Array(6).fill('https://mmg.whatsapp.net/v/abc?x=1'));
});

type Respond = () => Response | Promise<Response>;
function recording(respond: Respond) {
  const sent: { url: string; init: RequestInit }[] = [];
  const request = (async (url: unknown, init: RequestInit) => { sent.push({ url: String(url), init }); return respond(); }) as typeof fetch;
  return { request, sent };
}
/** A model that is asked whether there are people in the picture (`checks`), and then what it says (`sent`). */
function seeing(respond: Respond, visionApiKey = '', verdict: Respond = answer('{"people":"no"}'), withheld?: Withheld) {
  const { request, sent } = recording(respond), { request: check, sent: checks } = recording(verdict);
  const either = ((url: string, init: RequestInit) => (JSON.parse(init.body as string).messages[0].content.includes('{"people":') ? check : request)(url, init)) as typeof fetch;
  return { model: new PictureModel({ visionBaseUrl: 'http://mock/v1', visionModel: 'sees', visionApiKey }, either, withheld), sent, checks };
}
function hearing(respond: Respond, speechApiKey = '', speechLanguage = '') {
  const { request, sent } = recording(respond);
  return { model: new VoiceModel({ speechBaseUrl: 'http://mock/v1', speechModel: 'hears', speechApiKey, speechLanguage }, request), sent };
}
const answer = (content: string, finish_reason = 'stop') => () => Response.json({ choices: [{ message: { content }, finish_reason }] });
const reply = (kind: string, text = '') => JSON.stringify({ kind, text });
const authorization = (init: RequestInit) => (init.headers as Record<string, string>).authorization;

test('the picture model is asked with the picture alone, and with a key only if there is one', async () => {
  for (const key of ['', 'secret']) {
    const { model, sent } = seeing(answer(reply('photo')), key);
    assert.equal(await model.read(png(10, 10)), '');
    const { url, init } = sent[0]!, body = JSON.parse(init.body as string);
    assert.equal(url, 'http://mock/v1/chat/completions');
    assert.deepEqual([body.model, body.reasoning_effort, body.temperature], ['sees', 'none', 0]);
    assert.deepEqual(body.messages[1].content, [{ type: 'image_url', image_url: { url: `data:image/png;base64,${png(10, 10).toString('base64')}` } }]);
    assert.equal(authorization(init), key ? 'Bearer secret' : undefined);
  }
});
test('the words a file holds for a page go with the picture of it, as data', async () => {
  const { model, sent } = seeing(answer(reply('text', words)));
  await model.read(png(10, 10)); await model.readPage(png(10, 10), 'Сбор 15.2 "двор"');
  const [alone, both] = sent.map(({ init }) => JSON.parse(init.body as string).messages);
  assert.ok(both[0].content.startsWith(alone[0].content) && both[0].content.length > alone[0].content.length);
  assert.equal(both[1].content.length, 2);
  assert.deepEqual([both[1].content[1].type, JSON.parse(both[1].content[1].text)], ['text', { textInFile: 'Сбор 15.2 "двор"' }]);
});
test('what the picture model answers', async () => {
  const read = (respond: Respond) => seeing(respond).model.read(png(10, 10));
  assert.equal(await read(answer(reply('text', `  ${words} `))), words);
  assert.equal(await read(answer(reply('text', '  '))), '');
  assert.equal(await read(answer('```json\n' + reply('photo') + '\n```')), '');
  assert.equal(await read(answer(reply('unreadable'))), undefined);
  for (const respond of [answer(reply('photo'), 'length'), answer('{"kind":')]) {
    await assert.rejects(read(respond), e => !(e instanceof ModelUnavailable) && !(e instanceof AttachmentRefused));
  }
  const { model, sent } = seeing(answer(reply('photo')));
  await assert.rejects(model.read(Buffer.from('GIF89a, which is not sent by WhatsApp')), AttachmentRefused);
  assert.equal(sent.length, 0);
});
test('a picture is read only after a clear answer that no people are in it', async () => {
  for (const [verdict, said] of [['{"people":"no"}', words], ['```json\n{"people":"no"}\n```', words], ['{"people":"yes"}', PEOPLE], ['{"people":"unsure"}', PEOPLE]] as const) {
    const { model, sent, checks } = seeing(answer(reply('text', words)), 'secret', answer(verdict));
    assert.equal(await model.read(png(10, 10)), said, verdict);
    assert.deepEqual([checks.length, sent.length], [1, said === PEOPLE ? 0 : 1], verdict);
    const { url, init } = checks[0]!, body = JSON.parse(init.body as string);
    assert.deepEqual([url, authorization(init), body.model, body.temperature], ['http://mock/v1/chat/completions', 'Bearer secret', 'sees', 0]);
    assert.deepEqual(body.messages[1].content, [{ type: 'image_url', image_url: { url: `data:image/png;base64,${png(10, 10).toString('base64')}` } }]);
  }
  // The words that a file holds for a page would tell the model nothing about who is on it.
  const page = seeing(answer(reply('text', words)), '', answer('{"people":"yes"}'));
  assert.equal(await page.model.readPage(png(10, 10), 'Сбор 15.2'), PEOPLE);
  assert.ok(!(page.checks[0]!.init.body as string).includes('Сбор') && page.sent.length === 0);
  const useless = (e: Error) => !(e instanceof ModelUnavailable) && !(e instanceof AttachmentRefused);
  for (const verdict of ['no', '{}', '{"people":"No"}', '{"people":false}', '{"people":"no","seen":"two children"}', '{"people":"yes","people":"no"}', '["no"]', '']) {
    const { model, sent } = seeing(answer(reply('text', words)), '', answer(verdict));
    await assert.rejects(model.read(png(10, 10)), useless, verdict); assert.equal(sent.length, 0, verdict);
  }
  for (const reason of ['length', 'content_filter']) {
    const cut = seeing(answer(reply('text', words)), '', answer('{"people":"no"}', reason));
    await assert.rejects(cut.model.read(png(10, 10)), useless); assert.equal(cut.sent.length, 0);
  }
});
test('a picture no longer wanted once it was checked is not read', async () => {
  const { model, sent, checks } = seeing(answer(reply('text', words)));
  assert.equal(await model.read(png(10, 10), () => checks.length === 0), undefined);
  assert.deepEqual([checks.length, sent.length], [1, 0]);
});
test('a photo of people found while WhatsApp went away is not judged again', async () => {
  const verdicts = ['yes', 'no'], env = setup(); env.store.set('wa:status', 'connected');
  const { model, sent, checks } = seeing(answer(reply('text', words)), '', () => { env.store.set('wa:status', 'reconnecting'); return answer(`{"people":"${verdicts.shift()}"}`)(); }, env.store.withheld);
  const reader = new AttachmentReader(env.service, 'image', model, undefined, async () => png(10, 10));
  post(env, 'a'); await reader.tick(() => now);
  assert.equal(state(env, 'a'), 'waiting');
  env.store.set('wa:status', 'connected'); await reader.tick(() => now + hour);
  assert.deepEqual([state(env, 'a'), checks.length, sent.length], ['people', 1, 0]); env.store.close();
});
test('a picture found meanwhile to show people is not read, nor are its words kept', async () => {
  for (const during of ['check', 'reading']) {
    const held = new Set<string>(), hold = (now: string) => { if (now === during) held.add(createHash('sha256').update(png(10, 10)).digest('hex')); };
    const { model, sent } = seeing(() => { hold('reading'); return answer(reply('text', words))(); }, '', () => { hold('check'); return answer('{"people":"no"}')(); }, held);
    assert.deepEqual(await model.read(png(10, 10)), new Unasked(PEOPLE)); assert.equal(sent.length, during === 'check' ? 0 : 1);
  }
});
test('while the check fails the picture waits, and nothing is read from it', async () => {
  for (const [verdict, trouble] of [[() => new Response('', { status: 503 }), 'Attachment model returned HTTP 503'], [answer('no'), 'Attachment model gives answers that cannot be used']] as const) {
    let respond: Respond = verdict;
    const env = setup(), { model, sent } = seeing(answer(reply('text', words)), '', () => respond()); env.store.set('wa:status', 'connected');
    const reader = new AttachmentReader(env.service, 'image', model, undefined, async () => png(10, 10));
    post(env, 'a'); await reader.tick(() => now);
    assert.deepEqual([state(env, 'a'), sent.length, env.store.get('attachments:image:error', null)], ['waiting', 0, trouble]);
    respond = answer('{"people":"yes"}'); await reader.tick(() => now + day);
    assert.deepEqual({ ...attachment(env.store, 'a')!, message_id: '', received_at: 0, attempts: 0, next_at: 0, read_at: 0 }, { message_id: '', source: null, state: 'people', text: '', received_at: 0, attempts: 0, next_at: 0, read_at: 0 });
    assert.deepEqual([row(env.store, 'a').text, sent.length, env.store.get('attachments:image:error', null)], [PEOPLE_PHOTO, 0, null]);
    env.store.close();
  }
});
test('photos of people found while no picture can be read do not speak against the pictures', async () => {
  for (const failure of [() => new Response('', { status: 400 }), fail(late), answer('{')]) {
    let respond: Respond = failure, people = false;
    const env = setup(), { model, checks } = seeing(() => respond(), '', () => answer(`{"people":"${people ? 'yes' : 'no'}"}`)()); env.store.set('wa:status', 'connected');
    const reader = new AttachmentReader(env.service, 'image', model, undefined, async source => { people = source.startsWith('people'); return png(10, people ? 20 + Number(source.slice(6)) : 10); });
    post(env, 'notice');
    for (let i = 0; i < 8; i++) { const at = now + i * 7 * hour; post(env, `people${i}`, {}, at); await reader.tick(() => at); await reader.tick(() => at + hour); assert.equal(state(env, `people${i}`), 'people'); assert.ok(env.store.get('attachments:image:error', null)); }
    assert.equal(state(env, 'notice'), 'waiting');
    assert.ok(checks.length >= 16);
    respond = answer(reply('text', words)); await reader.tick(() => now + 10 * day);
    assert.deepEqual([state(env, 'notice'), env.store.get('attachments:image:error', null)], ['read', null]); env.store.close();
  }
});
test('the speech model is sent a form, in a language only when one is set', async () => {
  for (const [key, language] of [['', ''], ['secret', 'he']] as const) {
    const { model, sent } = hearing(() => Response.json({ text: ` Сбор\n в  восемь \n` }), key, language);
    assert.equal(await model.read(tone), 'Сбор в восемь');
    const { url, init } = sent[0]!, form = init.body as FormData, file = form.get('file') as File;
    assert.equal(url, 'http://mock/v1/audio/transcriptions');
    assert.deepEqual([...form.keys()].sort(), ['file', ...(language ? ['language'] : []), 'model', 'response_format']);
    assert.deepEqual([form.get('model'), form.get('response_format'), form.get('language')], ['hears', 'json', language || null]);
    assert.equal(file.type, 'audio/wav');
    samplesOf(new Uint8Array(await file.arrayBuffer()));
    assert.equal((init.headers as Record<string, string>)['content-type'], undefined);
    assert.equal(authorization(init), key ? 'Bearer secret' : undefined);
  }
  assert.equal(await hearing(() => Response.json({ text: ' \n ' })).model.read(tone), '');
});
test('failures of a model: away, or unable to read this one', async () => {
  const unreadable = (e: Error) => !(e instanceof ModelUnavailable) && e.name !== 'TimeoutError';
  for (const [name, read] of [
    ['picture', (respond: Respond) => seeing(respond).model.read(png(10, 10))],
    ['check of a picture', (respond: Respond) => seeing(answer(reply('photo')), '', respond).model.read(png(10, 10))],
    ['voice', (respond: Respond) => hearing(respond).model.read(tone)],
  ] as const) {
    await assert.rejects(read(fail(new TypeError('fetch failed'))), ModelUnavailable, name);
    for (const status of [500, 401, 404]) await assert.rejects(read(() => new Response('', { status })), ModelUnavailable, `${name} ${status}`);
    for (const status of [400, 413, 422]) await assert.rejects(read(() => new Response('', { status })), (e: Error) => e instanceof ModelUnavailable && e.constructor !== ModelUnavailable, `${name} ${status}`);
    await assert.rejects(read(fail(Object.assign(new Error('late'), { name: 'TimeoutError' }))), { name: 'TimeoutError' }, name);
    for (const body of ['{', '{}']) await assert.rejects(read(() => new Response(body)), unreadable, `${name} ${body}`);
  }
});

test('reading needs both an address and a model', () => {
  const saved = { ...process.env };
  const load = (extra: Record<string, string>) => {
    for (const key of ['VISION_BASE_URL', 'VISION_MODEL', 'SPEECH_BASE_URL', 'SPEECH_MODEL', 'TELEGRAM_BOT_TOKEN']) delete process.env[key];
    Object.assign(process.env, { API_TOKEN: 'x'.repeat(32), ...extra });
    return loadEnv();
  };
  try {
    for (const [prefix, model, url] of [['VISION', 'visionModel', 'visionBaseUrl'], ['SPEECH', 'speechModel', 'speechBaseUrl']] as const) {
      assert.equal(load({})[model], '');
      assert.throws(() => load({ [`${prefix}_BASE_URL`]: 'http://mock/v1' }), new RegExp(`${prefix}_MODEL`));
      assert.throws(() => load({ [`${prefix}_MODEL`]: 'some' }), new RegExp(`${prefix}_BASE_URL`));
      assert.equal(load({ [`${prefix}_BASE_URL`]: 'http://mock/v1/', [`${prefix}_MODEL`]: 'some' })[url], 'http://mock/v1');
    }
  } finally { process.env = saved; }
});

test('only a fresh attachment of a followed group is queued, when its kind is read', () => {
  const media = { directPath: '/v/abc', mediaKey };
  for (const [name, reads, message, age, history, queued] of [
    ['fresh picture', ['image'], { imageMessage: media }, 0, false, true],
    ['fresh voice', ['audio'], { audioMessage: { ...media, ptt: true } }, 0, false, true],
    ['voice when only pictures are read', ['image'], { audioMessage: { ...media, ptt: true } }, 0, false, false],
    ['picture when only voice is read', ['audio'], { imageMessage: media }, 0, false, false],
    ['not read at all', [], { imageMessage: media }, 0, false, false],
    ['old', ['image'], { imageMessage: media }, 30 * day, false, false],
    ['history', ['audio'], { audioMessage: { ...media, ptt: true } }, 0, true, false],
    ['video', ['image', 'audio'], { videoMessage: media }, 0, false, false],
    ['document', ['image', 'audio'], { documentMessage: media }, 0, false, false],
  ] as const) {
    const { service, store } = setup();
    service.reads = new Set(reads);
    (new WhatsApp(service) as any).receive([{ key: { remoteJid: group, id: 'a' }, message: message as proto.IMessage, messageTimestamp: (Date.now() - age) / 1000 }], history);
    assert.ok(row(store, 'a'), name);
    assert.equal(!!attachment(store, 'a'), queued, name);
    store.close();
  }
});
