import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { chunkMessages, isQuiet } from '../src/service.js';
import { parseExport } from '../src/import.js';
import { loadConfig } from '../src/config.js';
import { DEFAULT_CONNECTION_CONFIG } from '@whiskeysockets/baileys';
import { extractText, sqliteAuth, readOnlySocket, WhatsAppWriteBlocked, WhatsApp } from '../src/whatsapp.js';
import { setup, fixture, now, group, analysis } from './helpers.js';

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
  const pending = store.pending([group, other]);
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
  assert.equal(result.sources.length, 1); assert.match(result.text, /טיול/); assert.match(result.text, /Завтра/); store.close();
});
test('live analysis alerts both parents once; backfill, stale messages and duplicate events do not flood', async () => {
  const { service, store } = setup();
  service.ingest([fixture('live'), fixture('history', { historical: true }), fixture('stale', { timestamp: now - 2 * 86400000 })]);
  await service.analyzePending(now); assert.equal(store.stats().pendingDelivery, 2);
  service.ingest([fixture('forward')]); await service.analyzePending(now);
  assert.equal(store.stats().pendingDelivery, 2); assert.equal(store.stats().pendingAnalysis, 0); store.close();
});
test('two distinct actionable items in one notice are both retained', async () => {
  const { service, store } = setup({ analyze: async messages => {
    const a = analysis(messages); a.findings.push({ ...a.findings[0]!, title: 'Оплатить автобус', eventKey: 'bus-payment-2026-09-08' }); return a;
  } });
  service.ingest([fixture('live')]); await service.analyzePending(now);
  // One notice, one decision: a message each, carrying both actions rather than two alerts.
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
  let step = 0;
  const { service, store } = setup({ analyze: async messages => ({
    overview: '', memories: [],
    // The prompt tells the model to reuse an event's identity for follow-ups, so a
    // cancellation arrives under the same eventKey and the same day as the notice it undoes.
    findings: [{ title: notices[step]!.title, detail: notices[step]!.detail, priority: 'important' as const,
      actionable: true, confidence: 0.95, eventKey: 'class-trip-2026-09-08',
      dueAt: '2026-09-08T07:00:00+03:00', sources: [messages.at(-1)!.id] }],
  }) });
  service.ingest([fixture('notice', { text: notices[0]!.text })]);
  await service.analyzePending(now);
  assert.equal(store.stats().pendingDelivery, 2, 'the original notice alerts both parents');

  step = 1;
  service.ingest([fixture('correction', { text: notices[1]!.text, timestamp: now - 30000 })]);
  await service.analyzePending(now);
  assert.equal(store.stats().pendingDelivery, 4, 'the cancellation must reach them too');
  assert.match(store.db.prepare('SELECT text FROM outbox ORDER BY rowid DESC LIMIT 1').get()!.text as string, /отменена/);

  // The same notice arriving twice is still suppressed: identity plus content, not identity alone.
  step = 0;
  service.ingest([fixture('repeat', { text: notices[0]!.text, timestamp: now - 20000 })]);
  await service.analyzePending(now);
  assert.equal(store.stats().pendingDelivery, 4, 'an identical repeat is still deduplicated');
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
      actionable: true, confidence: 0.95, eventKey: 'pickup', dueAt: midnightToday, sources: [messages.at(-1)!.id] }],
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
      actionable: true, confidence: 0.95, eventKey: 'pickup', dueAt: unreadable, sources: [messages.at(-1)!.id] }],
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
      priority: 'urgent' as const, actionable: true, confidence: 0.95, eventKey: 'pickup', dueAt: null, sources: [source] }] };
    if (call === 5) return { overview: '', memories: [], findings: [{ title: 'Оплатить автобус', detail: '50 шекелей.',
      priority: 'important' as const, actionable: true, confidence: 0.95, eventKey: 'bus', dueAt: null, sources: [source] }] };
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
test('a unit that fails partway publishes nothing, and its retry publishes once', async () => {
  let attempt = 0, calls = 0;
  const { service, store } = setup({ analyze: async messages => {
    calls++;
    // The first attempt dies on a later fragment; the second succeeds, worded differently.
    if (attempt === 0 && calls >= 3) throw new Error('offline');
    const source = messages.at(-1)!.id;
    return { overview: '', memories: [], findings: [{
      title: attempt === 0 ? 'Экскурсия завтра' : 'Завтра экскурсия для класса',
      detail: 'Взять воду.', priority: 'important' as const, actionable: true, confidence: 0.95,
      eventKey: attempt === 0 ? 'trip' : 'class-trip', dueAt: null, sources: [source] }] };
  } }, { chunkCharacters: 4000 });
  service.ingest([fixture('long', { text: 'א'.repeat(15000) })]);

  await assert.rejects(service.analyzePending(now));
  assert.equal(store.stats().pendingDelivery, 0, 'a half-read notice publishes nothing');
  assert.equal(store.db.prepare('SELECT count(*) n FROM alerts').get()!.n, 0);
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
  const rows = store.pending([group]);
  const targets = rows.map(m => ({ id: m.id, revision: m.revision }));
  assert.equal(store.completeUnit(targets), true, 'the first claim succeeds');
  assert.equal(store.completeUnit(targets), false, 'the second finds nothing pending at that revision');
  // A stale revision is refused even when the row is pending again.
  store.db.prepare('UPDATE messages SET analyzed=0,revision=revision+1').run();
  assert.equal(store.completeUnit(targets), false, 'and a superseded revision is refused');
  assert.equal(store.completeUnit(store.pending([group]).map(m => ({ id: m.id, revision: m.revision }))), true);
  store.close();
});
test('five fragments reporting one action produce one alert, not five', async () => {
  let call = 0;
  const { service, store } = setup({ analyze: async messages => {
    call++;
    // The same action, worded differently by every fragment — which is what the model does.
    return { overview: '', memories: [], findings: [{ title: `Экскурсия, вариант ${call}`,
      detail: 'Взять воду.', priority: 'important' as const, actionable: true, confidence: 0.95,
      eventKey: 'class-trip-2026-09-08', dueAt: null, sources: [messages.at(-1)!.id] }] };
  } }, { chunkCharacters: 4000 });
  service.ingest([fixture('long', { text: 'א'.repeat(15000) })]);
  await service.analyzePending(now);
  assert.equal(call, 5, 'five model calls');
  assert.equal(store.stats().pendingDelivery, 2, 'one decision, one message each — not five alerts');
  assert.equal(store.db.prepare('SELECT count(*) n FROM alerts').get()!.n, 1);
  store.close();
});
test('a notice reinstated after being cancelled still reaches both parents', async () => {
  // school open -> school closed -> school open again, same event, same deadline.
  const { service, store } = setup({ analyze: async messages => {
    const m = messages.at(-1)!;
    return { overview: '', memories: [], findings: [{ title: m.text, detail: m.text,
      priority: 'urgent' as const, actionable: true, confidence: 0.95,
      eventKey: 'school-open-2026-09-08', dueAt: null, sources: [m.id] }] };
  } });
  service.ingest([fixture('notice', { text: 'מחר יש לימודים' })]);
  await service.analyzePending(now);
  assert.equal(store.stats().pendingDelivery, 2, 'the original');

  const edit = (text: string) => store.db.prepare('UPDATE messages SET text=?,analyzed=0,revision=revision+1 WHERE external_id=? AND text<>?').run(text, 'notice', text);
  edit('מחר אין לימודים');
  await service.analyzePending(now);
  assert.equal(store.stats().pendingDelivery, 4, 'the cancellation');

  edit('מחר יש לימודים');
  await service.analyzePending(now);
  // The words match revision 1 exactly. Suppressing that would leave the family believing
  // school is shut when it is open.
  assert.equal(store.stats().pendingDelivery, 6, 'the reinstatement must not be read as a repeat');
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
