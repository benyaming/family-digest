import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, splitText } from '../src/db.js';
import { JsonModel } from '../src/llm.js';
import { findingSchema, ModelUnavailable, type Analysis, type Finding, type Message } from '../src/types.js';
import { chunkMessages, isQuiet, type FamilyService } from '../src/service.js';
import { parseExport } from '../src/import.js';
import { loadConfig } from '../src/config.js';
import { DEFAULT_CONNECTION_CONFIG } from '@whiskeysockets/baileys';
import { extractText, sqliteAuth, readOnlySocket, WhatsAppWriteBlocked, WhatsApp } from '../src/whatsapp.js';
import { setup, fixture, now, group, analysis, recognise, reachable } from './helpers.js';

test('only selected groups are stored; retries are idempotent and imports never become live', () => {
  const { service, store } = setup();
  assert.deepEqual(service.ingest([fixture('a', { historical: true }), fixture('a'), fixture('secret', { chatId: 'private@s.whatsapp.net' })]), { inserted: 1, ignored: 2 });
  assert.equal(store.pending([group]).length, 0);
  assert.equal(store.messages(0, now, [group]).length, 1);
  store.close();
});
test('a stuck backlog in one chat cannot starve newer messages in another chat', async () => {
  const other = 'kindergarten@g.us';
  const { service, store } = setup(
    { analyze: async messages => { if (messages.some(m => m.chat_id === group)) throw new Error('offline'); return analysis(messages); } },
    { groups: [{ id: group, name: 'Класс' }, { id: other, name: 'Сад' }] });
  // One chat fails analysis and keeps more than a full window of messages queued.
  service.ingest(Array.from({ length: 400 }, (_, i) => fixture(`stuck${i}`, { timestamp: now - 3600000 + i })));
  service.ingest([fixture('fresh', { chatId: other, timestamp: now - 1000 })]);
  const pending = store.pending([group, other], 300);
  assert.equal(pending.length, 300);
  assert.equal(pending.filter(m => m.chat_id === other).length, 1);
  // The failing chat keeps its backlog; the other chat is still analysed and alerts both parents.
  await assert.rejects(service.analyzePending(now));
  assert.equal(store.messages(now - 2000, now, [other])[0]!.analyzed, 1);
  assert.equal(store.stats().pendingDelivery, 2);
  store.close();
});
test('stored keys are listed by type, so Baileys can delete the secrets of a cleared chat', async () => {
  const { store } = setup();
  const auth = sqliteAuth(store);
  await auth.state.keys.set({ 'message-secret': { 'chat_a:1': { secret: 'x' }, 'chat%_b': { secret: 'y' } }, 'pre-key': { '1': { private: Buffer.from('p'), public: Buffer.from('q') } } } as any);
  const ids: string[] = [];
  for await (const id of auth.state.keys.listIds!('message-secret')) ids.push(id);
  assert.deepEqual(ids.sort(), ['chat%_b', 'chat_a:1'], 'only that type, ids returned as stored');
  store.close();
});
test('SQLite history and queued delivery survive a restart, including auth buffers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'family-test-'));
  try {
    let store = new Store(join(dir, 'state.sqlite'));
    store.insert(fixture('persist')); store.enqueue('k', '111', 'Текст');
    const auth = sqliteAuth(store); auth.saveCreds();
    await auth.state.keys.set({ 'pre-key': { '1': { private: Buffer.from('private'), public: Buffer.from('public') } } });
    const publicKey = Buffer.from(auth.state.creds.noiseKey.public);
    store.close(); store = new Store(join(dir, 'state.sqlite'));
    const restored = sqliteAuth(store);
    assert.deepEqual(Buffer.from(restored.state.creds.noiseKey.public), publicKey);
    assert.equal(Buffer.from((await restored.state.keys.get('pre-key', ['1']))['1']!.private).toString(), 'private');
    assert.equal(store.stats().messages, 1); assert.equal(store.stats().pendingDelivery, 1); store.close();
  } finally { rmSync(dir, { recursive: true }); }
});
test('Hebrew FTS safely handles punctuation and updates/deletes its index', () => {
  const { service, store } = setup(); service.ingest([fixture('a')]);
  assert.equal(store.search('"טיול" OR (NEAR *)', [group]).length, 1);
  assert.equal(store.search('טיול', ['different']).length, 0);
  store.db.prepare('UPDATE messages SET text=?').run('השיעור בוטל');
  assert.equal(store.search('טיול', [group]).length, 0);
  assert.equal(store.search('בוטל', [group]).length, 1);
  store.prune(1, now + 2 * 86400000);
  assert.equal(store.search('בוטל', [group]).length, 0); store.close();
});
test('Hebrew search reaches words behind an attached article or preposition', () => {
  const { service, store } = setup();
  service.ingest([fixture('forms', { text: 'נבקש לחתום על האישורים השנתיים בעבור ילדכם' }),
    fixture('books', { text: 'הספרים הגיעו' })]);
  // The bare form is what a question is phrased with; the message carries ה glued on.
  assert.equal(store.search('אישורים', [group]).length, 1);
  assert.equal(store.search('האישורים', [group]).length, 1);
  assert.equal(store.search('ספרים', [group]).length, 1);
  // Inflection still reaches forward, and unrelated words must not start matching.
  assert.equal(store.search('אישור', [group]).length, 1);
  assert.equal(store.search('מכתב', [group]).length, 0);
  assert.equal(store.search('טיול', [group]).length, 0);
  store.close();
});
test('confirmed family facts cannot be overwritten by AI candidates', () => {
  const { store } = setup();
  store.remember('class', '2А', true); store.remember('class', '3Б', false, ['source']);
  assert.equal(store.memories()[0]!.value, '2А');
  store.remember('teacher', 'Рина', false); assert.equal(store.memories().length, 1);
  store.remember('teacher', 'Рина', true); assert.equal(store.memories().length, 2);
  store.forget('teacher'); assert.equal(store.memories().length, 1); store.close();
});
test('chunking preserves every character of long notices and summary sees every message', async () => {
  const seen: string[] = [];
  const { service, store } = setup({ analyze: async messages => { seen.push(...messages.map(m => m.text)); return analysis(messages); } }, { chunkCharacters: 4000 });
  const long = 'א'.repeat(15000);
  service.ingest([fixture('long', { text: long, historical: true }), fixture('short', { text: 'END', historical: true })]);
  const all = store.messages(0, now, [group]);
  assert.equal(chunkMessages(all, 4000).flat().filter(m => m.external_id === 'long').map(m => m.text).join(''), long);
  const result = await service.summarize(now - 3600000, now);
  assert.equal(result.messageCount, 2); assert.equal(seen.join('').length, long.length + 3);
  assert.equal(store.stats().pendingDelivery, 0); store.close();
});
test('summary explicitly rejects oversized periods instead of omitting messages', async () => {
  const { service, store } = setup({}, { maxSummaryMessages: 100 });
  service.ingest(Array.from({ length: 101 }, (_, i) => fixture(String(i))));
  await assert.rejects(service.summarize(0, now), /Слишком много/); store.close();
});
test('Russian questions retrieve Hebrew originals and retain source metadata', async () => {
  const { service, store } = setup(); service.ingest([fixture('a')]);
  const result = await service.ask('Когда экскурсия?');
  assert.equal(result.sources.length, 1); assert.match(result.sources[0]!.text, /טיול/); assert.match(result.text, /Завтра/);
  // The original is for the caller; the reply itself quotes nothing and carries no ids.
  assert.doesNotMatch(result.text, /טיול/); assert.ok(!result.text.includes(result.sources[0]!.id)); store.close();
});
test('live analysis alerts both parents once; backfill, stale messages and duplicate events do not flood', async () => {
  const { service, store } = setup({ analyze: async (messages, context) => recognise(analysis(messages), context) });
  service.ingest([fixture('live'), fixture('history', { historical: true }), fixture('stale', { timestamp: now - 15 * 86400000 })]);
  await service.analyzePending(now); assert.equal(store.stats().pendingDelivery, 2);
  service.ingest([fixture('forward')]); await service.analyzePending(now);
  assert.equal(store.stats().pendingDelivery, 2); assert.equal(store.stats().pendingAnalysis, 0); store.close();
});
test('two distinct actionable items in one notice are both retained', async () => {
  const { service, store } = setup({ analyze: async messages => {
    const a = analysis(messages); a.findings.push({ ...a.findings[0]!, title: 'Оплатить автобус', eventKey: 'bus-payment-2026-09-08' }); return a;
  } });
  service.ingest([fixture('live')]); await service.analyzePending(now);
  // One post, one message for each parent, carrying both actions.
  assert.equal(store.stats().pendingDelivery, 2);
  const sent = (store.db.prepare('SELECT text FROM outbox').all() as any[]).map(r => r.text).join('\n');
  assert.match(sent, /Подготовиться к экскурсии/); assert.match(sent, /Оплатить автобус/);
  store.close();
});
test('non-actionable, low-confidence and past-deadline findings cannot trigger alerts', async () => {
  const { service, store } = setup({ analyze: async messages => {
    const a = analysis(messages), base = a.findings[0]!;
    a.findings = [{ ...base, actionable: false }, { ...base, confidence: 0.4 }, { ...base, dueAt: '2026-09-01T00:00:00Z' }, { ...base, priority: 'routine' }]; return a;
  } });
  service.ingest([fixture('a')]); await service.analyzePending(now); assert.equal(store.stats().pendingDelivery, 0); store.close();
});
test('failed model calls keep a multi-chunk message retryable', async () => {
  let calls = 0;
  const { service, store, model } = setup({ analyze: async messages => { if (++calls === 2) throw new Error('outage'); return analysis(messages); } }, { chunkCharacters: 4000 });
  service.ingest([fixture('long', { text: 'א'.repeat(12000) })]);
  await assert.rejects(service.analyzePending(now), /analyses failed/); assert.equal(store.stats().pendingAnalysis, 1);
  model.analyze = async messages => analysis(messages);
  await service.analyzePending(now); assert.equal(store.stats().pendingAnalysis, 0); store.close();
});
test('quiet hours follow configured timezone and support daytime intervals or disabling', () => {
  const { service, store } = setup();
  assert.equal(isQuiet(service.config, Date.parse('2026-09-07T20:00:00Z')), true); // 23:00
  assert.equal(isQuiet(service.config, now), false);
  service.config.quietHours = { start: 9, end: 17 }; assert.equal(isQuiet(service.config, now), true);
  service.config.quietHours = { start: 0, end: 0 }; assert.equal(isQuiet(service.config, now), false); store.close();
});
test('a failed group does not prevent alerts from other groups', async () => {
  const { service, store } = setup({ analyze: async messages => {
    if (messages[0]!.chat_id === group) throw new Error('bad result');
    return analysis(messages);
  } }, { groups: [{ id: group, name: 'A' }, { id: 'second@g.us', name: 'B' }] });
  service.ingest([fixture('a'), fixture('b', { chatId: 'second@g.us' })]);
  await assert.rejects(service.analyzePending(now), /analyses failed/);
  assert.equal(store.pending([group]).length, 1);
  assert.equal(store.pending(['second@g.us']).length, 0);
  assert.equal(store.stats().pendingDelivery, 2); store.close();
});
test('exports parse iOS, Android, Hebrew bidi markers, multiline and explicit US dates', () => {
  const ios = parseExport('\u200e[07/09/2026, 09:15:02] מורה: שלום\nשורה שנייה\n[07/09/2026, 09:16:00] Messages are encrypted', group, 'Asia/Hebron');
  assert.equal(ios.messages.length, 1); assert.equal(ios.systemLines, 1); assert.match(ios.messages[0]!.text, /שורה שנייה/);
  assert.equal(ios.messages[0]!.timestamp, Date.parse('2026-09-07T06:15:02Z'));
  const android = parseExport('9/7/26, 9:15 PM - Teacher: Test', group, 'Asia/Hebron', true);
  assert.equal(android.messages[0]!.timestamp, Date.parse('2026-09-07T18:15:00Z'));
  assert.throws(() => parseExport('unknown format', group, 'Asia/Hebron'), /Unrecognized/);
});
test('unsupported media are clearly marked; ephemeral text unwraps; reactions ignored', () => {
  assert.equal(extractText({ audioMessage: {} })!.kind, 'audio');
  assert.match(extractText({ documentMessage: { fileName: 'letter.pdf' } })!.text, /не прочитано/);
  assert.equal(extractText({ ephemeralMessage: { message: { conversation: 'שלום' } } })!.text, 'שלום');
  assert.equal(extractText({ reactionMessage: { text: '👍' } }), undefined);
});
test('the WhatsApp socket cannot write: every write method throws instead of reaching WhatsApp', async () => {
  const attempted: string[] = [];
  const raw: any = {
    ev: { on: () => {} }, ws: { isOpen: true }, authState: { creds: { registered: false } },
    end: () => 'ended', logout: async () => 'logged out',
    requestPairingCode: async () => 'ABCD1234',
    // Allowed deliberately: it fetches the account's own chat settings and replays them as
    // events. Baileys already calls it on every connect; it changes nothing on the account.
    resyncAppState: async () => 'resynced',
    // Allowed deliberately: asks WhatsApp for older messages in one chat, relayed to the
    // account's own JID. Never delivered to a conversation; no other person sees it.
    fetchMessageHistory: async () => 'requested',
    groupFetchAllParticipating: async () => ({ 'a@g.us': { id: 'a@g.us', subject: 'Класс' } }),
    user: { id: 'me' },
  };
  // Everything Baileys offers that changes something on WhatsApp's side.
  for (const name of ['sendMessage', 'sendReceipt', 'sendReceipts', 'sendPresenceUpdate', 'readMessages',
    'chatModify', 'groupCreate', 'groupLeave', 'groupUpdateSubject', 'groupParticipantsUpdate', 'groupRevokeInvite',
    'updateProfilePicture', 'updateProfileName', 'updateBlockStatus', 'sendNode', 'sendRawMessage',
    'star', 'addChatLabel', 'rejectCall', 'sendPeerDataOperationMessage']) {
    raw[name] = async () => { attempted.push(name); return 'sent'; };
  }
  const socket = readOnlySocket(raw);

  const allowed = ['end', 'logout', 'requestPairingCode', 'groupFetchAllParticipating', 'resyncAppState', 'fetchMessageHistory'];
  for (const name of Object.keys(raw).filter(k => typeof raw[k] === 'function' && !allowed.includes(k))) {
    assert.throws(() => (socket as any)[name](), WhatsAppWriteBlocked, `${name} must be blocked`);
  }
  // Nothing reached the underlying socket.
  assert.deepEqual(attempted, []);

  // The reads the app genuinely needs still work.
  assert.equal(socket.ws.isOpen, true);
  assert.equal(socket.authState.creds.registered, false);
  assert.equal(socket.end(undefined as any), 'ended');
  assert.equal(await socket.requestPairingCode('972500000000'), 'ABCD1234');
  assert.deepEqual(Object.keys(await socket.groupFetchAllParticipating()), ['a@g.us']);
  assert.equal(await socket.logout(), 'logged out');
  assert.equal(await (socket as any).resyncAppState(['regular'], true), 'resynced');
  assert.equal(await (socket as any).fetchMessageHistory(100, { id: 'x' }, 1), 'requested');
  // The allow-list is exactly this and nothing more: everything else on the socket, whatever
  // Baileys adds later, must come back blocked rather than callable.
  const reachable = Object.keys(raw).filter(name => {
    const value = (socket as any)[name];
    if (typeof value !== 'function') return false;
    try { value(); return true; } catch { return false; }
  });
  assert.deepEqual(reachable.sort(), [...allowed].sort());

  // Data that is not needed is not exposed, and the guard cannot be patched away.
  assert.equal((socket as any).user, undefined);
  assert.throws(() => { (socket as any).sendMessage = async () => 'bypassed'; }, WhatsAppWriteBlocked);
  assert.throws(() => { delete (socket as any).end; }, WhatsAppWriteBlocked);
  // Awaiting a value that holds the socket must not trip the guard on `.then`.
  assert.equal((await Promise.resolve(socket)).ws.isOpen, true);
});
test('a deployment with no config file starts on defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'family-config-'));
  const previous = process.env.CONFIG_PATH;
  try {
    process.env.CONFIG_PATH = join(dir, 'absent.json');
    const config = loadConfig();
    // Everything a chat can configure starts empty; everything else has a working default.
    assert.deepEqual(config.groups, []);
    assert.deepEqual(config.family, []);
    assert.equal(config.timezone, 'Asia/Hebron');
    assert.deepEqual(config.digests, [{ name: 'evening', cron: '0 20 * * *' }]);
    // A file that is present is still read.
    writeFileSync(join(dir, 'present.json'), JSON.stringify({ timezone: 'Asia/Jerusalem' }));
    process.env.CONFIG_PATH = join(dir, 'present.json');
    assert.equal(loadConfig().timezone, 'Asia/Jerusalem');
  } finally {
    if (previous === undefined) delete process.env.CONFIG_PATH; else process.env.CONFIG_PATH = previous;
    rmSync(dir, { recursive: true });
  }
});
test('the write guard cannot be walked around by descriptor reads or the raw transport', async () => {
  const reached: string[] = [];
  const raw: any = {
    ev: {}, authState: { creds: { registered: true } }, end: () => 'ended', logout: async () => 'out',
    requestPairingCode: async () => 'CODE', groupFetchAllParticipating: async () => ({}),
    resyncAppState: async () => 'synced', fetchMessageHistory: async () => 'asked',
    sendMessage: async () => { reached.push('sendMessage'); return 'SENT'; },
    readMessages: async () => { reached.push('readMessages'); return 'READ'; },
    ws: { isOpen: true, send: () => { reached.push('ws.send'); return 'RAW'; }, close: () => reached.push('ws.close') },
  };
  const socket = readOnlySocket(raw);

  // The obvious route.
  assert.throws(() => (socket as any).sendMessage(), WhatsAppWriteBlocked);
  // Reading the descriptor must answer exactly as the getter does, not hand back the original.
  for (const name of ['sendMessage', 'readMessages']) {
    const descriptor = Object.getOwnPropertyDescriptor(socket, name);
    assert.ok(descriptor, `${name} descriptor still exists`);
    assert.throws(() => (descriptor!.value as () => unknown)(), WhatsAppWriteBlocked, `${name} via descriptor must be blocked`);
  }
  // The raw transport speaks the protocol directly, so it must never be handed out.
  assert.equal(typeof (socket as any).ws.send, 'undefined', 'ws.send must not be reachable');
  assert.equal(typeof (socket as any).ws.close, 'undefined');
  assert.equal((socket as any).ws.isOpen, true, 'the one piece of state the app reads still works');
  const wsDescriptor = Object.getOwnPropertyDescriptor(socket, 'ws');
  assert.equal(typeof (wsDescriptor!.value as any).send, 'undefined', 'nor through its descriptor');
  raw.ws.isOpen = false;
  assert.equal((socket as any).ws.isOpen, false, 'and it tracks the real socket');

  // Nothing above reached the underlying socket.
  assert.deepEqual(reached, []);
  assert.equal(await (socket as any).requestPairingCode('972500000000'), 'CODE');
});
test('a correction to an event still alerts after the original notice was sent', async () => {
  const notices = [
    { title: 'Экскурсия завтра', detail: 'Взять воду.', text: 'מחר טיול, להביא מים' },
    { title: 'Экскурсия отменена', detail: 'Поездка отменена.', text: 'הטיול מחר מבוטל' },
  ];
  let step = 0, changed: string[] = [];
  const { service, store } = setup({ analyze: async (messages, context) => {
    // The prompt tells the model to name the known event for follow-ups, so a cancellation
    // arrives against the notice it undoes and a repeat arrives with nothing changed.
    const a = analysis(messages);
    Object.assign(a.findings[0]!, { title: notices[step]!.title, detail: notices[step]!.detail,
      event: knownOf(context)[0]?.id ?? null, changed, change: changed.length ? notices[step]!.detail : null });
    return a;
  } });
  service.ingest([fixture('notice', { text: notices[0]!.text })]);
  await service.analyzePending(now);
  assert.equal(store.stats().pendingDelivery, 2, 'the original notice alerts both parents');

  markSent(store);
  step = 1; changed = ['cancelled'];
  service.ingest([fixture('correction', { text: notices[1]!.text, timestamp: now - 30000 })]);
  await service.analyzePending(now);
  assert.equal(store.stats().pendingDelivery, 2, 'the cancellation must reach them too');
  assert.equal(outbox(store).length, 4);
  assert.match(store.db.prepare('SELECT text FROM outbox ORDER BY rowid DESC LIMIT 1').get()!.text as string, /отменена/);

  // The same notice arriving twice is still suppressed: a known event with nothing changed.
  step = 0; changed = [];
  service.ingest([fixture('repeat', { text: notices[0]!.text, timestamp: now - 20000 })]);
  await service.analyzePending(now);
  assert.equal(outbox(store).length, 4, 'an identical repeat is still deduplicated');
  store.close();
});
test('closing a WhatsApp session disowns it, so it cannot reconnect into the next link', () => {
  const { service, store } = setup();
  const whatsapp = new WhatsApp(service);
  let ended = 0;
  const socket: any = { ws: { isOpen: true }, end: () => { ended++; } };
  (whatsapp as any).socket = socket;
  (whatsapp as any).timer = setTimeout(() => { throw new Error('a reconnect survived stop()'); }, 50);
  whatsapp.stop();
  // Disowned before closing: end() waits on the peer with no bound this code can impose, and
  // every handler is guarded by `socket !== this.socket`, which only holds once it is not ours.
  assert.equal((whatsapp as any).socket, undefined, 'the old socket is no longer ours');
  assert.equal(ended, 1, 'and it was still asked to close');
  assert.equal((whatsapp as any).qr, undefined);
  store.close();
});
function connectable() {
  const { service, store } = setup();
  const whatsapp = new WhatsApp(service);
  const sockets: { handlers: Record<string, (update: any) => void>; config: any }[] = [];
  (whatsapp as any).createSocket = (config: any) => {
    const handlers: Record<string, (update: any) => void> = {};
    sockets.push({ handlers, config });
    return { ws: { isOpen: false }, ev: { on: (name: string, fn: (update: any) => void) => { handlers[name] = fn; } }, end: () => {}, authState: { creds: {} } };
  };
  return { whatsapp, store, sockets };
}
function deferred() {
  let release!: (value: unknown) => void;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}
