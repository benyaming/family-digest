import makeWASocket, { BufferJSON, DEFAULT_CONNECTION_CONFIG, DisconnectReason, fetchLatestWaWebVersion, initAuthCreds, normalizeMessageContent, proto,
  type AuthenticationState, type SignalDataTypeMap, type WAMessage, type WAMessageKey, type WASocket } from '@whiskeysockets/baileys';
import pino from 'pino';
import type { Logger } from 'pino';
import type { Store } from './db.js';
import { lastHeard } from './outage.js';
import type { FamilyService } from './service.js';

// Transactional session storage: credentials and Signal keys survive container restarts.
export function sqliteAuth(store: Store) {
  store.db.exec('CREATE TABLE IF NOT EXISTS wa_auth (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const read = (key: string) => {
    const row = store.db.prepare('SELECT value FROM wa_auth WHERE key=?').get(key);
    return row ? JSON.parse(row.value as string, BufferJSON.reviver) : null;
  };
  const write = (key: string, value: unknown) => {
    if (value == null) store.db.prepare('DELETE FROM wa_auth WHERE key=?').run(key);
    else store.db.prepare('INSERT OR REPLACE INTO wa_auth VALUES(?,?)').run(key, JSON.stringify(value, BufferJSON.replacer));
  };
  const creds = read('creds') || initAuthCreds();
  const state: AuthenticationState = { creds, keys: {
    get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
      const result: { [id: string]: SignalDataTypeMap[T] } = {};
      for (const id of ids) {
        let value = read(`${type}:${id}`);
        if (type === 'app-state-sync-key' && value) value = proto.Message.AppStateSyncKeyData.fromObject(value);
        if (value) result[id] = value;
      }
      return result;
    },
    set: async (data) => {
      store.transaction(() => {
        for (const [category, entries] of Object.entries(data)) for (const [id, value] of Object.entries(entries || {})) write(`${category}:${id}`, value);
      });
    },
    // Lets Baileys find stored records it no longer holds in memory, so the message secrets of a
    // chat cleared or deleted on the phone are deleted here too.
    listIds: async function* <T extends keyof SignalDataTypeMap>(type: T) {
      const prefix = `${type}:`;
      // Collected before yielding, so a delete made while the caller iterates cannot disturb the scan.
      const rows = store.db.prepare("SELECT key FROM wa_auth WHERE substr(key, 1, ?) = ?").all(prefix.length, prefix) as { key: string }[];
      for (const { key } of rows) yield key.slice(prefix.length);
    },
  } };
  return { state, saveCreds: () => write('creds', creds) };
}