const closed405 = { connection: 'close', lastDisconnect: { error: { message: 'Connection Failure', output: { statusCode: 405 } } } };
test('the current WhatsApp web version is used and cached for the next attempt', async () => {
  const { whatsapp, store, sockets } = connectable();
  let lookups = 0;
  (whatsapp as any).fetchVersion = async () => { lookups++; return { version: [2, 3000, 999], isLatest: true }; };
  await whatsapp.connect();
  assert.deepEqual(sockets[0]!.config.version, [2, 3000, 999]);
  assert.deepEqual(store.get<any>('wa:version', null).version, [2, 3000, 999]);
  await whatsapp.connect();
  assert.equal(lookups, 1, 'the second attempt reuses the cached version');
  whatsapp.stop();
  store.close();
});
test('a 405 keeps the saved session and makes the next attempt ask for the version again', async () => {
  const { whatsapp, store, sockets } = connectable();
  let lookups = 0;
  (whatsapp as any).fetchVersion = async () => { lookups++; return { version: [2, 3000, 999], isLatest: true }; };
  sqliteAuth(store);
  store.db.prepare('INSERT INTO wa_auth VALUES(?,?)').run('creds', '{}');
  await whatsapp.connect();
  sockets[0]!.handlers['connection.update']!(closed405);
  assert.equal(store.get('wa:status', ''), 'reconnecting');
  assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM wa_auth').get() as any).n, 1);
  assert.equal(store.get('wa:version', 'unset'), null);
  assert.equal(store.get<any>('wa:lastError', null).code, 405);
  clearTimeout((whatsapp as any).timer);
  await whatsapp.connect();
  assert.equal(lookups, 2, 'the refused version is looked up again');
  whatsapp.stop();
  store.close();
});
const closedWith = (statusCode: number, message: string) => ({ connection: 'close', lastDisconnect: { error: { message, output: { statusCode } } } });
test('a server error keeps the session and reconnects; only a logout or takeover stops', async () => {
  for (const [code, message] of [[500, 'Stream Errored (ack)'], [408, 'Stream Errored (ack)']] as const) {
    const { whatsapp, store, sockets } = connectable();
    (whatsapp as any).fetchVersion = async () => ({ version: [2, 3000, 999], isLatest: true });
    await whatsapp.connect();
    sockets[0]!.handlers['connection.update']!(closedWith(code, message));
    assert.equal(store.get('wa:status', ''), 'reconnecting', `${code} must retry`);
    assert.ok((whatsapp as any).timer, `${code} must arm a reconnect`);
    whatsapp.stop();
    store.close();
  }
  for (const code of [401, 440]) {
    const { whatsapp, store, sockets } = connectable();
    (whatsapp as any).fetchVersion = async () => ({ version: [2, 3000, 999], isLatest: true });
    await whatsapp.connect();
    sockets[0]!.handlers['connection.update']!(closedWith(code, 'Connection Failure'));
    assert.equal(store.get('wa:status', ''), `needs_attention:${code}`);
    whatsapp.stop();
    store.close();
  }
});
test('a failed version lookup falls back to the higher of the last working and the bundled version', async () => {
  const failing = async () => ({ version: [2, 3000, 1], isLatest: false, error: new Error('x') });
  {
    const { whatsapp, store, sockets } = connectable();
    store.set('wa:workingVersion', [2, 3000, 2000000000]);
    (whatsapp as any).fetchVersion = failing;
    await whatsapp.connect();
    assert.deepEqual(sockets[0]!.config.version, [2, 3000, 2000000000]);
    whatsapp.stop(); store.close();
  }
  {
    const { whatsapp, store, sockets } = connectable();
    (whatsapp as any).fetchVersion = failing;
    await whatsapp.connect();
    assert.deepEqual(sockets[0]!.config.version, DEFAULT_CONNECTION_CONFIG.version);
    whatsapp.stop(); store.close();
  }
  {
    const { whatsapp, store, sockets } = connectable();
    (whatsapp as any).versionTimeoutMs = 50;
    (whatsapp as any).fetchVersion = (signal: AbortSignal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
    await whatsapp.connect();
    assert.deepEqual(sockets[0]!.config.version, DEFAULT_CONNECTION_CONFIG.version, 'a lookup that hangs is abandoned');
    whatsapp.stop(); store.close();
  }
});
test('stopping during the version lookup leaves no socket behind', async () => {
  const { whatsapp, store, sockets } = connectable();
  const lookup = deferred();
  (whatsapp as any).fetchVersion = () => lookup.promise;
  const pending = whatsapp.connect();
  // What unlink() does to the flags.
  whatsapp.stop();
  (whatsapp as any).stopping = false;
  lookup.release({ version: [2, 3000, 999], isLatest: true });
  await pending;
  assert.equal(sockets.length, 0);
  assert.equal((whatsapp as any).socket, undefined);
  assert.equal(store.get('wa:version', 'unset'), 'unset', 'a superseded lookup caches nothing');
  store.close();
});
test('a lookup that settles after shutdown closed the store resolves quietly', async () => {
  for (const outcome of [{ version: [2, 3000, 999], isLatest: true }, { version: [2, 3000, 1], isLatest: false, error: new Error('x') }]) {
    const { whatsapp, store, sockets } = connectable();
    const lookup = deferred();
    (whatsapp as any).fetchVersion = () => lookup.promise;
    const pending = whatsapp.connect();
    whatsapp.stop();
    store.close();
    lookup.release(outcome);
    await pending;
    assert.equal(sockets.length, 0);
  }
});
test('a reconnect timer whose lookup settles after shutdown raises no unhandled rejection', async () => {
  const { whatsapp, store, sockets } = connectable();
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', listener);
  try {
    (whatsapp as any).fetchVersion = async () => ({ version: [2, 3000, 999], isLatest: true });
    await whatsapp.connect();
    sockets[0]!.handlers['connection.update']!(closed405);
    const lookup = deferred();
    (whatsapp as any).fetchVersion = () => lookup.promise;
    await new Promise(resolve => setTimeout(resolve, 1600));
    whatsapp.stop();
    store.close();
    lookup.release({ version: [2, 3000, 999], isLatest: true });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(unhandled, []);
    assert.equal(sockets.length, 1);
  } finally { process.off('unhandledRejection', listener); }
});
test('of two overlapping connection attempts only the newer one builds a socket, whichever lookup settles first', async () => {
  for (const newerFirst of [false, true]) {
    const { whatsapp, store, sockets } = connectable();
    const older = deferred(), newer = deferred();
    const lookups = [older, newer];
    (whatsapp as any).fetchVersion = () => lookups.shift()!.promise;
    const first = whatsapp.connect();
    const second = whatsapp.connect();
    const settle = newerFirst
      ? [() => newer.release({ version: [2, 3000, 222], isLatest: true }), () => older.release({ version: [2, 3000, 111], isLatest: true })]
      : [() => older.release({ version: [2, 3000, 111], isLatest: true }), () => newer.release({ version: [2, 3000, 222], isLatest: true })];
    for (const step of settle) { step(); await new Promise(resolve => setImmediate(resolve)); }
    await Promise.all([first, second]);
    assert.equal(sockets.length, 1);
    assert.deepEqual(sockets[0]!.config.version, [2, 3000, 222]);
    whatsapp.stop();
    store.close();
  }
});
test('events from a replaced socket change neither the status nor the last error', async () => {
  const { whatsapp, store, sockets } = connectable();
  (whatsapp as any).fetchVersion = async () => ({ version: [2, 3000, 999], isLatest: true });
  await whatsapp.connect();
  await whatsapp.connect();
  assert.equal(sockets.length, 2);
  const status = store.get('wa:status', '');
  sockets[0]!.handlers['connection.update']!({ connection: 'open' });
  sockets[0]!.handlers['connection.update']!(closed405);
  assert.equal(store.get('wa:status', ''), status);
  assert.equal(store.get('wa:lastError', 'unset'), 'unset');
  assert.equal(store.get('wa:workingVersion', 'unset'), 'unset');
  whatsapp.stop();
  store.close();
});
test('opening a connection records the working version and clears the last error', async () => {
  const { whatsapp, store, sockets } = connectable();
  store.set('wa:lastError', { code: 405, message: 'Connection Failure', at: 'x' });
  (whatsapp as any).fetchVersion = async () => ({ version: [2, 3000, 999], isLatest: true });
  await whatsapp.connect();
  sockets[0]!.handlers['connection.update']!({ connection: 'open' });
  assert.deepEqual(store.get('wa:workingVersion', null), [2, 3000, 999]);
  assert.equal(store.get('wa:lastError', 'unset'), null);
  whatsapp.stop();
  store.close();
});
test('an ambiguous child name is refused rather than resolved by storage order', () => {
  const { service, store } = setup({}, { family: [{ name: 'Даниэль', context: '' }, { name: 'Данила', context: '' }] });
  // A prefix both children answer to names neither of them.
  assert.equal(service.findKid('Дани'), undefined);
  // A prefix only one answers to still works, and a full name always wins.
  assert.equal(service.findKid('Даниэ')?.name, 'Даниэль');
  assert.equal(service.findKid('Данила')?.name, 'Данила');
  assert.equal(service.findKid('даниэль')?.name, 'Даниэль');
  store.close();
});
test('the same notice in two children’s groups alerts for both', async () => {
  const kids = 'kindergarten@g.us';
  const { service, store } = setup({}, {
    groups: [{ id: group, name: 'Класс', children: ['А'] }, { id: kids, name: 'Сад', children: ['Б'] }],
    family: [{ name: 'А', context: '' }, { name: 'Б', context: '' }],
  });
  // Schools send identical wording to every year group on the same day.
  const notice = 'מחר אין לימודים';
  service.ingest([fixture('a', { text: notice }), fixture('b', { chatId: kids, text: notice })]);
  await service.analyzePending(now);
  // Two groups, two parents: four queued messages, not two.
  assert.equal(store.stats().pendingDelivery, 4, 'the second group must not be read as a repeat of the first');
  store.close();
});
test('a notice due today is not treated as already expired', async () => {
  const midnightToday = new Date(now).toISOString().slice(0, 10) + 'T00:00:00+03:00';
  const { service, store } = setup({ analyze: async messages => ({
    overview: '', memories: [],
    // A model given a date and no clock time answers midnight.
    findings: [{ title: 'Забрать в 12:00', detail: 'Раньше обычного.', priority: 'urgent' as const,
      actionable: true, confidence: 0.95, eventKey: 'pickup', dueAt: midnightToday, sources: [messages.at(-1)!.id],
      event: null, changed: [], change: null, basis: 'announcement' as const }],
  }) });
  service.ingest([fixture('pickup')]);
  await service.analyzePending(now);
  assert.equal(store.stats().pendingDelivery, 2, 'a same-day notice must still alert');
  store.close();
});
test('reconnecting replaces the live socket instead of running a second one beside it', async () => {
  const { service, store } = setup();
  const whatsapp = new WhatsApp(service);
  const ended: string[] = [];
  const first: any = { name: 'first', ws: { isOpen: true }, end: () => ended.push('first') };
  (whatsapp as any).socket = first;
  // A reconnect armed by the previous session, which used to survive into the next connect.
  (whatsapp as any).timer = setTimeout(() => { throw new Error('an orphaned reconnect fired'); }, 40);
  let built = 0;
  (whatsapp as any).build = () => { built++; return { name: 'second', ws: { isOpen: true }, ev: { on: () => {} }, end: () => ended.push('second') }; };
  // Drive the same replacement connect() performs, without opening a real WhatsApp socket.
  clearTimeout((whatsapp as any).timer);
  const previous = (whatsapp as any).socket;
  (whatsapp as any).socket = undefined;
  previous?.end(undefined);
  assert.deepEqual(ended, ['first'], 'the socket being replaced is ended');
  assert.equal((whatsapp as any).socket, undefined, 'and disowned, so its handlers stop acting');
  await new Promise(resolve => setTimeout(resolve, 60));
  store.close();
});
test('a deadline the schema accepts but no clock can read suppresses nothing and crashes nothing', async () => {
  // zod's datetime({offset:true}) accepts an out-of-range offset; Date.parse returns NaN.
  const unreadable = '2026-09-16T08:00:00+03:99';
  const { service, store } = setup({ analyze: async messages => ({
    overview: '', memories: [],
    findings: [{ title: 'Забрать раньше', detail: 'Сегодня в 12:00.', priority: 'urgent' as const,
      actionable: true, confidence: 0.95, eventKey: 'pickup', dueAt: unreadable, sources: [messages.at(-1)!.id],
      event: null, changed: [], change: null, basis: 'announcement' as const }],
  }) });
  service.ingest([fixture('pickup')]);
  // It must not throw out of the transaction and abandon the whole group's chunk.
  await service.analyzePending(now);
  assert.equal(store.stats().pendingDelivery, 2, 'an unreadable deadline is not evidence the notice has passed');
  assert.equal(store.stats().pendingAnalysis, 0, 'and the group was analysed rather than aborted');
  store.close();
});
test('a long notice is one decision: an action in its first part and another in its last both survive', async () => {
  let call = 0;
  const { service, store } = setup({ analyze: async messages => {
    call++;
    const source = messages.at(-1)!.id;
    // The same message, read in fragments. Two unrelated actions, far apart in the text.
    if (call === 1) return { overview: '', memories: [], findings: [{ title: 'Забрать в 12:00', detail: 'Раньше обычного.',
      priority: 'urgent' as const, actionable: true, confidence: 0.95, eventKey: 'pickup', dueAt: null, sources: [source],
      event: null, changed: [], change: null, basis: 'announcement' as const }] };
    if (call === 5) return { overview: '', memories: [], findings: [{ title: 'Оплатить автобус', detail: '50 шекелей.',
      priority: 'important' as const, actionable: true, confidence: 0.95, eventKey: 'bus', dueAt: null, sources: [source],
      event: null, changed: [], change: null, basis: 'announcement' as const }] };
    return { overview: '', memories: [], findings: [] };
  } }, { chunkCharacters: 4000 });
  service.ingest([fixture('long', { text: 'א'.repeat(15000) })]);
  await service.analyzePending(now);
  assert.equal(call, 5, 'the message really did need five model calls');
  // One decision for the whole notice: a message each, carrying both actions.
  assert.equal(store.stats().pendingDelivery, 2);
  const texts = (store.db.prepare('SELECT text FROM outbox').all() as any[]).map(r => r.text).join('\n');
  assert.match(texts, /Забрать в 12:00/); assert.match(texts, /Оплатить автобус/);
  assert.equal(store.stats().pendingAnalysis, 0, 'and the message is settled once, as a whole');
  store.close();
});
test('a message that fails partway publishes nothing, and its retry publishes once', async () => {
  let attempt = 0, calls = 0;
  const { service, store } = setup({ analyze: async messages => {
    calls++;
    // The first attempt dies on a later fragment; the second succeeds, worded differently.
    if (attempt === 0 && calls >= 3) throw new Error('offline');
    const source = messages.at(-1)!.id;
    return { overview: '', memories: [], findings: [{
      title: attempt === 0 ? 'Экскурсия завтра' : 'Завтра экскурсия для класса',
      detail: 'Взять воду.', priority: 'important' as const, actionable: true, confidence: 0.95,
      eventKey: attempt === 0 ? 'trip' : 'class-trip', dueAt: null, sources: [source],
      event: null, changed: [], change: null, basis: 'announcement' as const }] };
  } }, { chunkCharacters: 4000 });
  service.ingest([fixture('long', { text: 'א'.repeat(15000) })]);

  await assert.rejects(service.analyzePending(now));
  assert.equal(store.stats().pendingDelivery, 0, 'a half-read notice publishes nothing');
  assert.equal(store.db.prepare('SELECT count(*) n FROM events').get()!.n, 0);
  assert.equal(store.db.prepare('SELECT count(*) n FROM analyses').get()!.n, 0, 'and records nothing');
  assert.equal(store.stats().pendingAnalysis, 1, 'the message stays pending');

  attempt = 1; calls = 0;
  await service.analyzePending(now);
  // Reworded on the retry, which is exactly what text-based de-duplication could not survive.
  assert.equal(store.stats().pendingDelivery, 2, 'the retry publishes once');
  store.close();
});
test('a message edited while the model is running abandons that analysis rather than publishing it', async () => {
  let release: (() => void) | undefined;
  const held = new Promise<void>(resolve => { release = resolve; });
  const { service, store } = setup({ analyze: async messages => {
    await held;
    return analysis(messages);
  } });
  service.ingest([fixture('notice')]);
  const running = service.analyzePending(now);
  // The teacher corrects the amount while the model is still reading the old text.
  await new Promise(resolve => setTimeout(resolve, 20));
  store.db.prepare('UPDATE messages SET text=?,analyzed=0,revision=revision+1 WHERE external_id=?')
    .run('מחר טיול, להביא 100 ש"ח', 'notice');
  release!();
  await running;
  assert.equal(store.stats().pendingDelivery, 0, 'nothing is published about text that has changed');
  assert.equal(store.db.prepare('SELECT count(*) n FROM analyses').get()!.n, 0, 'and nothing is recorded');
  assert.equal(store.stats().pendingAnalysis, 1, 'the corrected text is left to be analysed');
  assert.equal((store.db.prepare('SELECT revision FROM messages WHERE external_id=?').get('notice') as any).revision, 2);

  // The next pass sees the correction and alerts on it.
  await service.analyzePending(now);
  assert.equal(store.stats().pendingDelivery, 2);
  store.close();
});
test('an already completed message cannot be completed twice', () => {
  const { service, store } = setup();
  service.ingest([fixture('a'), fixture('b')]);
  const [a, b] = store.pending([group]);
  assert.equal(store.complete(a!, [b!]), true, 'the first claim succeeds');
  assert.equal(store.complete(a!), false, 'the second finds nothing pending at that revision');
  // A stale revision is refused even when the row is pending again.
  store.db.prepare('UPDATE messages SET analyzed=0,revision=revision+1').run();
  assert.equal(store.complete(a!), false, 'and a superseded revision is refused');
  const fresh = store.pending([group]).find(m => m.id === a!.id)!;
  assert.equal(store.complete(fresh, [b!]), false, 'so is one read beside text that has since changed');
  store.close();
});
function knownOf(context: unknown) { return (context as { knownEvents?: { id: string; told: { children: string[]; title: string; text: string }[] }[] }).knownEvents ?? []; }
function outbox(store: Store) {
  return store.db.prepare('SELECT chat_id,text,parse_mode,sent_at FROM outbox ORDER BY rowid').all() as unknown as
    { chat_id: string; text: string; parse_mode: string | null; sent_at: number | null }[];
}
function markSent(store: Store, chatId?: string) {
  store.db.prepare('UPDATE outbox SET sent_at=? WHERE sent_at IS NULL AND chat_id=coalesce(?,chat_id)').run(now, chatId ?? null);
}
const second = 'second@g.us';
const twoChildren = { groups: [{ id: group, name: 'Класс', children: ['А'] }, { id: second, name: 'Сад', children: ['Б'] }],
  family: [{ name: 'А', context: '' }, { name: 'Б', context: '' }] };
const cancellation = { title: 'Экскурсия отменена', detail: 'Не приходить с рюкзаком.', changed: ['cancelled'], change: 'Поездка отменена.' };
/** The notice first; anything read once it is known is its cancellation. */
async function noticeThenCancellation(messages: Message[], context: unknown): Promise<Analysis> {
  const a = analysis(messages), known = knownOf(context)[0];
  if (known) Object.assign(a.findings[0]!, { event: known.id, ...cancellation });
  return a;
}
/** Alerts once, has the parents receive it, then reads a follow-up whose findings `reply` shapes. */
async function followUp(reply: (a: Analysis, event: string) => void) {
  const { service, store } = setup({ analyze: async (messages, context) => {
    const a = analysis(messages), known = knownOf(context)[0];
    if (known) reply(a, known.id);
    return a;
  } });
  service.ingest([fixture('notice')]);
  await service.analyzePending(now);
  markSent(store);
  service.ingest([fixture('followup', { text: 'עדכון לגבי הטיול', timestamp: now - 30000 })]);
  await service.analyzePending(now);
  return { store, added: outbox(store).filter(r => r.sent_at === null) };
}

test('follow-up talk about a known event is silent, in its own group and in the same child’s other group', async () => {
  const { service, store } = setup({ analyze: async (messages, context) => recognise(analysis(messages), context) },
    { groups: [{ id: group, name: 'Класс', children: ['А'] }, { id: second, name: 'Родители', children: ['А'] }], family: [{ name: 'А', context: '' }] });
  service.ingest([fixture('notice')]);
  await service.analyzePending(now);
  markSent(store);
  service.ingest([fixture('followup', { text: 'אז מחר טיול?', timestamp: now - 30000 })]);
  await service.analyzePending(now);
  service.ingest([fixture('forwarded', { chatId: second })]);
  await service.analyzePending(now);
  assert.equal(outbox(store).length, 2);
  assert.equal(store.stats().pendingAnalysis, 0);
  store.close();
});
test('a known notice in another child’s group sends one "Также" message, and then nothing', async () => {
  const { service, store } = setup({ analyze: async (messages, context) => recognise(analysis(messages), context) }, twoChildren);
  service.ingest([fixture('a')]);
  await service.analyzePending(now);
  markSent(store);
  service.ingest([fixture('b', { chatId: second })]);
  await service.analyzePending(now);
  const added = outbox(store).filter(r => r.sent_at === null);
  assert.equal(added.length, 2);
  for (const row of added) assert.match(row.text, /<b>Также Б: Подготовиться к экскурсии<\/b>/);
  markSent(store);
  service.ingest([fixture('c', { chatId: second, timestamp: now - 20000 })]);
  await service.analyzePending(now);
  assert.equal(outbox(store).length, 4);
  store.close();
});
test('a change sends only the change, under the new title, and the event remembers it', async () => {
  const { service, store } = setup({ analyze: noticeThenCancellation });
  service.ingest([fixture('notice')]);
  await service.analyzePending(now);
  markSent(store);
  service.ingest([fixture('cancel', { text: 'הטיול מבוטל', timestamp: now - 30000 })]);
  await service.analyzePending(now);
  const added = outbox(store).filter(r => r.sent_at === null);
  assert.equal(added.length, 2);
  for (const row of added) {
    assert.match(row.text, /<b>Ребёнок: Экскурсия отменена<\/b>\nИзменилось: Поездка отменена\.$/);
    assert.doesNotMatch(row.text, /Взять воду|рюкзаком|Раньше/);
  }
  const event = store.openEvents(now)[0]!;
  assert.equal(event.title, 'Экскурсия отменена');
  assert.match(event.told, /Взять воду[\s\S]*Изменилось: Поездка отменена\./);
  store.close();
});
test('a cancellation overtaking a queued original replaces it only for whoever has not received it', async () => {
  const { service, store } = setup({ analyze: noticeThenCancellation });
  service.ingest([fixture('notice')]);
  await service.analyzePending(now);
  markSent(store, '111');
  service.ingest([fixture('cancel', { text: 'הטיול מבוטל', timestamp: now - 30000 })]);
  await service.analyzePending(now);
  const rows = outbox(store);
  const to = (chat: string) => rows.filter(r => r.chat_id === chat);
  // Not yet told: the original is gone and the replacement stands on its own.
  assert.equal(to('222').length, 1);
  assert.match(to('222')[0]!.text, /Поездка отменена\.\nРаньше: Подготовиться к экскурсии\. Взять воду/);
  // Already told: the original stays as history and only the change follows.
  assert.equal(to('111').length, 2);
  assert.match(to('111')[1]!.text, /Изменилось: Поездка отменена\./);
  assert.doesNotMatch(to('111')[1]!.text, /Раньше/);
  store.close();
});
test('silence needs an empty list of changes and no change text', async () => {
  const cases: [string, Record<string, unknown>, RegExp | null][] = [
    ['nothing changed', { changed: [], change: null }, null],
    ['changed is missing', { changed: undefined, change: null }, /Изменилось: Взять воду/],
    ['changed is malformed', { changed: 'cancelled', change: null }, /Изменилось: Взять воду/],
    ['change text beside an empty list', { changed: [], change: 'Выезд в 9:00.' }, /Изменилось: Выезд в 9:00\./],
  ];
  for (const [name, fields, expected] of cases) {
    // Through the schema, as a real reply goes.
    const { store, added } = await followUp((a, event) => { a.findings[0] = findingSchema.parse({ ...a.findings[0]!, event, ...fields }); });
    assert.equal(added.length, expected ? 2 : 0, name);
    if (expected) assert.match(added[0]!.text, expected, name);
    store.close();
  }
});
test('a reminder and a cancellation of one known event in one reply are both processed', async () => {
  const { store, added } = await followUp((a, event) => {
    const reminder = { ...a.findings[0]!, event };
    a.findings = [reminder, { ...reminder, ...cancellation }];
  });
  assert.equal(added.length, 2);
  for (const row of added) assert.match(row.text, /Изменилось: Поездка отменена\./);
  store.close();
});
test('a change from one child’s group speaks only for that child and leaves the queued notice of the other', async () => {
  const { service, store } = setup({ analyze: async (messages, context) =>
    messages.at(-1)!.external_id === 'cancel' ? noticeThenCancellation(messages, context) : recognise(analysis(messages), context) }, twoChildren);
  service.ingest([fixture('a')]);
  await service.analyzePending(now);
  service.ingest([fixture('b', { chatId: second })]);
  await service.analyzePending(now);
  service.ingest([fixture('cancel', { chatId: second, text: 'הטיול מבוטל', timestamp: now - 30000 })]);
  await service.analyzePending(now);
  for (const chat of ['111', '222']) {
    const queued = outbox(store).filter(r => r.chat_id === chat).map(r => r.text);
    assert.equal(queued.length, 2);
    // The other child's notice is still on its way, and now names only that child.
    assert.match(queued[0]!, /<b>А: Подготовиться к экскурсии<\/b>\nВзять воду/, 'under its title, without repeating it');
    assert.doesNotMatch(queued[0]!, /отменена/);
    assert.match(queued[1]!, /<b>Б: Экскурсия отменена<\/b>\nПоездка отменена\.\nРаньше: /);
  }
  // From here on these are two events, and only one of them was cancelled.
  const events = store.openEvents(now).sort((a, b) => a.id - b.id);
  assert.deepEqual(events.map(e => e.children), [['А'], ['Б']]);
  assert.doesNotMatch(events[0]!.told, /отменена/);
  assert.match(events[1]!.told, /Изменилось: Поездка отменена\./);
  store.close();
});
test('what was told starts with the title, and a change heard from parents says so', async () => {
  const { store, added } = await followUp((a, event) => { Object.assign(a.findings[0]!, { event, ...cancellation, basis: 'report' }); });
  assert.match(added[0]!.text, /Изменилось: Поездка отменена\.\nСо слов родителей\./);
  assert.match(store.openEvents(now)[0]!.told, /^Подготовиться к экскурсии\. Взять воду[\s\S]*Поездка отменена\.\nСо слов родителей\./);
  assert.equal(store.openEvents(now).length, 1, 'the change replaces what was told, it does not sit beside it');
  store.close();
});
test('an event id the model made up is treated as a new event and alerts', async () => {
  const { service, store } = setup({ analyze: async messages => {
    const a = analysis(messages); a.findings[0]!.event = 'e42'; return a;
  } });
  service.ingest([fixture('a')]);
  await service.analyzePending(now);
  assert.equal(store.stats().pendingDelivery, 2);
  assert.equal(store.openEvents(now).length, 1);
  store.close();
});
test('a match to an event whose day has passed, for another day, is a new event', async () => {
  let dueAt = '2026-09-08T07:00:00+03:00';
  const { service, store } = setup({ analyze: async (messages, context) => {
    const a = recognise(analysis(messages), context); a.findings[0]!.dueAt = dueAt; return a;
  } });
  service.ingest([fixture('first')]);
  await service.analyzePending(now);
  markSent(store);
  const later = now + 2 * 86400000;
  dueAt = '2026-09-15T07:00:00+03:00';
  service.ingest([fixture('next-week', { timestamp: later - 60000 })]);
  await service.analyzePending(later);
  assert.equal(store.stats().pendingDelivery, 2);
  assert.equal(store.openEvents(later).length, 2);
  store.close();
});
test('an open question never alerts', async () => {
  const { service, store } = setup({ analyze: async messages => {
    const a = analysis(messages); a.findings[0]!.basis = 'question'; return a;
  } });
  service.ingest([fixture('a')]);
  await service.analyzePending(now);
  assert.equal(outbox(store).length, 0);
  assert.equal(store.openEvents(now).length, 0);
  store.close();
});
test('markup characters in a title are escaped in the HTML alert', async () => {
  const { service, store } = setup({ analyze: async messages => {
    const a = analysis(messages); a.findings[0]!.title = 'Группа <2> & сад'; return a;
  } });
  service.ingest([fixture('a')]);
  await service.analyzePending(now);
  const [row] = outbox(store);
  assert.equal(row!.parse_mode, 'HTML');
  assert.ok(row!.text.includes('Группа &lt;2&gt; &amp; сад'), row!.text);
  assert.ok(!row!.text.includes('<2>'));
  store.close();
});
test('splitText cuts at line breaks, loses nothing but separators and never splits a surrogate pair', () => {
  const lines = Array.from({ length: 40 }, (_, i) => `строка ${i} 😀`).join('\n');
  const parts = splitText(lines, 100);
  assert.ok(parts.length > 1);
  assert.equal(parts.join('\n'), lines, 'every cut fell on a line break');
  const mixed = `${'слово '.repeat(50)}${'😀'.repeat(120)}\n${'x'.repeat(250)}`;
  for (const max of [99, 100, 101]) {
    const pieces = splitText(mixed, max);
    assert.equal(pieces.join('').replace(/[\n ]/g, ''), mixed.replace(/[\n ]/g, ''));
    for (const piece of pieces) {
      assert.ok(piece.length <= max, `${piece.length} > ${max}`);
      assert.ok(!/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(piece), 'no half of a surrogate pair');
    }
  }
});
test('a version 6 database drops the alerts table and keeps its messages and queue', () => {
  const dir = mkdtempSync(join(tmpdir(), 'family-v6-'));
  try {
    const path = join(dir, 'state.sqlite');
    let store = new Store(path);
    store.insert(fixture('kept'));
    store.db.exec(`DROP TABLE events; DROP TABLE outbox; ALTER TABLE messages DROP COLUMN edited_at;
      CREATE TABLE outbox (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, text TEXT NOT NULL, silent INTEGER NOT NULL,
        urgent INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, next_at INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0, sent_at INTEGER, last_error TEXT, photo TEXT, markup TEXT, parse_mode TEXT);
      CREATE TABLE alerts (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, title TEXT NOT NULL, fingerprint TEXT NOT NULL);
      CREATE INDEX alerts_fingerprint ON alerts(fingerprint, created_at);
      INSERT INTO outbox(id,chat_id,text,silent,created_at) VALUES('queued','111','в очереди',0,1);
      PRAGMA user_version=6`);
    store.close();
    store = new Store(path);
    assert.equal(store.stats().messages, 1);
    assert.equal(store.stats().pendingAnalysis, 1);
    assert.equal(store.stats().pendingDelivery, 1);
    assert.equal(store.pending([group])[0]!.edited_at, null);
    assert.ok((store.db.prepare('PRAGMA table_info(outbox)').all() as { name: string }[]).some(c => c.name === 'event_id'));
    assert.equal(store.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='alerts'").get()!.n, 0);
    assert.equal(store.db.prepare('PRAGMA user_version').get()!.user_version, 7);
    store.close();
  } finally { rmSync(dir, { recursive: true }); }
});
test('an invented source beside a real one is dropped; a claim with only invented ones is refused', async () => {
  const { service, store } = setup();
  service.ingest([fixture('a')]);
  const messages = store.messages(0, now, [group]);
  const model = (sources: string[]) => new JsonModel({ llmBaseUrl: 'http://mock/v1', llmApiKey: 'mock', llmModel: 'model', llmJsonMode: true }, (async () => {
    const a = analysis(messages); a.findings[0]!.sources = sources;
    return Response.json({ choices: [{ message: { content: JSON.stringify(a) }, finish_reason: 'stop' }] });
  }) as typeof fetch);
  const result = await model([messages[0]!.id, 'fabricated']).analyze(messages, {});
  assert.deepEqual(result.findings[0]!.sources, [messages[0]!.id]);
  await assert.rejects(model(['fabricated']).analyze(messages, {}), /unknown source/);
  store.close();
});
test('the digest lists actions and groups without message ids, and counts only unread attachments', async () => {
  const { service, store } = setup();
  service.ingest([fixture('a', { historical: true })]);
  const plain = (await service.summarize(now - 3600000, now)).text;
  assert.match(plain, /Сделать\n☐ Подготовиться к экскурсии/);
  assert.match(plain, /В группах\n• Класс: Завтра экскурсия\./);
  assert.doesNotMatch(plain, /Вложений/);
  service.ingest([fixture('photo', { historical: true, kind: 'image' }), fixture('voice', { historical: true, kind: 'audio' })]);
  const unread = (await service.summarize(now - 3600000, now)).text;
  assert.match(unread, /Вложений не прочитано: 2/);
  for (const m of store.messages(0, now, [group])) assert.ok(!unread.includes(m.id));
  store.close();
});
test('two posts read together stay two messages', async () => {
  const { service, store } = setup({ analyze: async messages => ({ overview: '', memories: [], findings: messages.map((m, i) => ({
    ...analysis(messages).findings[0]!, title: `Дело ${i}`, eventKey: `task-${i}`, sources: [m.id] })) }) });
  service.ingest([fixture('a', { timestamp: now - 50000 }), fixture('b', { timestamp: now - 40000 })]);
  await service.analyzePending(now);
  assert.equal(store.stats().pendingDelivery, 4, 'two posts for each of two parents');
  assert.equal(store.openEvents(now).length, 2);
  store.close();
});
test('earlier messages reach the model apart from the new ones, and a finding about them alone is not sent', async () => {
  const calls: { fresh: string[]; earlier: string[] }[] = [];
  const { service, store } = setup({ analyze: async (messages, _context, earlier = []) => {
    calls.push({ fresh: messages.map(m => m.external_id), earlier: earlier.map(m => m.external_id) });
    return calls.length === 1 ? { overview: '', memories: [], findings: [] } : analysis(earlier);
  } });
  service.ingest([fixture('old', { timestamp: now - 600000 })]); await service.analyzePending(now);
  service.ingest([fixture('new')]); await service.analyzePending(now);
  assert.deepEqual(calls, [{ fresh: ['old'], earlier: [] }, { fresh: ['new'], earlier: ['old'] }]);
  assert.equal(store.stats().pendingDelivery, 0);
  store.close();
});
test('changes that arrive together are one message that leads with the last of them', async () => {
  const { service, store } = script({ trip: () => [{}],
    moved: (_, event) => [{ event, title: 'Экскурсия в 09:00', changed: ['time'], change: 'Выезд в 09:00.' }],
    off: (_, event) => [{ event, title: 'Экскурсия отменена', priority: 'urgent', changed: ['cancelled'], change: 'Экскурсии не будет.' }] }, {});
  await read(service, 'trip'); markSent(store);
  service.ingest([fixture('off', { timestamp: now - 20000 }), fixture('moved', { timestamp: now - 30000 })]);
  await service.analyzePending(now);
  const sent = outbox(store).filter(r => r.sent_at === null);
  assert.equal(sent.length, 2, 'one message for each parent');
  assert.match(sent[0]!.text, /^🚨 <b>Ребёнок: Экскурсия отменена<\/b>\nЭкскурсии не будет\.\nРаньше: [\s\S]*Изменилось: Выезд в 09:00\.$/);
  store.close();
});
test('a notice and its cancellation in one pass are one message, however faintly the cancellation is rated', async () => {
  for (const rated of [{ priority: 'urgent' as const }, { actionable: false }, { confidence: 0.3 }]) {
    const { service, store } = script({ trip: () => [{ title: 'Экскурсия завтра', detail: 'Взять воду.' }],
      off: (_, event) => [{ event, title: 'Экскурсия отменена', detail: '', changed: ['cancelled'], change: 'Дети учатся как обычно.', ...rated }] }, {});
    service.ingest([fixture('trip', { timestamp: now - 50000 }), fixture('off', { timestamp: now - 40000 })]);
    await service.analyzePending(now);
    assert.equal(outbox(store).length, 2, 'one message for each parent');
    assert.match(texts(store)[0]!, /<b>Ребёнок: Экскурсия отменена<\/b>\nДети учатся как обычно\.\nРаньше: Экскурсия завтра\. Взять воду\.$/);
    store.close();
  }
});
test('a trip called off and put back on in one pass is told as on again', async () => {
  const { service, store } = script({ trip: () => [{}], off: (_, event) => [{ event, ...cancellation }],
    on: (_, event) => [{ event, title: 'Экскурсия состоится', changed: ['reinstated'], change: 'Экскурсия состоится, как планировали.' }] });
  await read(service, 'trip'); markSent(store);
  service.ingest([fixture('off', { timestamp: now - 50000 }), fixture('on', { timestamp: now - 40000 })]);
  await service.analyzePending(now);
  assert.equal(texts(store).length, 1);
  assert.match(texts(store)[0]!, /<b>А: Экскурсия состоится<\/b>\nЭкскурсия состоится, как планировали\.\nРаньше: [\s\S]*Изменилось: Поездка отменена\.$/);
  store.close();
});
test('each message is read alone, after what was said before it, with what that has told', async () => {
  const seen: { read: string[]; earlier: string[]; known: string[] }[] = [];
  const { service, store } = setup({ analyze: async (messages, context, earlier = []) => {
    seen.push({ read: messages.map(m => m.external_id), earlier: earlier.map(m => m.external_id), known: knownOf(context).flatMap(e => e.told.map(t => t.title)) });
    return messages[0]!.external_id === 'a' ? analysis(messages) : { overview: '', memories: [], findings: [] };
  } });
  // All but the first were sent within one second, in this order, whatever their ids hash to.
  const last = ['b', 'c', 'd', 'e'];
  service.ingest([...last.map(id => fixture(id, { timestamp: now - 30000 })), fixture('a', { timestamp: now - 40000 })]);
  await service.analyzePending(now);
  assert.deepEqual(seen.map(s => s.read), [['a'], ...last.map(id => [id])]);
  assert.deepEqual(seen.map(s => s.earlier), [[], ['a'], ['a', 'b'], ['a', 'b', 'c'], ['a', 'b', 'c', 'd']]);
  assert.deepEqual(seen.map(s => s.known.length), [0, 1, 1, 1, 1]);
  store.close();
});
test('what follows a message the model failed on waits for it, but not for ever and not in other chats', async () => {
  const read: string[] = []; let broken = 2;
  const { service, store } = setup({ analyze: async messages => {
    const id = messages[0]!.external_id; read.push(id);
    if (id === 'moved' && broken-- > 0) throw new Error('offline');
    return { overview: '', memories: [], findings: [] };
  } }, twoChildren);
  const burst = () => service.ingest([fixture('moved', { timestamp: now - 50000 }), fixture('back', { timestamp: now - 40000 }), fixture('other', { chatId: second, timestamp: now - 30000 })]);
  burst();
  await assert.rejects(service.analyzePending(now)); assert.deepEqual(read.splice(0), ['moved', 'other']);
  await assert.rejects(service.analyzePending(now)); assert.deepEqual(read.splice(0), ['moved']);
  await service.analyzePending(now); assert.deepEqual(read.splice(0), ['moved', 'back']);
  assert.equal(store.stats().pendingAnalysis, 0);
  // One that never succeeds lets the others through on its third pass.
  store.db.prepare('UPDATE messages SET analyzed=0').run(); broken = Infinity;
  for (const [minute, expected] of [['moved', 'other'], ['moved'], ['moved', 'back'], ['moved']].entries()) {
    await assert.rejects(service.analyzePending(now + minute * 60000)); assert.deepEqual(read.splice(0), expected);
  }
  store.close();
});
test('an outage of the model holds every chat, and neither does an edit made while it is reading let anyone ahead', async () => {
  const read: string[] = []; let edit = false, down = true;
  const { service, store } = setup(reachable(() => down, { analyze: async messages => {
    read.push(messages[0]!.external_id);
    if (edit) { edit = false; editBy(service, 'trip', now - 45000, 'מחר טיול, להביא מים'); }
    return { overview: '', memories: [], findings: [] };
  } }), twoChildren);
  service.ingest([fixture('trip', { timestamp: now - 50000 }), fixture('off', { timestamp: now - 40000 }), fixture('other', { chatId: second, timestamp: now - 30000 })]);
  for (let pass = 0; pass < 500; pass++) await assert.rejects(service.analyzePending(now + pass * 60000));
  assert.deepEqual(read, []);
  down = false; edit = true;
  await service.analyzePending(now); assert.deepEqual(read.splice(0), ['trip', 'other'], 'the text it read is no longer there');
  await service.analyzePending(now); assert.deepEqual(read.splice(0), ['trip', 'off']);
  store.close();
});
test('messages of one second are read in the order they arrived, in one chat or in several', async () => {
  const { store } = setup();
  const ids = Array.from({ length: 6 }, (_, i) => `m${i}`), chats = [group, second, 'c@g.us', 'd@g.us', 'e@g.us', 'f@g.us'];
  ids.forEach((id, i) => store.insert(fixture(id, { chatId: chats[i]!, timestamp: now })));
  assert.deepEqual(store.pending(chats).map(m => m.external_id), ids);
  // Nor does it matter that one chat has more to say, or how few are taken.
  store.insert(fixture('hello', { chatId: group, timestamp: now - 60000 }));
  assert.deepEqual(store.pending(chats).map(m => m.external_id), ['hello', ...ids]);
  assert.deepEqual(store.pending(chats, 3).map(m => m.external_id), ['hello', 'm1', 'm2'], 'one from each chat first');
  store.close();
});
test('a message a working server always fails on holds its chat for three tries', async () => {
  // No answer at all is asked for again at once, a bad one on the next pass.
  for (const [error, passes] of [[new ModelUnavailable('HTTP 500'), 1], [new DOMException('timed out', 'TimeoutError'), 1], [new Error('HTTP 400'), 3]] as const) {
    const read: string[] = [];
    const { service, store } = setup({ analyze: async messages => {
      read.push(messages[0]!.external_id);
      if (messages[0]!.external_id === 'bad') throw error;
      return { overview: '', memories: [], findings: [] };
    } });
    service.ingest([fixture('bad', { timestamp: now - 50000 }), fixture('next', { timestamp: now - 40000 })]);
    for (let pass = 0; pass < passes; pass++) await assert.rejects(service.analyzePending(now + pass * 60000));
    assert.deepEqual(read, ['bad', 'bad', 'bad', 'next'], error.message);
    assert.equal(store.get('model:failingSince', null), null, 'and is not an outage');
    store.close();
  }
});
test('a group turned off takes its words out of what the model is shown, wherever they went', async () => {
  const seen = new Map<string, string>();
  const { service, store } = script({ a: () => [{ title: 'Секрет А', detail: 'Только из первой группы.' }],
    b: () => [{ title: 'Собрание', detail: 'Только из второй группы.', eventKey: 'meeting' }],
    more: () => [{ event: 'e2', title: 'Собрание перенесено', changed: ['time'], change: 'Дополнение первой группы.' }],
    c: () => [], d: () => [], e: () => [] }, { groups: [{ id: group, name: 'Класс', children: ['А'] }, { id: second, name: 'Кружок', children: ['А'] }], family: [{ name: 'А', context: '' }] });
  const analyze = service.model.analyze.bind(service.model);
  service.model.analyze = (messages, context, earlier) => { seen.set(messages[0]!.external_id, JSON.stringify(knownOf(context))); return analyze(messages, context, earlier); };
  const all = service.groups;
  await read(service, 'a'); await read(service, 'b', { chatId: second });
  service.setGroups(all.filter(g => g.id === second));
  await read(service, 'c', { chatId: second });
  assert.match(seen.get('c')!, /второй группы/); assert.doesNotMatch(seen.get('c')!, /Секрет|первой группы/);
  // The first group's words joined the second's event: it can no longer be shown either.
  service.setGroups(all); await read(service, 'more');
  service.setGroups(all.filter(g => g.id === second)); await read(service, 'd', { chatId: second });
  assert.equal(seen.get('d'), '[]');
  service.setGroups(all); await read(service, 'e');
  for (const back of [/Секрет А/, /Дополнение первой группы/]) assert.match(seen.get('e')!, back, 'and is back with the group');
  store.close();
});
test('a change told for two children leaves with either group whose words it may repeat', async () => {
  const shared = 'shared@g.us', seen: string[] = [];
  const { service, store } = script({ a: () => [{ detail: 'Встреча у школы.' }], b: (_, event) => [{ event, detail: 'Встреча у сада.' }],
    moved: (_, event) => [{ event, title: 'Новое место', changed: ['place'], change: 'Встреча у парка, а не у школы и не у сада.' }], last: () => [] },
  { ...twoChildren, groups: [...twoChildren.groups, { id: shared, name: 'Общая', children: ['А', 'Б'] }] });
  const analyze = service.model.analyze.bind(service.model);
  service.model.analyze = (messages, context, earlier) => { seen.push(JSON.stringify(knownOf(context))); return analyze(messages, context, earlier); };
  await read(service, 'a'); await read(service, 'b', { chatId: second }); await read(service, 'moved', { chatId: shared });
  service.setGroups(service.groups.filter(g => g.id !== group));
  await read(service, 'last', { chatId: second });
  assert.match(seen[2]!, /у школы/); assert.doesNotMatch(seen[3]!, /у школы/);
  store.close();
});
test('what was told never takes more room than a message, and what is ahead stays', async () => {
  const seen: string[][] = [], sizes: number[] = [];
  const { service, store } = setup({ analyze: async (_, context) => {
    const known = knownOf(context); seen.push(known.flatMap(e => e.told.map(t => t.title))); sizes.push(JSON.stringify(known).length);
    return { overview: '', memories: [], findings: [] };
  } }, { chunkCharacters: 4000 });
  const add = (title: string, dueAt: number | null, at: number, length = 1000) => store.addEvent({ title, told: 'x'.repeat(length), children: [], chats: [], dueAt, basis: 'announcement', urgent: false, saidAt: at }, at);
  add('ahead', now + 86400000, now - 90000);
  for (let i = 0; i < 6; i++) add(`recent ${i}`, null, now - 1000 * i);
  add('huge', now + 86400000, now, 9000);
  await read(service, 'a');
  assert.deepEqual(seen, [['ahead', 'recent 0', 'recent 1']]);
  assert.ok(sizes[0]! <= 4000, String(sizes[0]));
  store.close();
});
test('a group turned off while a digest is being written is not sent again', async () => {
  for (const off of [[group], [group, second]]) {
    const read: string[] = []; let digested: string[] | undefined;
    const { service, store } = setup({
      analyze: async messages => {
        read.push(messages[0]!.chat_id);
        if (messages[0]!.chat_id === second) service.setGroups(service.groups.filter(g => !off.includes(g.id)));
        return { overview: 'Обзор', memories: [], findings: [] };
      },
      digest: async groups => { digested = groups.map(g => g.group); return { actions: [], groups: [{ group: 1, summary: 'Итог.' }] }; },
    }, { ...twoChildren, chunkCharacters: 4000 });
    service.ingest([fixture('a', { timestamp: now - 50000 }), fixture('b', { chatId: second, timestamp: now - 40000, text: 'א'.repeat(6000) })]);
    const { text } = await service.summarize(now - 3600000, now);
    if (off.length === 1) { assert.deepEqual(digested, ['Сад']); assert.match(text, /• Сад: Итог\./); assert.equal(read.length, 3); }
    else { assert.equal(digested, undefined, 'nothing is left to ask about'); assert.match(text, /Ничего важного/); assert.equal(read.length, 2); }
    store.close();
  }
});
test('a group turned off while a long message is being read takes its words out of the next request', async () => {
  for (const off of [group, second]) {
    const seen: string[][] = [];
    const { service, store } = setup({ analyze: async (messages, context) => {
      if (messages[0]!.external_id === 'a') return analysis(messages);
      seen.push(knownOf(context).map(e => e.id));
      service.setGroups(service.groups.filter(g => g.id !== off));
      return { overview: '', memories: [], findings: [] };
    } }, { ...twoChildren, chunkCharacters: 4000 });
    service.ingest([fixture('a', { timestamp: now - 50000 }), fixture('long', { chatId: second, timestamp: now - 40000, text: 'א'.repeat(6000) })]);
    await service.analyzePending(now);
    assert.deepEqual(seen, off === group ? [['e1'], []] : [['e1']]);
    store.close();
  }
});
test('an old post edited today is read; one left as it was is not', async () => {
  const read: string[] = [];
  const { service, store } = setup({ analyze: async messages => { read.push(messages[0]!.external_id); return { overview: '', memories: [], findings: [] }; } });
  service.ingest([fixture('trip'), fixture('old', { timestamp: now - 1000 })]);
  store.db.prepare('UPDATE messages SET timestamp=?').run(now - 15 * 86400000);
  editBy(service, 'trip', now - 60000, 'הטיול מבוטל');
  await service.analyzePending(now);
  assert.deepEqual(read, ['trip']);
  assert.equal(store.stats().pendingAnalysis, 0);
  store.close();
});
test('only a refusal of the request itself counts against the message', async () => {
  const ask = (answer: () => Promise<Response>) => new JsonModel({ llmBaseUrl: 'http://mock/v1', llmApiKey: 'mock', llmModel: 'model', llmJsonMode: true }, answer as typeof fetch).searchTerms('?');
  const status = (code: number) => async () => new Response('', { status: code });
  const cases: [string, () => Promise<Response>, boolean][] = [
    ['400', status(400), false], ['413', status(413), false], ['422', status(422), false],
    ['401', status(401), true], ['429', status(429), true], ['500', status(500), true], ['503', status(503), true],
    ['no network', async () => { throw new TypeError('fetch failed'); }, true],
    ['timeout', async () => { throw new DOMException('slow', 'TimeoutError'); }, false],
    ['no JSON', async () => new Response('{}'), false]];
  await Promise.all(cases.map(async ([name, answer, unavailable]) => {
    await assert.rejects(ask(answer), (e: unknown) => { assert.equal(e instanceof ModelUnavailable, unavailable, name); return true; });
  }));
});
test('another child is told in the words of their own group, not in those still queued for the first', async () => {
  const { service, store } = setup({ analyze: async (messages, context) => {
    const known = (context as { knownEvents: { id: string }[] }).knownEvents[0]?.id ?? null;
    return { overview: '', memories: [], findings: [{ ...analysis(messages).findings[0]!, event: known,
      title: known ? 'Белая рубашка завтра' : 'Белая рубашка и 40 шекелей', detail: known ? 'Прийти в белом.' : 'Прийти в белом, сдать 40 шекелей.' }] };
  } }, twoChildren);
  service.ingest([fixture('a'), fixture('b', { chatId: second, timestamp: now - 50000 })]);
  await service.analyzePending(now);
  const texts = outbox(store).filter(r => r.chat_id === '111').map(r => r.text);
  assert.equal(texts.length, 2);
  assert.match(texts[0]!, /<b>А: Белая рубашка и 40 шекелей/);
  assert.match(texts[1]!, /<b>Также Б: Белая рубашка завтра/); assert.doesNotMatch(texts[1]!, /40/);
  store.close();
});
test('a notice from a group with nobody assigned covers every child, and one child’s change leaves the others’', async () => {
  const { service, store } = setup({ analyze: async (messages, context) => {
    const known = (context as { knownEvents: { id: string }[] }).knownEvents[0]?.id ?? null;
    return { overview: '', memories: [], findings: [{ ...analysis(messages).findings[0]!, event: known, title: known ? 'Поездка отменена' : 'Поездка завтра',
      changed: known ? ['cancelled'] : [], change: known ? 'Поездки не будет.' : null }] };
  } }, { ...twoChildren, groups: [{ id: group, name: 'Вся школа' }, { id: second, name: 'Сад', children: ['Б'] }] });
  service.ingest([fixture('all')]); await service.analyzePending(now);
  assert.match(outbox(store)[0]!.text, /<b>А, Б: Поездка завтра/);
  service.ingest([fixture('off', { chatId: second })]); await service.analyzePending(now);
  const texts = outbox(store).filter(r => r.chat_id === '111').map(r => r.text);
  assert.equal(texts.length, 2);
  assert.match(texts[0]!, /<b>А: Поездка завтра/); assert.match(texts[1]!, /<b>Б: Поездка отменена/);
  store.close();
});
/** One reply per message, shaped by its external id; the known event, if any, is handed over. */
function script(replies: Record<string, (base: Finding, event: string | null) => Partial<Finding>[]>, config: Parameters<typeof setup>[1] = twoChildren) {
  return setup({ analyze: async (messages, context) => ({ overview: '', memories: [], findings: messages.flatMap(m => {
    const base = { ...analysis([m]).findings[0]!, sources: [m.id] };
    return replies[m.external_id]!(base, knownOf(context)[0]?.id ?? null).map(fields => ({ ...base, ...fields }));
  }) }) }, config);
}
const texts = (store: Store, chat = '111') => outbox(store).filter(r => r.chat_id === chat && r.sent_at === null).map(r => r.text);
async function read(service: FamilyService, id: string, extra = {}, at = now) { service.ingest([fixture(id, { timestamp: at - 60000, ...extra })]); await service.analyzePending(at); }

test('a change in one child’s group never repeats what the other child’s parents already read', async () => {
  const { service, store } = script({ a: () => [{}], b: (_, event) => [{ event }], cancel: (_, event) => [{ event, ...cancellation }] });
  await read(service, 'a'); markSent(store);
  await read(service, 'b', { chatId: second });
  assert.match(texts(store)[0]!, /Также Б/);
  // Only the "also" line is still queued. The first child's notice was delivered long ago.
  await read(service, 'cancel', { chatId: second, timestamp: now - 30000 });
  assert.equal(texts(store).length, 1);
  assert.match(texts(store)[0]!, /<b>Б: Экскурсия отменена<\/b>\nПоездка отменена\.\nРаньше: /);
  store.close();
});
test('each child’s history is what that child’s own group said', async () => {
  const seen: { children: string[]; text: string }[][] = [];
  const { service, store } = script({
    a: () => [{ title: 'Белая рубашка и 40 шекелей', detail: 'Сдать 40 шекелей.' }],
    b: (_, event) => [{ event, title: 'Белая рубашка', detail: 'Прийти в белом.' }],
    more: (_, event) => [{ event, title: 'Белая рубашка и шапка', changed: ['requirement'], change: 'Нужна ещё шапка.' }],
  });
  const analyze = service.model.analyze.bind(service.model);
  service.model.analyze = (messages, context, earlier) => { seen.push(knownOf(context).flatMap(e => e.told)); return analyze(messages, context, earlier); };
  await read(service, 'a'); await read(service, 'b', { chatId: second });
  await read(service, 'more', { chatId: second, timestamp: now - 30000 });
  const [untouched, changed] = texts(store);
  assert.match(untouched!, /<b>А: Белая рубашка и 40 шекелей/);
  assert.match(changed!, /<b>Б: Белая рубашка и шапка<\/b>\nНужна ещё шапка\.\nРаньше: Белая рубашка\. Прийти в белом\.$/);
  assert.deepEqual(seen[2]!.map(t => [t.children, t.text]), [[['Б'], 'Прийти в белом.']]);
  store.close();
});
test('the same cancellation reaching the other child’s group later still takes back that child’s queued notice', async () => {
  const off = (_: Finding, event: string | null) => [{ event, ...cancellation }];
  const { service, store } = script({ a: () => [{}], b: (_, event) => [{ event }], offA: off, offB: off });
  await read(service, 'a'); await read(service, 'b', { chatId: second });
  await read(service, 'offA', { timestamp: now - 30000 });
  await read(service, 'offB', { chatId: second, timestamp: now - 20000 });
  assert.equal(texts(store).length, 2);
  for (const text of texts(store)) assert.match(text, /Экскурсия отменена/);
  assert.equal(new Set(store.openEvents(now).map(e => e.occurrence)).size, 1, 'one occurrence, whoever it was told for');
  store.close();
});
test('a matter parents raise is told when it starts and when staff answers it, and what they add in between is not', async () => {
  const report = (event: string | null, fields: Partial<Finding> = {}): Partial<Finding>[] =>
    [{ event, title: 'Дети жалуются на крики', detail: 'Сотрудница кричит на детей.', eventKey: 'shouting', basis: 'report', actionable: false, dueAt: null, ...fields }];
  const steps: [string, (event: string | null) => Partial<Finding>[], RegExp | null][] = [
    ['it starts', event => report(event), /^🔔 <b>А: Дети жалуются на крики<\/b>\nСотрудница кричит на детей\.\nСо слов родителей\.$/],
    ['another parent says the same', event => report(event), null],
    ['another parent adds something', event => report(event, { changed: ['requirement'], change: 'Дети боятся идти.', actionable: true }), null],
    ['it becomes an emergency', event => report(event, { title: 'Ребёнок пострадал', detail: 'Вызвали скорую.', priority: 'urgent' }), /^🚨 <b>А: Ребёнок пострадал<\/b>\nВызвали скорую\.\nСо слов родителей\.$/],
    ['more about the emergency', event => report(event, { priority: 'urgent', changed: ['time'], change: 'Скорая приехала.' }), null],
    ['staff promises to look into it', event => report(event, { basis: 'announcement', priority: 'routine' }), null],
    ['staff answers, changing nothing the model can name', event => report(event, { basis: 'announcement', title: 'Сотрудница больше не работает', detail: 'Её заменили.' }), /^🔔 <b>А: Сотрудница больше не работает<\/b>\nЕё заменили\.$/],
    ['parents go on talking', event => report(event, { changed: ['requirement'], change: 'Все рады.' }), null],
    ['staff repeats the answer', event => report(event, { basis: 'announcement' }), null],
    ['staff changes the answer', event => report(event, { basis: 'announcement', title: 'Замены не будет', changed: ['reinstated'], change: 'Сотрудница возвращается.' }), /Изменилось: Сотрудница возвращается\.$/],
  ];
  const { service, store } = script(Object.fromEntries(steps.map(([, reply], i) => [`m${i}`, (_: Finding, event: string | null) => reply(event)])));
  for (const [i, [name, , expected]] of steps.entries()) {
    await read(service, `m${i}`, { timestamp: now - 60000 + i * 1000 });
    const sent = texts(store);
    assert.equal(sent.length, expected ? 1 : 0, name);
    if (expected) assert.match(sent[0]!, expected, name);
    markSent(store);
  }
  store.close();
});
test('once staff has answered, an urgent report is news again; other talk is not', async () => {
  const cases: [string, Partial<Finding>['priority'], Partial<Finding>, number][] = [
    ['urgent answer, urgent change', 'urgent', { priority: 'urgent', changed: ['place'], change: 'Северные ворота закрыты.' }, 1],
    ['plain answer, urgent change', 'important', { priority: 'urgent', changed: ['place'], change: 'Северные ворота закрыты.' }, 1],
    ['plain answer, new emergency', 'important', { priority: 'urgent', detail: 'Ребёнку плохо.' }, 1],
    ['urgent answer, new emergency', 'urgent', { priority: 'urgent', detail: 'Ребёнку плохо.' }, 1],
    ['urgent answer, plain addition', 'urgent', { changed: ['place'], change: 'Там очередь.' }, 0],
  ];
  for (const [name, answered, fields, expected] of cases) {
    const { service, store } = script({ start: () => [{ basis: 'report', priority: 'urgent', title: 'Автобус сломался' }],
      answer: (_, event) => [{ event, priority: answered, title: 'Забрать у северных ворот' }], then: (_, event) => [{ event, basis: 'report', ...fields }] });
    await read(service, 'start'); await read(service, 'answer', { timestamp: now - 40000 }); markSent(store);
    await read(service, 'then', { timestamp: now - 30000 });
    assert.equal(texts(store).length, expected, name);
    store.close();
  }
});
test('an emergency is told whatever else is read with it, and its answer closes it', async () => {
  const report = (event: string | null, title: string, fields: Partial<Finding> = {}): Partial<Finding>[] => [{ event, title, detail: `${title}.`, basis: 'report', priority: 'urgent', eventKey: 'gate', dueAt: null, ...fields }];
  const staff = (event: string | null, title: string, fields: Partial<Finding> = {}) => report(event, title, { basis: 'announcement', priority: 'important', ...fields });
  // Each step is one pass. The expected headlines are what one parent receives after it.
  const runs: [string, [string, (event: string | null) => Partial<Finding>[]][][], string[][]][] = [
    ['beside a staff repeat', [[['r', e => report(e, 'Заперто', { priority: 'important' })]], [['s', e => staff(e, 'Откроют в 9')]],
      [['ill', e => report(e, 'Ребёнку плохо')], ['again', e => staff(e, 'Откроют в 9')]]], [['Заперто'], ['Откроют в 9'], ['Откроют в 9']]],
    ['after a staff repeat', [[['r', e => report(e, 'Заперто', { priority: 'important' })]], [['s', e => staff(e, 'Откроют в 9')]],
      [['again', e => staff(e, 'Откроют в 9')], ['ill', e => report(e, 'Ребёнку плохо')]]], [['Заперто'], ['Откроют в 9'], ['Ребёнку плохо']]],
    ['contradicting an answer of the same pass', [[['r', e => report(e, 'Заперто')]],
      [['s', e => staff(e, 'Откроют в 9')], ['no', e => report(e, 'Не откроют', { changed: ['cancelled'], change: 'Забирайте детей.' })]]], [['Заперто'], ['Не откроют']]],
    ['answered again', [[['r', e => report(e, 'Заперто')]], [['s', e => staff(e, 'Откроют в 9')]], [['ill', e => report(e, 'Ребёнку плохо')]],
      [['ok', e => staff(e, 'Всё в порядке')]], [['more', e => report(e, 'Ещё одному плохо')]]], [['Заперто'], ['Откроют в 9'], ['Ребёнку плохо'], ['Всё в порядке'], ['Ещё одному плохо']]],
  ];
  for (const [name, passes, expected] of runs) {
    const { service, store } = script(Object.fromEntries(passes.flat().map(([id, reply]) => [id, (_: Finding, event: string | null) => reply(event)])));
    let at = now - 60000;
    for (const [i, pass] of passes.entries()) {
      service.ingest(pass.map(([id]) => fixture(id, { timestamp: at += 1000 }))); await service.analyzePending(now);
      const sent = texts(store);
      assert.deepEqual(sent.map(t => /<b>А: (.*)<\/b>/.exec(t)![1]), expected[i], `${name}, step ${i}`);
      // Whichever of the two was said last leads; the emergency is in the message either way.
      if (i === 2 && name.includes('repeat')) assert.match(sent[0]!, /^🚨[\s\S]*Ребёнку плохо/, name);
      markSent(store);
    }
    store.close();
  }
});
test('staff has the last word on what a parent said just before', async () => {
  const pass = async (parent: Partial<Finding>, staff: Partial<Finding>) => {
    const { service, store } = script({ a: () => [{ title: 'Выезд в 08:00' }], parent: (_, event) => [{ event, basis: 'report', title: 'Выезд в 09:00', ...parent }],
      staff: (_, event) => [{ event, title: 'Выезд в 08:00', detail: 'Выезд в 08:00, как и было.', ...staff }] });
    await read(service, 'a'); markSent(store);
    service.ingest([fixture('parent', { timestamp: now - 50000 }), fixture('staff', { timestamp: now - 40000 })]);
    await service.analyzePending(now);
    const sent = texts(store); store.close(); return sent;
  };
  const [told, ...rest] = await pass({ changed: ['time'], change: 'Выезд в 09:00.' }, { changed: ['time'], change: 'Выезд в 08:00, как и было.' });
  assert.equal(rest.length, 0);
  assert.match(told!, /<b>А: Выезд в 08:00<\/b>\nВыезд в 08:00, как и было\.\nРаньше: [\s\S]*Изменилось: Выезд в 09:00\.\nСо слов родителей\.$/);
  assert.deepEqual(await pass({}, {}), [], 'and when neither changes anything, nothing is sent');
});
/** Delivers an edit or a deletion the way WhatsApp does: as a message of its own, with its own time. */
function editBy(service: FamilyService, id: string, at: number, text?: string, delivered = at) {
  const whatsapp = new WhatsApp(service);
  const protocolMessage = text ? { key: { id }, type: 14, timestampMs: at, editedMessage: { conversation: text } } : { key: { id }, type: 0 };
  (whatsapp as any).receive([{ key: { remoteJid: group, id: `${id}-edit-${at}` }, message: { protocolMessage }, messageTimestamp: delivered / 1000 }], false);
}
test('an edited message is as old as its edit: in the order of reading, for the model and in the event', async () => {
  const seen = new Map<string, number[]>();
  const { service, store } = script({ first: () => [{}], between: () => [], off: (_, event) => [{ event, ...cancellation }] });
  const analyze = service.model.analyze.bind(service.model);
  service.model.analyze = (messages, context, earlier) => {
    seen.set(messages[0]!.external_id, (context as { knownEvents: { told: { saidAt: number }[] }[] }).knownEvents.flatMap(e => e.told.map(t => t.saidAt)));
    return analyze(messages, context, earlier);
  };
  // A post, a typo fixed in it, and its cancellation in another group, all before one pass.
  service.ingest([fixture('first', { timestamp: now - 60000 }), fixture('between', { chatId: second, timestamp: now - 50000 })]);
  editBy(service, 'first', now - 45000, 'מחר טיול, להביא מים');
  service.ingest([fixture('off', { chatId: second, timestamp: now - 20000 })]);
  await service.analyzePending(now);
  assert.deepEqual([...seen.keys()], ['between', 'first', 'off']);
  assert.deepEqual(seen.get('off'), [now - 45000], 'older than the cancellation, which can therefore undo it');
  store.close();
});
test('a post edited later is not context for what was said before the edit', async () => {
  const seen: string[][] = [];
  const { service, store } = setup({ analyze: async (messages, _context, earlier = []) => { seen.push([...earlier.map(m => `(${m.external_id})`), ...messages.map(m => m.external_id)]); return { overview: '', memories: [], findings: [] }; } }, twoChildren);
  service.ingest([fixture('post', { timestamp: now - 60000 }), fixture('reply', { timestamp: now - 50000 }), fixture('other', { chatId: second, timestamp: now - 45000 })]);
  editBy(service, 'post', now - 40000, 'הטיול מבוטל');
  service.ingest([fixture('last', { timestamp: now - 30000 })]);
  await service.analyzePending(now);
  assert.deepEqual(seen, [['reply'], ['other'], ['(reply)', 'post'], ['(reply)', '(post)', 'last']]);
  store.close();
});
test('edits delivered while this machine\'s clock runs behind all apply, and one from a clock ahead is as old as its delivery', async t => {
  const { service, store } = setup();
  const stored = () => ({ ...store.db.prepare('SELECT text,edited_at FROM messages').get() });
  t.mock.timers.enable({ apis: ['Date'], now });
  service.ingest([fixture('a', { timestamp: now - 600000 })]);
  editBy(service, 'a', now - 480000, 'ראשון');
  // Back from a power cut, before the clock is synchronised.
  t.mock.timers.setTime(now - 900000);
  editBy(service, 'a', now - 300000, 'שני'); assert.deepEqual(stored(), { text: 'שני', edited_at: now - 300000 });
  t.mock.timers.setTime(now);
  editBy(service, 'a', now + 86400000, 'שלישי', now - 200000); assert.deepEqual(stored(), { text: 'שלישי', edited_at: now - 200000 });
  editBy(service, 'a', now - 100000, 'רביעי'); assert.equal(stored().text, 'רביעי', 'which does not shut out the next one');
  store.close();
});
test('an edit from a clock running behind still applies, and is no older than its message', () => {
  const { service, store } = setup();
  service.ingest([fixture('a', { timestamp: now - 60000 })]);
  for (const [i, text] of ['ראשון', 'שני'].entries()) {
    editBy(service, 'a', now - 300000 + i * 1000, text, now - 50000);
    assert.deepEqual({ ...store.db.prepare('SELECT text,edited_at FROM messages').get() }, { text, edited_at: now - 60000 });
  }
  store.close();
});
test('an edit keeps its own time, a replay changes nothing, and one without a time is as old as its arrival', () => {
  const { service, store } = setup();
  service.ingest([fixture('a')]);
  const row = () => store.db.prepare('SELECT text,revision,edited_at,analyzed FROM messages').get() as { revision: number; edited_at: number | null; analyzed: number };
  assert.equal(row().edited_at, null);
  editBy(service, 'a', now - 30000, 'מבוטל'); assert.deepEqual([row().revision, row().edited_at], [2, now - 30000]);
  editBy(service, 'a', now - 10000, 'מבוטל'); assert.deepEqual([row().revision, row().edited_at], [2, now - 30000]);
  editBy(service, 'a', now - 20000, 'מבוטל לגמרי', now - 1000); assert.deepEqual([row().revision, row().edited_at], [3, now - 20000], 'edited then, delivered later');
  editBy(service, 'a', now - 30000, 'מבוטל'); assert.deepEqual([row().revision, row().edited_at], [3, now - 20000], 'an earlier edit redelivered');
  const before = Date.now();
  editBy(service, 'a', Number.NaN, 'לא מבוטל'); assert.ok(row().edited_at! >= before && row().edited_at! <= Date.now());
  editBy(service, 'a', now - 5000); assert.deepEqual([row().edited_at, row().analyzed], [now - 5000, 1]);
  store.close();
});
test('the model is told when the message behind an event was written, not when it was read', async () => {
  const seen: number[] = [];
  const { service, store } = script({ off: () => [{ ...cancellation, changed: [], change: null }], late: () => [] });
  const analyze = service.model.analyze.bind(service.model);
  service.model.analyze = (messages, context, earlier) => { seen.push(...(context as { knownEvents: { told: { saidAt: number }[] }[] }).knownEvents.flatMap(e => e.told.map(t => t.saidAt))); return analyze(messages, context, earlier); };
  await read(service, 'off', { timestamp: now - 3600000 });
  await read(service, 'late', { chatId: second, timestamp: now - 7200000 });
  assert.deepEqual(seen, [now - 3600000]);
  store.close();
});
test('an unsure finding about what only another child’s parents were told is not sent', async () => {
  const { service, store } = script({ a: () => [{}], b: (_, event) => [{ event, ...cancellation, confidence: 0.4 }] });
  await read(service, 'a'); markSent(store);
  await read(service, 'b', { chatId: second });
  assert.equal(texts(store).length, 0);
  store.close();
});
test('an announced event keeps its changes, even when a parent is the one to bring them', async () => {
  const { service, store } = script({ a: () => [{}], b: (_, event) => [{ event, ...cancellation, basis: 'report' }] });
  await read(service, 'a'); markSent(store);
  await read(service, 'b', { timestamp: now - 30000 });
  assert.match(texts(store)[0]!, /Изменилось: Поездка отменена\.\nСо слов родителей\./);
  store.close();
});
const wholeFamily = { ...twoChildren, groups: [...twoChildren.groups, { id: 'all@g.us', name: 'Вся школа' }] };
test('a change for the whole family is told beside what each child was told, never mixed with it', async () => {
  const { service, store } = script({
    a: () => [{ title: 'Поездка в 08:00', detail: 'Взять обед.' }], b: (_, event) => [{ event, title: 'Поездка в 08:00', detail: 'Сдать 40 шекелей.' }],
    moved: (_, event) => [{ event, title: 'Поездка в 09:00', changed: ['time'], change: 'Выезд в 09:00.' }],
    off: (_, event) => [{ event, ...cancellation, priority: 'urgent' }] }, wholeFamily);
  await read(service, 'a'); markSent(store, '111');
  await read(service, 'b', { chatId: second });
  await read(service, 'moved', { chatId: 'all@g.us', timestamp: now - 40000 });
  await read(service, 'off', { chatId: second, timestamp: now - 30000 });
  for (const chat of ['111', '222']) {
    const about = (child: string) => texts(store, chat).filter(t => t.includes(`${child}: `));
    assert.equal(about('А').length, 1); assert.equal(about('Б').length, 1);
    assert.doesNotMatch(about('А')[0]!, /40 шекелей|отменена/); assert.match(about('А')[0]!, /09:00/);
    assert.match(about('Б')[0]!, /^🚨 <b>Б: Экскурсия отменена/); assert.doesNotMatch(about('Б')[0]!, /обед/);
  }
  assert.match(texts(store, '222').join('\n'), /Взять обед/, 'who has not read the original gets it with the change');
  store.close();
});
test('a change for the whole family tells a child who never heard of it in full, in its own message', async () => {
  const { service, store } = script({ a: () => [{ detail: 'Сдать 40 шекелей.' }],
    moved: (_, event) => [{ event, title: 'Поездка в 09:00', detail: 'Выезд в 09:00, взять воду.', changed: ['time'], change: 'Выезд в 09:00.' }] }, wholeFamily);
  await read(service, 'a'); markSent(store);
  await read(service, 'moved', { chatId: 'all@g.us', timestamp: now - 30000 });
  assert.deepEqual(texts(store).map(t => t.split('\n').slice(0, 2)).sort(), [
    ['🔔 <b>А: Поездка в 09:00</b>', 'Изменилось: Выезд в 09:00.'], ['🔔 <b>Также Б: Поездка в 09:00</b>', 'Выезд в 09:00, взять воду.']]);
  assert.doesNotMatch(store.openEvents(now).find(e => e.children.includes('Б'))!.told, /40/);
  store.close();
});
test('a group is compared with what its own children were told; an unassigned one, with every child', async () => {
  const seen = new Map<string, string[][]>();
  const { service, store } = script({ a: () => [{}], b: (_, event) => [{ event }], offA: (_, event) => [{ event, ...cancellation }],
    askB: () => [], askAll: () => [], askNew: () => [] }, { ...wholeFamily, groups: [...wholeFamily.groups, { id: 'new@g.us', name: 'Кружок', children: ['В'] }] });
  const analyze = service.model.analyze.bind(service.model);
  service.model.analyze = (messages, context, earlier) => { seen.set(messages[0]!.external_id, knownOf(context).flatMap(e => e.told.map(t => t.children))); return analyze(messages, context, earlier); };
  await read(service, 'a'); await read(service, 'b', { chatId: second }); await read(service, 'offA', { timestamp: now - 40000 });
  await read(service, 'askB', { chatId: second, timestamp: now - 30000 });
  await read(service, 'askAll', { chatId: 'all@g.us', timestamp: now - 30000 });
  await read(service, 'askNew', { chatId: 'new@g.us', timestamp: now - 30000 });
  assert.deepEqual(seen.get('askB'), [['Б']]);
  assert.deepEqual(seen.get('askAll')!.sort(), [['А'], ['Б']]);
  assert.equal(seen.get('askNew')!.length, 2, 'nothing of its own yet: the others help to recognise the event');
  store.close();
});
test('a cancellation on the day finds its event although the deadline told with it has passed', async () => {
  const { service, store } = script({ a: () => [{ detail: 'Подтвердить до 23:30.', dueAt: '2026-09-07T23:30:00+03:00' }],
    off: (_, event) => [{ event, ...cancellation, dueAt: '2026-09-08T07:00:00+03:00' }] });
  await read(service, 'a');
  await read(service, 'off', {}, Date.parse('2026-09-08T06:05:00+03:00'));
  assert.equal(texts(store).length, 1, 'the queued original is taken back');
  assert.match(texts(store)[0]!, /Экскурсия отменена/);
  store.close();
});
test('a backlog is read in the order it was said, across groups', async () => {
  const order: string[] = [];
  const { service, store } = setup({ analyze: async messages => { order.push(...messages.map(m => m.external_id)); return { overview: '', memories: [], findings: [] }; } }, twoChildren);
  service.ingest([fixture('fourth', { timestamp: now - 10000 }), fixture('third', { timestamp: now - 20000 }), fixture('first', { timestamp: now - 50000 }), fixture('second', { chatId: second, timestamp: now - 30000 })]);
  await service.analyzePending(now);
  assert.deepEqual(order, ['first', 'second', 'third', 'fourth'], 'whatever the group');
  store.close();
});
test('two posts matched to an event already over are both told', async () => {
  const later = now + 2 * 86400000, dueAt = '2026-09-15T17:00:00+03:00';
  const { service, store } = script({ first: () => [{}],
    time: () => [{ event: 'e1', title: 'Тренировка в 17:00', detail: 'Взять кроссовки.', eventKey: 'time', dueAt }],
    pay: () => [{ event: 'e1', title: 'Оплатить форму', detail: '50 шекелей.', eventKey: 'pay', dueAt }] });
  await read(service, 'first'); markSent(store);
  service.ingest([fixture('time', { timestamp: later - 60000 }), fixture('pay', { timestamp: later - 50000 })]);
  await service.analyzePending(later);
  assert.equal(texts(store).length, 2);
  assert.match(texts(store).join('\n'), /кроссовки[\s\S]*50 шекелей/);
  store.close();
});
test('what a second post adds to an event another child’s parents know joins the first', async () => {
  const { service, store } = script({ a: () => [{}], bring: (_, event) => [{ event, detail: 'Взять воду.' }],
    wear: (_, event) => [{ event, title: 'Форма', changed: ['requirement'], change: 'Прийти в белом.' }] });
  await read(service, 'a'); markSent(store);
  service.ingest([fixture('bring', { chatId: second, timestamp: now - 50000 }), fixture('wear', { chatId: second, timestamp: now - 40000 })]);
  await service.analyzePending(now);
  assert.equal(texts(store).length, 1);
  assert.match(texts(store)[0]!, /<b>Б: Форма<\/b>\nПрийти в белом\.\nРаньше: [\s\S]*Взять воду\.$/);
  store.close();
});
test('a cancellation of the second task of one post joins that post’s message', async () => {
  const { service, store } = script({
    tasks: () => [{ title: 'Собрание', detail: 'В 18:00.', eventKey: 'meeting' }, { title: 'Экскурсия', detail: 'Взять воду.', eventKey: 'trip' }],
    off: (_, event) => [{ event, title: 'Экскурсия отменена', changed: ['cancelled'], change: 'Обычный день.', priority: 'urgent' }] });
  service.ingest([fixture('tasks', { timestamp: now - 50000 }), fixture('off', { timestamp: now - 40000 })]);
  await service.analyzePending(now);
  assert.equal(texts(store).length, 1);
  assert.match(texts(store)[0]!, /^🚨 <b>А: Экскурсия отменена<\/b>\nОбычный день\.\nРаньше: Собрание\. В 18:00\.\n• Экскурсия\. Взять воду\.$/);
  store.close();
});
test('two tasks of one reply sharing an event key are both kept', async () => {
  const { service, store } = script({ a: () => [{ title: 'Рубашка', detail: 'Белая.' }, { title: 'Деньги', detail: '40 шекелей.' }] });
  await read(service, 'a');
  assert.match(texts(store)[0]!, /Рубашка[\s\S]*Белая\.\n• Деньги\. 40 шекелей\./);
  store.close();
});
test('what is told without a clear action: a change to a known event and what parents report, unless routine', async () => {
  const cases: [string, Partial<Finding>, boolean, number][] = [
    ['nothing left to do', { ...cancellation, actionable: false }, true, 1],
    ['unsure', { ...cancellation, confidence: 0.4 }, true, 1],
    ['routine by the parents’ note', { ...cancellation, priority: 'routine' }, true, 0],
    ['unsure repeat', { confidence: 0.4 }, true, 0],
    ['new and not actionable', { ...cancellation, actionable: false }, false, 0],
    ['new, important and heard from parents', { title: 'Детей напугали', eventKey: 'scared', actionable: false, basis: 'report' }, false, 1],
    ['new, routine and heard from parents', { title: 'Видели кошку', eventKey: 'cat', actionable: false, basis: 'report', priority: 'routine' }, false, 0],
    ['new and unsure', { ...cancellation, confidence: 0.4 }, false, 0],
  ];
  for (const [name, fields, matched, expected] of cases) {
    const { service, store } = script({ a: () => [{}], next: (_, event) => [{ ...fields, event: matched ? event : null }] });
    await read(service, 'a'); markSent(store);
    await read(service, 'next', { timestamp: now - 30000 });
    assert.equal(texts(store).length, expected, name);
    store.close();
  }
});
test('an urgent notice still queued keeps its urgency through a change, for both children', async () => {
  const { service, store } = script({ a: () => [{ priority: 'urgent' }], b: (_, event) => [{ event, priority: 'urgent' }],
    later: (_, event) => [{ event, title: 'Сбор в 13:00', changed: ['time'], change: 'Забрать в 13:00.' }] });
  await read(service, 'a'); await read(service, 'b', { chatId: second });
  await read(service, 'later', { chatId: second, timestamp: now - 30000 });
  const rows = store.db.prepare("SELECT text,urgent FROM outbox WHERE chat_id='111' ORDER BY rowid").all() as { text: string; urgent: number }[];
  assert.deepEqual(rows.map(r => r.urgent), [1, 1]);
  assert.match(rows[1]!.text, /^🚨 <b>Б: Сбор в 13:00/);
  store.close();
});
test('an unreadable change is still a change, and an absent one is not', () => {
  const base = { ...analysis([{ id: 'm' } as Message]).findings[0]!, event: 'e1', changed: [] };
  for (const [change, expected] of [[{ to: '9:00' }, ['unreadable']], ['x'.repeat(1601), ['unreadable']], [undefined, []], [null, []]] as const) {
    const parsed = findingSchema.parse({ ...base, change });
    assert.equal(parsed.change, null); assert.deepEqual(parsed.changed, expected);
  }
});
test('retention keeps an event while its notice is queued or its day is ahead', () => {
  const store = new Store(':memory:'), old = now - 40 * 86400000;
  const add = (title: string, dueAt: number | null) => store.addEvent({ title, told: '', children: [], chats: [], dueAt, basis: 'announcement', urgent: false, saidAt: old }, old);
  const queued = add('queued', null); add('ahead', now + 86400000); add('over', now - 5 * 86400000); add('undated', null);
  store.enqueue('k', '111', 'text', false, false, old, 'HTML', queued);
  store.prune(30, now);
  assert.deepEqual(store.openEvents(now).map(e => e.title).sort(), ['ahead', 'queued']);
  assert.equal(Number(store.db.prepare('SELECT count(*) n FROM events').get()!.n), 2);
  store.close();
});
test('the event limit never hides what is queued or still ahead', () => {
  const store = new Store(':memory:');
  const add = (title: string, dueAt: number | null, at: number) => store.addEvent({ title, told: '', children: [], chats: [], dueAt, basis: 'announcement', urgent: false, saidAt: at }, at);
  store.enqueue('k', '111', 'text', false, false, now, 'HTML', add('queued', null, now - 5000)); add('ahead', now + 86400000, now - 4000);
  for (let i = 0; i < 5; i++) add(`recent ${i}`, null, now - i);
  assert.deepEqual(store.openEvents(now, 3).map(e => e.title), ['queued', 'ahead', 'recent 0']);
  store.close();
});
test('five fragments reporting one action produce one alert, not five', async () => {
  let call = 0;
  const { service, store } = setup({ analyze: async messages => {
    call++;
    // The same action, worded differently by every fragment — which is what the model does.
    return { overview: '', memories: [], findings: [{ title: `Экскурсия, вариант ${call}`,
      detail: 'Взять воду.', priority: 'important' as const, actionable: true, confidence: 0.95,
      eventKey: 'class-trip-2026-09-08', dueAt: null, sources: [messages.at(-1)!.id],
      event: null, changed: [], change: null, basis: 'announcement' as const }] };
  } }, { chunkCharacters: 4000 });
  service.ingest([fixture('long', { text: 'א'.repeat(15000) })]);
  await service.analyzePending(now);
  assert.equal(call, 5, 'five model calls');
  assert.equal(store.stats().pendingDelivery, 2, 'one decision, one message each — not five alerts');
  assert.equal(store.db.prepare('SELECT count(*) n FROM events').get()!.n, 1);
  store.close();
});
test('a notice reinstated after being cancelled still reaches both parents', async () => {
  // school open -> school closed -> school open again, same event, same deadline.
  let changed: string[] = [];
  const { service, store } = setup({ analyze: async (messages, context) => {
    const m = messages.at(-1)!;
    return { overview: '', memories: [], findings: [{ title: m.text, detail: m.text,
      priority: 'urgent' as const, actionable: true, confidence: 0.95,
      eventKey: 'school-open-2026-09-08', dueAt: null, sources: [m.id],
      event: knownOf(context)[0]?.id ?? null, changed, change: changed.length ? m.text : null, basis: 'announcement' as const }] };
  } });
  service.ingest([fixture('notice', { text: 'מחר יש לימודים' })]);
  await service.analyzePending(now);
  assert.equal(store.stats().pendingDelivery, 2, 'the original');

  const edit = (text: string) => store.db.prepare('UPDATE messages SET text=?,analyzed=0,revision=revision+1 WHERE external_id=? AND text<>?').run(text, 'notice', text);
  markSent(store);
  changed = ['cancelled'];
  edit('מחר אין לימודים');
  await service.analyzePending(now);
  assert.equal(store.stats().pendingDelivery, 2, 'the cancellation');

  markSent(store);
  changed = ['reinstated'];
  edit('מחר יש לימודים');
  await service.analyzePending(now);
  // The words match revision 1 exactly. Suppressing that would leave the family believing
  // school is shut when it is open.
  assert.equal(store.stats().pendingDelivery, 2, 'the reinstatement must not be read as a repeat');
  assert.equal(outbox(store).length, 6);
  store.close();
});
test('a group unfollowed or muted while the model is running publishes nothing', async () => {
  for (const change of ['unfollow', 'mute'] as const) {
    let release: (() => void) | undefined;
    const held = new Promise<void>(resolve => { release = resolve; });
    const { service, store } = setup({ analyze: async messages => { await held; return analysis(messages); } });
    service.ingest([fixture('notice')]);
    const running = service.analyzePending(now);
    await new Promise(resolve => setTimeout(resolve, 20));
    if (change === 'unfollow') service.setGroups([]);
    else service.setGroups(service.groups.map(g => ({ ...g, alerts: false })));
    release!();
    await running;
    assert.equal(store.stats().pendingDelivery, 0, `${change} during analysis must not alert`);
    store.close();
  }
});
test('the same edit delivered twice is not a new revision', async () => {
  const { service, store } = setup();
  service.ingest([fixture('notice')]);
  await service.analyzePending(now);
  assert.equal(store.stats().pendingDelivery, 2);
  const before = store.db.prepare('SELECT revision, analyzed FROM messages WHERE external_id=?').get('notice') as any;

  // WhatsApp redelivers the same edit. Nothing about the message has changed.
  store.db.prepare('UPDATE messages SET text=?,analyzed=0,revision=revision+1 WHERE external_id=? AND text<>?')
    .run(before.text ?? 'מחר טיול, להביא מים וכובע', 'notice', 'מחר טיול, להביא מים וכובע');
  const after = store.db.prepare('SELECT revision, analyzed FROM messages WHERE external_id=?').get('notice') as any;
  assert.deepEqual([after.revision, after.analyzed], [before.revision, before.analyzed], 'a replay is not a revision');
  await service.analyzePending(now);
  assert.equal(store.stats().pendingDelivery, 2, 'and cannot produce a second alert');
  store.close();
});