// Everything this app is permitted to do with the linked account. The socket exposes 170
// methods, 77 of which write to WhatsApp — sending, receipts, presence, group administration,
// profile and blocking. A deny-list would rot as Baileys grows, so nothing is reachable
// unless it is named here, and a blocked call throws instead of reaching WhatsApp.
const ALLOWED_SOCKET_ACCESS = new Set([
  'ev',                          // receive events
  'authState',                   // is this device registered
  'end',                         // close the connection locally
  'requestPairingCode',          // link this device
  'logout',                      // unlink this device, on explicit request
  'groupFetchAllParticipating',  // read group names
  // Fetches the account's own chat settings (archived, pinned, muted) and replays them as
  // events. Baileys already calls this itself on every connect; allowing it only lets the
  // app ask for a fresh snapshot. It is framed as an iq type="set" because that is how
  // WhatsApp's app-state protocol requests state — it changes nothing on the account.
  'resyncAppState',
  // Asks WhatsApp for older messages in one chat. It relays a protocol message to the
  // account's own JID (category 'peer') — it is never delivered to a conversation and no
  // other person can see it — but it is a send, so it is an explicit, documented exception
  // to the read-only rule rather than an oversight.
  'fetchMessageHistory',
]);
export class WhatsAppWriteBlocked extends Error {
  constructor(public method: string) { super(`Blocked WhatsApp write attempt: ${method}`); }
}
/** Wraps the socket so only reads survive; anything else throws when called. */
export function readOnlySocket<T extends object>(socket: T): T {
  // `ws` is the raw transport. Handing it back exposes send(), which speaks the protocol
  // directly and would walk straight past every rule above it, so only the one piece of
  // state this app actually reads is exposed.
  let connection: { readonly isOpen: boolean } | undefined;
  const view = (target: { ws?: { isOpen?: boolean } }) => (connection ??= { get isOpen() { return !!target.ws?.isOpen; } });
  const blocked = (property: string) => () => { throw new WhatsAppWriteBlocked(property); };
  const guard = (target: T, property: string | symbol, real: unknown) => {
    if (property === 'ws') return view(target as { ws?: { isOpen?: boolean } });
    if (typeof property === 'symbol' || ALLOWED_SOCKET_ACCESS.has(property)) return real;
    // Unknown data stays hidden; unknown behaviour fails loudly at the call, not on access,
    // so ordinary property probing (await checking .then, for one) still works.
    return typeof real === 'function' ? blocked(String(property)) : undefined;
  };
  return new Proxy(socket, {
    get(target, property, receiver) { return guard(target, property, Reflect.get(target, property, receiver)); },
    // Reading a descriptor is a second way to reach a property, and it hands back the
    // original function untouched. It has to answer exactly as the getter does.
    getOwnPropertyDescriptor(target, property) {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, property);
      // A non-configurable own property cannot be misreported without breaking a proxy
      // invariant; Baileys builds its socket from plain objects, so this does not arise.
      if (!descriptor || !descriptor.configurable || !('value' in descriptor)) return descriptor;
      return { ...descriptor, value: guard(target, property, descriptor.value) };
    },
    set(_target, property) { throw new WhatsAppWriteBlocked(`assignment to ${String(property)}`); },
    deleteProperty(_target, property) { throw new WhatsAppWriteBlocked(`deletion of ${String(property)}`); },
  });
}

export function extractText(content?: proto.IMessage | null): { text: string; kind: string } | undefined {
  const m = normalizeMessageContent(content);
  if (!m) return;
  if (m.conversation) return { text: m.conversation, kind: 'text' };
  if (m.extendedTextMessage?.text) return { text: m.extendedTextMessage.text, kind: 'text' };
  if (m.imageMessage) return { text: m.imageMessage.caption || '[Изображение: содержимое не распознано]', kind: 'image' };
  if (m.videoMessage) return { text: m.videoMessage.caption || '[Видео: содержимое не распознано]', kind: 'video' };
  if (m.documentMessage) return { text: `${m.documentMessage.caption || ''}\n[Документ: ${m.documentMessage.fileName || 'без имени'}; содержимое не прочитано]`.trim(), kind: 'document' };
  if (m.audioMessage) return { text: '[Голосовое сообщение: расшифровка пока не поддерживается]', kind: 'audio' };
  const poll = m.pollCreationMessage || m.pollCreationMessageV2 || m.pollCreationMessageV3;
  if (poll) return { text: `[Опрос] ${poll.name}\n${poll.options?.map(o => o.optionName).join('\n') || ''}`, kind: 'poll' };
  return; // Ignore reactions, stickers, receipts and protocol noise.
}

type WAVersion = [number, number, number];
const VERSION_TTL_MS = 6 * 3600000;
const higherVersion = (a: WAVersion, b: WAVersion): WAVersion => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]! ? a : b;
  return a;
};
const validVersion = (v: unknown): v is WAVersion => Array.isArray(v) && v.length === 3 && v.every(n => typeof n === 'number' && Number.isFinite(n) && n > 0);

export class WhatsApp {
  private socket?: WASocket;
  private timer?: NodeJS.Timeout;
  private stopping = false;
  private reconnects = 0;
  private attempt = 0;
  private qr?: { value: string; at: number };
  onConnected?: () => void;
  // Test seams.
  fetchVersion = (signal: AbortSignal) => fetchLatestWaWebVersion({ signal });
  createSocket = (config: Parameters<typeof makeWASocket>[0]) => makeWASocket(config);
  versionTimeoutMs = 5000;
  constructor(private service: FamilyService, private log: Logger = pino({ level: 'silent' })) {}
  // WhatsApp retires web client versions and then refuses the old one with a 405 before any QR
  // or login, which is how rc14's bundled version was refused from about 2026-12-01. The current
  // version is asked from web.whatsapp.com and briefly cached, with the last version a
  // connection opened with as the fallback. The store is read before the wait and not touched
  // after it unless the attempt is still current: a superseded or stopped attempt may outlive a
  // closed store.
  async resolveVersion(isCurrent: () => boolean = () => true): Promise<{ version: WAVersion; source: 'cached' | 'latest' | 'fallback' } | null> {
    const store = this.service.store;
    const cached = store.get<{ version: WAVersion; at: number } | null>('wa:version', null);
    if (cached && validVersion(cached.version) && Date.now() - cached.at < VERSION_TTL_MS) return { version: cached.version, source: 'cached' };
    const working = store.get<WAVersion | null>('wa:workingVersion', null);
    let result: { version?: unknown; isLatest?: boolean; error?: unknown };
    // A plain timer, not AbortSignal.timeout(): that one is unref'd and so does not bound the
    // wait on its own, and racing it also bounds a lookup that ignores the abort.
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { const error = new Error('version lookup timed out'); controller.abort(error); reject(error); }, this.versionTimeoutMs);
    });
    try { result = await Promise.race([this.fetchVersion(controller.signal), deadline]); }
    catch (error) { result = { isLatest: false, error }; }
    finally { clearTimeout(timer); }
    if (!isCurrent()) return null;
    if (result.isLatest === true && validVersion(result.version)) {
      store.set('wa:version', { version: result.version, at: Date.now() });
      return { version: result.version, source: 'latest' };
    }
    const error = result.error as { message?: unknown } | undefined;
    this.log.warn({ error: String(error?.message ?? error ?? 'unknown').slice(0, 200) }, 'WhatsApp web version lookup failed');
    const bundled = DEFAULT_CONNECTION_CONFIG.version as WAVersion;
    return { version: validVersion(working) ? higherVersion(working, bundled) : bundled, source: 'fallback' };
  }
  pairing() { return this.qr && Date.now() - this.qr.at < 60000 ? this.qr.value : null; }
  enabled() { return this.service.store.get('wa:enabled', false); }
  // Asking WhatsApp when the list is actually read: a group joined since linking would
  // otherwise stay invisible until the next reconnect.
  // Asking WhatsApp costs about a second and a half, which is far too slow to repeat on
  // every page flip. Serve the last answer unless it is stale or a refresh was asked for.
  async refreshGroups(force = false) {
    const cached = this.groups();
    const age = Date.now() - this.service.store.get<number>('wa:groupsAt', 0);
    if (!force && cached.length && age < 120000) return cached;
    if (!this.socket?.ws?.isOpen) return cached;
    try {
      const fetched = await this.socket.groupFetchAllParticipating();
      const list = Object.values(fetched).map(g => ({ id: g.id, name: g.subject?.trim() || '' }));
      this.service.store.set('wa:groups', list);
      this.service.store.set('wa:groupsAt', Date.now());
      this.service.store.set('wa:discoveryError', null);
      return list;
    } catch {
      this.service.store.set('wa:discoveryError', 'Group discovery failed; the last known list is shown');
      return cached;
    }
  }
  // A logged-out or replaced session never reconnects on its own, and its stored
  // credentials cannot be resumed: pairing again has to start from a clean slate. Any other
  // needs_attention code (a 500 parked by an older version) keeps them and just reconnects.
  static needsFreshSession(status: string, socketOpen: boolean) {
    const parked = status.startsWith('needs_attention');
    const wipe = status === `needs_attention:${DisconnectReason.loggedOut}` || status === `needs_attention:${DisconnectReason.connectionReplaced}`;
    return { reconnect: !socketOpen || parked, wipe };
  }
  // Onboarding is driven from Telegram, so linking must be startable without a restart.
  private async socketReady(timeout = 20000) {
    const deadline = Date.now() + timeout;
    const status = this.service.store.get<string>('wa:status', 'disabled');
    const { reconnect, wipe } = WhatsApp.needsFreshSession(status, !!this.socket?.ws?.isOpen);
    if (reconnect) {
      if (wipe) {
        this.stop();
        this.forgetSession();
      }
      this.stopping = false;
      this.service.store.set('wa:enabled', true);
      await this.connect();
    }
    while (Date.now() < deadline) {
      if (this.socket?.ws?.isOpen) return this.socket;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error('WhatsApp did not become ready');
  }
  async requestPairingCode(phone: string) {
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 9 || digits.length > 15) throw new Error('Invalid phone number');
    const socket = await this.socketReady();
    if (socket.authState.creds.registered) throw new Error('Already linked');
    return socket.requestPairingCode(digits);
  }
  async pairingQr(timeout = 20000) {
    await this.socketReady(timeout);
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const value = this.pairing();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    return null;
  }
  // Archive state and last-activity arrive with app-state sync. If the account was already
  // in sync when this app started listening, there are no patches to replay and the list
  // looks uniformly unarchived; asking for a full snapshot recovers it without re-pairing.
  async resyncChats() {
    const socket = await this.socketReady();
    // Two halves have to be true at once. Baileys only refetches patches newer than the
    // version it has stored, so the stored versions are dropped to force a full snapshot.
    // And an "initial" sync makes every archive update conditional on the chat arriving in
    // the same history batch (chat-utils getChatUpdateConditional) — which never happens
    // here, so those updates sit in the buffer forever. A normal sync has no such condition.
    this.service.store.db.prepare("DELETE FROM wa_auth WHERE key LIKE 'app-state-sync-version:%'").run();
    await socket.resyncAppState(['critical_block', 'critical_unblock_low', 'regular_high', 'regular_low', 'regular'], false);
    // The updates arrive through Baileys' event buffer just after the call returns, so the
    // count is read once it stops growing rather than immediately, when it is still stale.
    let seen = -1;
    for (let attempt = 0; attempt < 16; attempt++) {
      const known = Object.keys(this.chatMeta()).length;
      if (known === seen && known > 0) break;
      seen = known;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    this.service.store.set('wa:chatsSynced', true);
    return Object.keys(this.chatMeta()).length;
  }
  /** The next device linked here is a new one, and has missed what was said since this one was heard. */
  private forgetSession() {
    const { store } = this.service;
    store.set('wa:missedSince', lastHeard(store) ?? store.get('wa:missedSince', null));
    store.set('wa:lastConnected', '');
    store.db.exec('DELETE FROM wa_auth');
    store.set('wa:groups', []);
  }
  async unlink() {
    this.service.store.set('wa:enabled', false);
    try { await this.socket?.logout(); } catch { /* the link may already be gone; clear local state regardless */ }
    this.stop();
    this.forgetSession();
    this.service.store.set('wa:groupsAt', 0);
    this.service.store.set('wa:chatmeta', {});
    this.service.store.set('wa:chatsSynced', false);
    this.status('disabled');
    this.stopping = false;
  }
  groups() { return this.service.store.get<{ id: string; name: string }[]>('wa:groups', []); }
  chatMeta() { return this.service.store.get<Record<string, { a?: boolean; t?: number }>>('wa:chatmeta', {}); }
  archived() { return new Set(Object.entries(this.chatMeta()).filter(([, v]) => v.a).map(([id]) => id)); }
  activity() { return new Map(Object.entries(this.chatMeta()).filter(([, v]) => v.t).map(([id, v]) => [id, v.t!])); }
  // WhatsApp reports archive state and last activity through chat sync, not through group
  // metadata, so both are accumulated as they arrive. Unknown means "not archived, unranked".
  private noteChats(chats: { id?: string | null; archived?: boolean | null; conversationTimestamp?: unknown }[]) {
    if (!chats.length) return;
    const meta = this.chatMeta();
    let changed = false;
    for (const chat of chats) {
      if (!chat.id) continue;
      // Tracked per chat: a single earlier change used to make every later chat store an
      // empty entry, which then counted as "known" and was never filled in.
      let touched = false;
      const entry = meta[chat.id] ?? {};
      if (chat.archived !== undefined && chat.archived !== null && entry.a !== !!chat.archived) { entry.a = !!chat.archived; touched = true; }
      const raw = chat.conversationTimestamp as { toNumber?: () => number } | number | null | undefined;
      const seconds = typeof raw === 'object' && raw?.toNumber ? raw.toNumber() : Number(raw ?? 0);
      const at = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
      if (at && at !== entry.t) { entry.t = at; touched = true; }
      if (touched) { meta[chat.id] = entry; changed = true; }
    }
    if (changed) this.service.store.set('wa:chatmeta', meta);
  }
  stop() {
    this.stopping = true;
    this.attempt++;
    clearTimeout(this.timer);
    const socket = this.socket;
    // Disown it before closing. end() waits on the peer — up to the ws library's 30s backstop —
    // and emits its close afterwards, so no sleep can bound it. Every handler is guarded by
    // `socket !== this.socket`, which only fires once the old socket is no longer ours: that is
    // what stops a closing session from scheduling a reconnect into the next link.
    this.socket = undefined;
    this.qr = undefined;
    socket?.end(undefined);
  }
  private status(status: string) { this.service.store.set('wa:status', status); }
  private receive(messages: WAMessage[], historical: boolean) {
    for (const message of messages) {
      const chatId = message.key.remoteJid, externalId = message.key.id;
      if (!chatId || !externalId || !this.service.chatIds.includes(chatId)) continue;
      const content = normalizeMessageContent(message.message);
      const protocol = content?.protocolMessage;
      if (protocol?.key?.id && protocol.editedMessage) {
        const edited = extractText(protocol.editedMessage);
        // When it was edited, not when the edit was delivered, unless the sender's clock is ahead.
        if (edited) this.edit(chatId, protocol.key.id, edited.text, Math.min(Number(protocol.timestampMs) / 1000 || Infinity, Number(message.messageTimestamp) || Infinity));
        continue;
      }
      if (protocol?.type === proto.Message.ProtocolMessage.Type.REVOKE && protocol.key?.id) { this.edit(chatId, protocol.key.id, '[Сообщение удалено]', message.messageTimestamp, true); continue; }
      const extracted = extractText(content);
      if (!extracted) continue;
      const timestamp = Number(message.messageTimestamp) * 1000;
      // Not checked against this clock: after a power cut it may run behind the server's.
      if (!Number.isFinite(timestamp) || timestamp <= 0) continue;
      this.service.ingest([{ chatId, externalId, sender: message.pushName || message.key.participant || (message.key.fromMe ? 'Вы' : 'Неизвестный отправитель'), timestamp,
        ...extracted, historical: historical || timestamp < Date.now() - this.service.config.alertMaxAgeHours * 3600000 }]);
      if (!historical) this.backfill(chatId, message.key, timestamp);
    }
  }
  private backfilling = new Set<string>();
  // Fired on a followed group's first live message, because paging backwards needs a message
  // to page from. Runs detached: the reply the reader is waiting for must not wait for this.
  private backfill(chatId: string, key: WAMessageKey, timestamp: number) {
    if (!new Set(this.service.store.get<string[]>('wa:backfill', [])).has(chatId) || this.backfilling.has(chatId)) return;
    this.backfilling.add(chatId);
    void (async () => {
      try {
        // Not optional: without a socket there is no request, and letting `await undefined`
        // resolve would spend the queue entry as though the history had been asked for.
        const socket = this.socket;
        if (!socket?.ws?.isOpen) throw new Error('WhatsApp is not connected');
        await socket.fetchMessageHistory(100, key, timestamp);
        // Only now is the intent spent, and read fresh: a group followed while this request
        // was in flight has been queued since, and writing back a snapshot would drop it.
        const queued = new Set(this.service.store.get<string[]>('wa:backfill', []));
        queued.delete(chatId);
        this.service.store.set('wa:backfill', [...queued]);
      } catch { /* history is a bonus: the group still works going forward without it */ }
      finally { this.backfilling.delete(chatId); }
    })();
  }
  private edit(chatId: string, externalId: string, text: string, seconds: unknown, deleted = false) {
    if (!this.service.chatIds.includes(chatId)) return;
    // An edit without a usable time of its own is as old as its arrival.
    const sent = Number(seconds) * 1000, at = sent > 0 && Number.isFinite(sent) ? sent : Date.now();
    // The revision bump is what stops an analysis already running against the old text from
    // completing this row: it claimed a revision that no longer exists. A deletion settles.
    // Only an edit that changes the text is a new revision. WhatsApp can redeliver the same
    // edit, and treating a replay as a revision would reopen completed work and let a
    // reworded re-analysis alert the family about a message that never changed.
    // An earlier edit redelivered after a later one is a replay too. The sender's clock may run
    // behind the server's, so an edit is never taken to be older than its message.
    this.service.store.db.prepare(`UPDATE messages SET text=?,analyzed=?,edited_at=max(?,timestamp),revision=revision+1
      WHERE chat_id=? AND external_id=? AND text<>? AND (? OR edited_at IS NULL OR edited_at<=max(?,timestamp))`)
      .run(text, +deleted, at, chatId, externalId, text, +deleted, at);
  }
  async connect() {
    if (this.stopping) return;
    const attempt = ++this.attempt;
    // Whatever is here is being replaced: end it and disown it before another is built, or
    // two live sockets share one auth store and a reconnect armed by the old one survives
    // into the new session. Every handler is guarded by `socket !== this.socket`, which only
    // holds once the old socket is no longer ours.
    clearTimeout(this.timer);
    const previous = this.socket;
    this.socket = undefined;
    previous?.end(undefined);
    this.status('connecting');
    const resolved = await this.resolveVersion(() => !this.stopping && attempt === this.attempt);
    // stop(), unlink() or a newer connect() may have run during the lookup, and unlink() resets
    // `stopping`, so only the generation tells a superseded attempt apart.
    if (!resolved || this.stopping || attempt !== this.attempt) return;
    const { version, source } = resolved;
    const auth = sqliteAuth(this.service.store);
    this.log.info({ version: version.join('.'), source }, 'WhatsApp connecting');
    // markOnlineOnConnect keeps the account from appearing online because of this app.
    const socket = readOnlySocket(this.createSocket({ version, auth: auth.state, logger: pino({ level: 'silent' }),
      markOnlineOnConnect: false, syncFullHistory: true, shouldSyncHistoryMessage: () => true,
      getMessage: async () => undefined,
    }));
    this.socket = socket;
    // A socket that has been replaced or stopped keeps emitting. Only acting while it is
    // still ours is what stops an old session writing its credentials over the new one's or
    // ingesting into a database that has moved on.
    const live = <T extends unknown[]>(handler: (...args: T) => void) => (...args: T) => {
      if (this.stopping || socket !== this.socket) return;
      handler(...args);
    };
    socket.ev.on('creds.update', live(auth.saveCreds));
    // Of either type: "append" is what was said while this app was offline, and as new to the
    // parents as the rest.
    socket.ev.on('messages.upsert', live(({ messages }) => this.receive(messages, false)));
    socket.ev.on('messaging-history.set', live(({ messages, chats, syncType }) => {
      this.noteChats(chats || []);
      // A device linked again gets what it missed only as history. What was asked for by
      // backfill(), or shared with a new member, comes as history too and is.
      const linked = syncType !== undefined && syncType !== null && syncType !== proto.HistorySync.HistorySyncType.ON_DEMAND;
      const since = linked ? this.service.store.get<number | null>('wa:missedSince', null) : null;
      const missed = (message: WAMessage) => since !== null && Number(message.messageTimestamp) * 1000 > since;
      // The newest come first, and an edit or a deletion changes only a message already stored.
      const said = [...messages].reverse().sort((a, b) => Number(a.messageTimestamp) - Number(b.messageTimestamp));
      this.receive(said.filter(m => !missed(m)), true);
      this.receive(said.filter(missed), false);
    }));
    socket.ev.on('chats.upsert', live(chats => this.noteChats(chats || [])));
    socket.ev.on('chats.update', live(chats => this.noteChats(chats as { id?: string | null; archived?: boolean | null; conversationTimestamp?: unknown }[])));
    socket.ev.on('messages.update', live(updates => {
      for (const { key, update } of updates) {
        if (!key.remoteJid || !key.id) continue;
        if (update.message === null) this.edit(key.remoteJid, key.id, '[Сообщение удалено]', update.messageTimestamp, true);
        else if (update.message) { const m = extractText(update.message); if (m) this.edit(key.remoteJid, key.id, m.text, update.messageTimestamp); }
      }
    }));
    socket.ev.on('connection.update', update => {
      if (this.stopping || socket !== this.socket) return;
      if (update.qr) { this.qr = { value: update.qr, at: Date.now() }; this.status('scan_qr'); }
      if (update.connection === 'open') {
        this.qr = undefined; this.reconnects = 0;
        this.service.store.set('wa:lastConnected', new Date().toISOString());
        this.status('connected');
        this.service.store.set('wa:workingVersion', version);
        this.service.store.set('wa:lastError', null);
        this.log.info({ version: version.join('.') }, 'WhatsApp connected');
        void this.refreshGroups().then(() => { if (!this.stopping) this.onConnected?.(); });
      }
      if (update.connection === 'close') {
        this.qr = undefined;
        const error = update.lastDisconnect?.error as { message?: string; output?: { statusCode?: number }; data?: { attrs?: { class?: unknown } } } | undefined;
        const code = error?.output?.statusCode;
        const message = String(error?.message ?? 'unknown').slice(0, 200);
        // A stream error's message names only the child tag; for an <ack> the class says which
        // stanza went unacknowledged, which is what tells one cause from another.
        const ackClass = typeof error?.data?.attrs?.class === 'string' ? error.data.attrs.class.slice(0, 40) : undefined;
        this.service.store.set('wa:lastError', { code: code ?? null, message, at: new Date().toISOString() });
        // WhatsApp answered 405 when it refused rc14's retired version; drop the cached lookup so the next attempt asks again.
        if (code === 405) this.service.store.set('wa:version', null);
        // Only these two leave credentials that cannot be resumed. A 500 (badSession) is a server-side
        // error despite its name: WhatsApp Web keeps the session and reconnects with backoff. Treating
        // it as terminal is what parked the app after a stream error on 2026-12-09.
        if (code === DisconnectReason.loggedOut || code === DisconnectReason.connectionReplaced) {
          this.log.warn({ code, message, ackClass }, 'WhatsApp session needs attention');
          this.status(`needs_attention:${code}`); return;
        }
        this.status('reconnecting');
        const wait = Math.min(60000, 1500 * 2 ** Math.min(this.reconnects++, 5));
        this.log.warn({ code, message, ackClass, retryInMs: wait, attempt: this.reconnects }, 'WhatsApp connection closed; retrying');
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          void this.connect().catch((failure: unknown) => {
            // After stop() the store may already be closed.
            if (this.stopping) return;
            this.status('connection_failed');
            this.log.warn({ error: String((failure as { message?: unknown })?.message ?? failure).slice(0, 200) }, 'WhatsApp reconnect failed');
          });
        }, wait);
      }
    });
  }
}
