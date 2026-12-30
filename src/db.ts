import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import type { Plan, Planned, Source } from './agenda.js';
import { saidAt, type AttachmentState, type FamilyEvent, type IncomingMessage, type Memory, type Message } from './types.js';

export const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const messageId = (chatId: string, externalId: string) => hash(`${chatId}\0${externalId}`).slice(0, 20);
export const DELETED = '[Сообщение удалено]';
/** What stands for a picture nobody wrote a word under, or for a voice message, until it is read. */
export const UNREAD_PICTURE = '[Изображение: содержимое не распознано]', UNREAD_VOICE = '[Голосовое сообщение: не расшифровано]';
/** How a line that names a document ends until it is read. */
export const UNREAD_DOCUMENT = '; содержимое не прочитано]';
// Of dates written in Hebrew letters about half were misread in real pictures, and hardly any written in digits.
const PICTURE_WORDS = '[Текст на картинке, даты еврейскими буквами могут быть прочитаны неточно]', PHOTO = '[Фотография без текста]';
/** What stands for a picture of people nobody wrote a word under. It is not read, and nobody is asked about it. */
export const PEOPLE_PHOTO = '[Фотография людей, не прочитана]';
const VOICE_WORDS = '[Голосовое сообщение, расшифровка может быть неточной]', SILENCE = '[Голосовое сообщение без слов]';
/** What a message says once its attachment is read: the sender's own words first, then the attachment's. */
function wording(said: string, kind: string, attachment?: { state: AttachmentState; text: string }) {
  if (!attachment || attachment.state === 'waiting' || attachment.state === 'failed') return said;
  if (kind === 'document') {
    const named = said.endsWith(UNREAD_DOCUMENT) ? said.slice(0, -UNREAD_DOCUMENT.length) : said;
    return attachment.state === 'read' ? `${named}; его текст:]\n${attachment.text}` : `${named}; ${attachment.state === 'people' ? 'в нём фотографии людей, не прочитаны' : 'в нём нет текста'}]`;
  }
  const caption = said === UNREAD_PICTURE || said === UNREAD_VOICE ? '' : said, voice = kind === 'audio';
  if (attachment.state === 'people') return caption || PEOPLE_PHOTO;
  if (attachment.state === 'wordless') return caption || (voice ? SILENCE : PHOTO);
  return [caption, `${voice ? VOICE_WORDS : PICTURE_WORDS}\n${attachment.text}`].filter(Boolean).join('\n');
}
const PARTICLES = ['ה', 'ו', 'ב', 'ל', 'כ', 'מ', 'ש'];
// Hebrew attaches the article and prepositions to the word, so "אישורים" and "האישורים"
// are unrelated FTS tokens and a prefix search cannot reach backwards past the ה. Search
// both directions instead: strip leading particles off the query, and also offer the
// attached forms of whatever is left.
export function searchVariants(token: string): string[] {
  if (!/^[֐-׿]+$/.test(token)) return [token];
  const bases = new Set([token]);
  for (let base = token; base.length > 3 && PARTICLES.includes(base[0]!) && bases.size < 3;) {
    base = base.slice(1);
    bases.add(base);
  }
  const variants = new Set(bases);
  for (const base of bases) if (base.length >= 3) for (const particle of PARTICLES) variants.add(particle + base);
  return [...variants];
}
/**
 * Cuts a long text into Telegram-sized parts at a line break, else at a space. Lengths are
 * UTF-16 units, which is what Telegram's 4096 limit counts.
 */
export function splitText(text: string, max = 3500): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = window.lastIndexOf('\n');
    if (cut < max / 2) cut = Math.max(cut, window.lastIndexOf(' '));
    // An unbroken run has no good place to cut; only never split a surrogate pair.
    if (cut <= 0) cut = /[\uD800-\uDBFF]$/.test(window) ? max - 1 : max;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^[\n ]/, '');
  }
  if (rest) parts.push(rest);
  return parts;
}
export class Store {
  db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, external_id TEXT NOT NULL,
        sender TEXT NOT NULL, timestamp INTEGER NOT NULL, text TEXT NOT NULL,
        kind TEXT NOT NULL, historical INTEGER NOT NULL, analyzed INTEGER NOT NULL DEFAULT 0,
        alerted INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1, edited_at INTEGER,
        UNIQUE(chat_id, external_id)
      );
      CREATE INDEX IF NOT EXISTS messages_time ON messages(timestamp, chat_id);
      CREATE INDEX IF NOT EXISTS messages_pending ON messages(analyzed, historical, timestamp);
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(text, content='messages', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2');
      CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid,text) VALUES(new.rowid,new.text); END;
      CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts,rowid,text) VALUES('delete',old.rowid,old.text); END;
      CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF text ON messages BEGIN
        INSERT INTO messages_fts(messages_fts,rowid,text) VALUES('delete',old.rowid,old.text);
        INSERT INTO messages_fts(rowid,text) VALUES(new.rowid,new.text); END;
      CREATE TABLE IF NOT EXISTS attachments (
        message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        source TEXT, state TEXT NOT NULL DEFAULT 'waiting', text TEXT NOT NULL DEFAULT '',
        received_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, read_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS attachments_state ON attachments(state, next_at);
      CREATE TABLE IF NOT EXISTS memory (key TEXT PRIMARY KEY, value TEXT NOT NULL, confirmed INTEGER NOT NULL, sources TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS analyses (id INTEGER PRIMARY KEY, chat_id TEXT NOT NULL, created_at INTEGER NOT NULL, result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, occurrence INTEGER NOT NULL, title TEXT NOT NULL, told TEXT NOT NULL, children TEXT NOT NULL, chats TEXT NOT NULL,
        basis TEXT NOT NULL, urgent INTEGER NOT NULL, due_at INTEGER, said_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_updated ON events(updated_at);
      CREATE TABLE IF NOT EXISTS agenda (
        id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, children TEXT NOT NULL, text TEXT NOT NULL, chats TEXT NOT NULL, sources TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, text TEXT NOT NULL, silent INTEGER NOT NULL,
        urgent INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, next_at INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0, sent_at INTEGER, last_error TEXT, photo TEXT, markup TEXT, parse_mode TEXT, event_id INTEGER, rich TEXT
      );
    `);
    // One transaction for schema, data and version together. Three autocommitted steps meant
    // an interruption between them left the columns in place, the data cleanup skipped and the
    // version advanced — permanently, because the cleanup was gated on the column being absent.
    const version = Number((this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    if (version < 6) {
      this.transaction(() => {
        const outboxColumns = this.db.prepare('PRAGMA table_info(outbox)').all() as { name: string }[];
        if (!outboxColumns.some(c => c.name === 'photo')) this.db.exec('ALTER TABLE outbox ADD COLUMN photo TEXT');
        if (!outboxColumns.some(c => c.name === 'markup')) this.db.exec('ALTER TABLE outbox ADD COLUMN markup TEXT');
        if (!outboxColumns.some(c => c.name === 'parse_mode')) this.db.exec('ALTER TABLE outbox ADD COLUMN parse_mode TEXT');
        const messageColumns = this.db.prepare('PRAGMA table_info(messages)').all() as { name: string }[];
        if (!messageColumns.some(c => c.name === 'alerted')) this.db.exec('ALTER TABLE messages ADD COLUMN alerted INTEGER NOT NULL DEFAULT 0');
        // An application-owned version of the row, bumped by every effective edit. A result
        // computed against one revision must not complete another, and a text hash cannot
        // express that: an A → B → A edit would make a stale result look current again.
        if (!messageColumns.some(c => c.name === 'revision')) this.db.exec('ALTER TABLE messages ADD COLUMN revision INTEGER NOT NULL DEFAULT 1');
        // Pre-cutover pending work is settled wholesale, because the old flags cannot tell
        // work never started from a long notice that was partly emitted: one whose first
        // fragment alerted and whose last never ran is left at analyzed=0, alerted=0, exactly
        // like a message nobody has looked at. Replaying it would alert the family a second
        // time about something they were already told. At most an unanalysed backlog is lost
        // once, at the upgrade, and only for a database that predates this version.
        if (version > 0) this.db.exec('UPDATE messages SET analyzed=1 WHERE analyzed=0');
        this.db.exec('PRAGMA user_version=6');
      });
    }
    if (version < 7) {
      this.transaction(() => {
        const outboxColumns = this.db.prepare('PRAGMA table_info(outbox)').all() as { name: string }[];
        if (!outboxColumns.some(c => c.name === 'event_id')) this.db.exec('ALTER TABLE outbox ADD COLUMN event_id INTEGER');
        const messageColumns = this.db.prepare('PRAGMA table_info(messages)').all() as { name: string }[];
        if (!messageColumns.some(c => c.name === 'edited_at')) this.db.exec('ALTER TABLE messages ADD COLUMN edited_at INTEGER');
        // Superseded by events. It held a title and a hash, too little to seed an event from.
        this.db.exec('DROP TABLE IF EXISTS alerts');
        this.db.exec('PRAGMA user_version=7');
      });
    }
    if (version < 8) {
      this.transaction(() => {
        const outboxColumns = this.db.prepare('PRAGMA table_info(outbox)').all() as { name: string }[];
        if (!outboxColumns.some(c => c.name === 'rich')) this.db.exec('ALTER TABLE outbox ADD COLUMN rich TEXT');
        this.db.exec('PRAGMA user_version=8');
      });
    }
  }
  close() { this.db.close(); }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  get<T>(key: string, fallback: T): T {
    const row = this.db.prepare('SELECT value FROM kv WHERE key=?').get(key);
    return row ? JSON.parse(row.value as string) as T : fallback;
  }
  set(key: string, value: unknown) {
    this.db.prepare('INSERT OR REPLACE INTO kv(key,value) VALUES(?,?)').run(key, JSON.stringify(value));
  }
  insert(m: IncomingMessage, now = Date.now()): boolean {
    const id = messageId(m.chatId, m.externalId);
    const inserted = !!this.db.prepare(`INSERT OR IGNORE INTO messages
      (id,chat_id,external_id,sender,timestamp,text,kind,historical,analyzed) VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(id, m.chatId, m.externalId, m.sender, m.timestamp, m.text, m.kind || 'text', +!!m.historical, +!!m.historical).changes;
    if (inserted && m.attachment && !m.historical) this.db.prepare('INSERT INTO attachments(message_id,source,received_at) VALUES(?,?,?)').run(id, m.attachment, now);
    return inserted;
  }
  /**
   * What was said in a period, and what was said before it but is news all the same: with `after`,
   * what arrived later than that row, and with `readAfter`, an attachment read later than that moment.
   */
  messages(from: number, to: number, chats: string[], limit = 20001, after = Number.MAX_SAFE_INTEGER, readAfter = Number.MAX_SAFE_INTEGER): Message[] {
    if (!chats.length) return [];
    return this.db.prepare(`SELECT m.*,a.state attachment FROM messages m LEFT JOIN attachments a ON a.message_id=m.id
      WHERE m.timestamp<? AND (m.timestamp>=? OR (m.rowid>? AND m.historical=0) OR (a.state='read' AND a.read_at>?)) AND m.chat_id IN (${chats.map(() => '?')}) ORDER BY m.timestamp,m.rowid LIMIT ?`)
      .all(to, from, after, readAfter, ...chats, limit) as unknown as Message[];
  }
  /** The attachment of a kind to try next: those not tried yet first, then those whose time to try again has come. */
  nextAttachment(kind: string, chats: string[], now = Date.now()) {
    if (!chats.length) return;
    return this.db.prepare(`SELECT m.id,m.chat_id chatId,a.source,a.attempts FROM attachments a JOIN messages m ON m.id=a.message_id
      WHERE a.state='waiting' AND a.next_at<=? AND m.kind=? AND m.chat_id IN (${chats.map(() => '?')}) ORDER BY a.next_at,a.received_at,m.timestamp,m.rowid LIMIT 1`)
      .get(now, kind, ...chats) as unknown as { id: string; chatId: string; source: string; attempts: number } | undefined;
  }
  /** The pictures found to show people, by the hash of them. */
  readonly withheld = {
    has: (picture: string) => this.get(`people:${picture}`, false),
    add: (picture: string) => this.set(`people:${picture}`, true),
  };
  /** Whether an attachment is still to be read. Its message may have been deleted meanwhile. */
  unreadAttachment(id: string) { return !!this.db.prepare("SELECT 1 FROM attachments WHERE message_id=? AND state='waiting'").get(id); }
  retryAttachment(id: string, attempts: number, nextAt: number) { this.db.prepare('UPDATE attachments SET attempts=?,next_at=? WHERE message_id=?').run(attempts, nextAt, id); }
  /**
   * Ends the reading of an attachment and forgets how to fetch it. Its words become a new wording
   * of the message, still said when the message was, and are read like any other. One without
   * words, sent without any, says nothing, so there is nothing to read. Returns false when the
   * message was deleted meanwhile.
   */
  finishAttachment(id: string, state: Exclude<AttachmentState, 'waiting'>, text = '', now = Date.now()) {
    return this.transaction(() => {
      // Always later than the one before, so that a digest can tell what it has not seen.
      if (this.db.prepare("UPDATE attachments SET state=?,text=?,read_at=?,source=NULL WHERE message_id=? AND state='waiting'").run(state, text, Math.max(now, this.lastRead() + 1), id).changes !== 1) return false;
      const message = this.db.prepare('SELECT text,kind FROM messages WHERE id=?').get(id) as unknown as Message;
      const told = wording(message.text, message.kind, { state, text });
      // The name of a document is always there to be read, and so may be a caption above it.
      if (told !== message.text) this.db.prepare('UPDATE messages SET text=?,analyzed=(analyzed AND ?) OR ?,revision=revision+1 WHERE id=?').run(told, +(state !== 'read'), +(state !== 'read' && message.kind !== 'document'), id);
      return true;
    });
  }
  /**
   * What was said in a chat after some of its messages and has been read already: they were
   * delivered late, or their attachments took long to read, and may have been called off since.
   * With `pending`, what is still to be read as well.
   * When it is more than so many characters, what stands closest under any of them is kept first,
   * and with it the newest. "Cancelled, sorry!" stands right under what it calls off; what comes
   * days later has to name it, and so was understood, and told, when it was read.
   */
  saidAfter(messages: Message[], characters: number, pending = false): Message[] {
    const first = messages.reduce((a, b) => saidAt(b) < saidAt(a) ? b : a);
    const own = new Set(messages.map(m => m.id)), times = messages.map(saidAt).sort((a, b) => a - b);
    const rows = (this.db.prepare(`SELECT id,chat_id,external_id,sender,timestamp,substr(text,1,1999) text,kind,historical,analyzed,revision,edited_at FROM messages
      WHERE chat_id=? AND (analyzed=1 OR ?) AND historical=0 AND text NOT IN (?,?,?,?)
        AND (coalesce(edited_at,timestamp)>? OR (coalesce(edited_at,timestamp)=? AND rowid>(SELECT rowid FROM messages WHERE id=?))) ORDER BY coalesce(edited_at,timestamp),rowid`)
      .all(first.chat_id, +pending, DELETED, PHOTO, SILENCE, PEOPLE_PHOTO, times[0]!, times[0]!, first.id) as unknown as Message[]).filter(m => !own.has(m.id));
    let under = 0, room = characters;
    const ranked = rows.map((row, i) => {
      while (times.length && times[0]! <= saidAt(row)) { times.shift(); under = 0; }
      return { row, rank: Math.min(under++, rows.length - 1 - i) };
    }).sort((a, b) => a.rank - b.rank);
    const kept = new Set(ranked.filter(({ row }) => {
      const size = JSON.stringify(row).length;
      if (size > room) return false;
      room -= size;
      return true;
    }).map(({ row }) => row.id));
    return rows.filter(row => kept.has(row.id));
  }
  /** Gives up on attachments nobody could read for so long that they are no longer to be had. */
  expireAttachments(before: number) { this.db.prepare("UPDATE attachments SET state='failed',source=NULL WHERE state='waiting' AND received_at<?").run(before); }
  /** Whoever turns a group off expects no more of it to be read, what already waits included. */
  abandonAttachments(chats: string[]) {
    this.db.prepare(`UPDATE attachments SET state='failed',source=NULL WHERE state='waiting' AND message_id IN (SELECT id FROM messages WHERE chat_id IN (${chats.map(() => '?')}))`).run(...chats);
  }
  /**
   * Gives a stored message new words. Only an edit that changes them is a new revision. WhatsApp
   * can redeliver the same edit, and treating a replay as a revision would reopen completed work
   * and let a reworded re-analysis alert the family about a message that never changed. An
   * earlier edit redelivered after a later one is a replay too. The sender's clock may run behind
   * the server's, so an edit is never taken to be older than its message. A deletion settles, and
   * takes the attachment with it.
   */
  edit(chatId: string, externalId: string, said: string, at: number, deleted = false) {
    const id = messageId(chatId, externalId);
    this.transaction(() => {
      if (deleted) this.db.prepare('DELETE FROM attachments WHERE message_id=?').run(id);
      const read = this.db.prepare('SELECT m.kind,a.state,a.text FROM attachments a JOIN messages m ON m.id=a.message_id WHERE a.message_id=?').get(id) as { kind: string; state: AttachmentState; text: string } | undefined;
      const text = read ? wording(said, read.kind, read) : said;
      this.db.prepare(`UPDATE messages SET text=?,analyzed=?,edited_at=max(?,timestamp),revision=revision+1
        WHERE id=? AND text<>? AND (? OR edited_at IS NULL OR edited_at<=max(?,timestamp))`)
        .run(text, +(deleted || text === PEOPLE_PHOTO), at, id, text, +deleted, at);
    });
  }
  /** When an attachment was last read. */
  lastRead() { return Number(this.db.prepare('SELECT coalesce(max(read_at),0) n FROM attachments').get()!.n); }
  lastArrived() { return Number(this.db.prepare('SELECT coalesce(max(rowid),0) n FROM messages').get()!.n); }
  pending(chats: string[], limit = 2000): Message[] {
    if (!chats.length) return [];
    // Chosen by taking turns between chats. A chat whose messages keep failing analysis holds
    // its backlog at the front of the queue, and a global oldest-first window would let it
    // starve newer messages in every other chat until that backlog ages out. The limit is more
    // than two weeks of messages, so what an outage held back is read in one go. Returned in the
    // order they were said; of two messages in one second, the first to arrive was said first.
    return this.db.prepare(`SELECT id,chat_id,external_id,sender,timestamp,m.text,kind,historical,analyzed,revision,edited_at,
        a.state attachment,a.received_at attachment_at FROM (
        SELECT *, rowid arrived, ROW_NUMBER() OVER (PARTITION BY chat_id ORDER BY timestamp,rowid) turn FROM messages
        WHERE analyzed=0 AND historical=0 AND chat_id IN (${chats.map(() => '?')})
        ORDER BY turn,timestamp,arrived LIMIT ?
      ) m LEFT JOIN attachments a ON a.message_id=m.id ORDER BY coalesce(edited_at,timestamp),arrived`)
      .all(...chats, limit) as unknown as Message[];
  }
  /**
   * Completes a message at the revision its analysis read, or reports that it cannot. If the
   * message was edited or already completed while the model was running, or its context was
   * edited, the caller rolls back rather than publishing a decision about superseded text.
   */
  complete(message: Pick<Message, 'id' | 'revision'>, context: Pick<Message, 'id' | 'revision'>[] = []) {
    if (this.db.prepare('UPDATE messages SET analyzed=1 WHERE id=? AND revision=? AND analyzed=0').run(message.id, message.revision).changes !== 1) return false;
    // Context is evidence, not work, so only its text has to still hold.
    const unchanged = this.db.prepare('SELECT 1 FROM messages WHERE id=? AND revision=?');
    return context.every(row => !!unchanged.get(row.id, row.revision));
  }
  markAnalyzed(ids: string[]) {
    const stmt = this.db.prepare('UPDATE messages SET analyzed=1 WHERE id=?');
    ids.forEach(id => stmt.run(id));
  }
  source(id: string, chats: string[]): Message | undefined {
    const row = this.db.prepare('SELECT * FROM messages WHERE id=?').get(id) as unknown as Message | undefined;
    return row && chats.includes(row.chat_id) ? row : undefined;
  }
  /** Photos of people without a caption are left out: a "не" in a question would find an album of them before anything else. */
  search(query: string, chats: string[], limit = 30): Message[] {
    if (!chats.length) return [];
    const tokens = query.match(/[\p{L}\p{N}]+/gu)?.slice(0, 20) || [];
    if (!tokens.length) return [];
    // Quote terms: user input is never interpreted as FTS syntax.
    const fts = [...new Set(tokens.flatMap(searchVariants))].slice(0, 200)
      .map(t => t.length >= 3 ? `"${t}"*` : `"${t}"`).join(' OR ');
    return this.db.prepare(`SELECT m.* FROM messages_fts f JOIN messages m ON m.rowid=f.rowid
      WHERE messages_fts MATCH ? AND m.text<>? AND m.chat_id IN (${chats.map(() => '?')}) ORDER BY rank, m.timestamp DESC LIMIT ?`)
      .all(fts, PEOPLE_PHOTO, ...chats, limit) as unknown as Message[];
  }
  memories(confirmedOnly = true): Memory[] {
    return this.db.prepare(`SELECT * FROM memory ${confirmedOnly ? 'WHERE confirmed=1' : ''} ORDER BY updated_at DESC LIMIT 200`).all() as unknown as Memory[];
  }
  remember(key: string, value: string, confirmed: boolean, sources: string[] = [], now = Date.now()) {
    // Inferred facts cannot overwrite a parent's confirmed facts.
    this.db.prepare(`INSERT INTO memory VALUES(?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET
      value=excluded.value,confirmed=excluded.confirmed,sources=excluded.sources,updated_at=excluded.updated_at
      WHERE excluded.confirmed=1 OR memory.confirmed=0`).run(key, value, +confirmed, JSON.stringify(sources), now);
  }
  /**
   * What can still be repeated, changed or called off: told or mentioned within two weeks, not
   * yet past, or still queued. The limit is several times what a family's groups
   * produce in two weeks, and what is queued or ahead comes first.
   */
  openEvents(now = Date.now(), limit = 100): FamilyEvent[] {
    return this.db.prepare(`SELECT id,occurrence,title,told,children,chats,basis,urgent,due_at dueAt,said_at saidAt FROM events
      WHERE updated_at>? OR due_at>? OR id IN (${Store.queuedEvents}) ORDER BY id IN (${Store.queuedEvents}) DESC, coalesce(due_at>?,0) DESC, updated_at DESC, id DESC LIMIT ?`)
      .all(now - 14 * 86400000, now - 86400000, now - 86400000, limit).map(row => ({ ...row, urgent: !!row.urgent, children: JSON.parse(String(row.children)), chats: JSON.parse(String(row.chats)) })) as unknown as FamilyEvent[];
  }
  private static queuedEvents = 'SELECT event_id FROM outbox WHERE sent_at IS NULL AND event_id IS NOT NULL';
  /** Without an occurrence the event is the first of its own. */
  addEvent(event: Omit<FamilyEvent, 'id' | 'occurrence'> & { occurrence?: number }, now = Date.now()): number {
    const id = Number(this.db.prepare('INSERT INTO events(occurrence,title,told,children,chats,basis,urgent,due_at,said_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(event.occurrence ?? 0, event.title, event.told, JSON.stringify(event.children), JSON.stringify(event.chats), event.basis, +event.urgent, event.dueAt, event.saidAt, now).lastInsertRowid);
    if (!event.occurrence) this.db.prepare('UPDATE events SET occurrence=id WHERE id=?').run(id);
    return id;
  }
  /** Talk about an event keeps it known, so that a reminder weeks later is still a repeat. */
  mentionEvent(occurrence: number, now = Date.now()) { this.db.prepare('UPDATE events SET updated_at=? WHERE occurrence=?').run(now, occurrence); }
  /** Leaves an event with the children it still describes, or drops it when there are none. */
  narrowEvent(id: number, children: string[]) {
    if (children.length) this.db.prepare('UPDATE events SET children=? WHERE id=?').run(JSON.stringify(children), id);
    else this.db.prepare('DELETE FROM events WHERE id=?').run(id);
  }
  /** Takes back what is still queued about an event for one chat, so newer facts can replace it. */
  withdraw(eventId: number, chatId: string): { urgent: boolean } | undefined {
    const rows = this.db.prepare('DELETE FROM outbox WHERE event_id=? AND chat_id=? AND sent_at IS NULL RETURNING urgent').all(eventId, chatId);
    return rows.length ? { urgent: rows.some(row => !!row.urgent) } : undefined;
  }
  /**
   * What parents were told of that has a day, soonest first, with what was on the days since the
   * last digest. It stands for as long as one of its groups is followed, for turning one off does
   * not call off a test. It is changed when a message behind it says something else by now, and
   * gone when nobody says it any more.
   */
  agenda(chats: string[]): (Planned & { changed: boolean; gone: boolean; said: number })[] {
    const message = this.db.prepare('SELECT text,revision,timestamp,edited_at FROM messages WHERE id=?');
    return this.db.prepare('SELECT * FROM agenda ORDER BY day,id').all().map(row => {
      const sources = JSON.parse(String(row.sources)) as Source[];
      const now = sources.map(source => ({ source, message: message.get(source.id) as Pick<Message, 'text' | 'revision' | 'timestamp' | 'edited_at'> | undefined }));
      return { id: Number(row.id), day: String(row.day), text: String(row.text), children: JSON.parse(String(row.children)) as string[], chats: JSON.parse(String(row.chats)) as string[], sources,
        changed: now.some(({ source, message }) => message && message.revision !== source.revision),
        gone: now.length > 0 && now.every(({ message }) => message?.text === DELETED),
        said: Math.max(0, ...now.map(({ message }) => message ? saidAt(message) : 0)) };
    }).filter(item => item.chats.some(id => chats.includes(id)));
  }
  replan({ today, add, drop }: Plan) {
    if (today) this.db.prepare('DELETE FROM agenda WHERE day<?').run(today);
    for (const id of drop) this.db.prepare('DELETE FROM agenda WHERE id=?').run(id);
    for (const item of add) this.db.prepare('INSERT INTO agenda(day,children,text,chats,sources) VALUES(?,?,?,?,?)')
      .run(item.day, JSON.stringify(item.children), item.text, JSON.stringify(item.chats), JSON.stringify(item.sources));
  }
  forget(key: string) { return this.db.prepare('DELETE FROM memory WHERE key=?').run(key).changes; }
  enqueue(key: string, chatId: string, text: string, silent = false, urgent = false, now = Date.now(), parseMode?: string, eventId?: number) {
    for (const [part, piece] of splitText(text || 'Нет новых сообщений.').entries()) {
      this.db.prepare(`INSERT OR IGNORE INTO outbox(id,chat_id,text,silent,urgent,created_at,parse_mode,event_id) VALUES(?,?,?,?,?,?,?,?)`)
        .run(hash(`${key}\0${chatId}\0${part}`), chatId, piece, +silent, +urgent, now, parseMode ?? null, eventId ?? null);
    }
  }
  /** Queues rich messages. `plain` fits one ordinary message, and is sent if Telegram refuses the rich one. */
  enqueueRich(key: string, chatId: string, parts: { html: string; plain: string }[], silent = false, urgent = false, now = Date.now()) {
    for (const [part, { html, plain }] of parts.entries()) {
      this.db.prepare(`INSERT OR IGNORE INTO outbox(id,chat_id,text,silent,urgent,created_at,rich) VALUES(?,?,?,?,?,?,?)`)
        .run(hash(`${key}\0${chatId}\0${part}`), chatId, plain, +silent, +urgent, now, html);
    }
  }
  /** Takes back a one-part message that has not been sent yet. */
  cancel(key: string, chatId: string) {
    return !!this.db.prepare('DELETE FROM outbox WHERE id=? AND sent_at IS NULL').run(hash(`${key}\0${chatId}\0${0}`)).changes;
  }
  // A QR is useless as text in a chat, so pairing images ride the same retrying outbox.
  enqueuePhoto(key: string, chatId: string, photo: string, caption: string, now = Date.now()) {
    this.db.prepare(`INSERT OR IGNORE INTO outbox(id,chat_id,text,silent,urgent,created_at,photo) VALUES(?,?,?,?,?,?,?)`)
      .run(hash(`${key}\0${chatId}\0photo`), chatId, caption.slice(0, 1000), 0, 1, now, photo);
  }
  // A menu is one message with buttons: never split, and replaced rather than repeated.
  enqueueMenu(key: string, chatId: string, text: string, markup: unknown, now = Date.now(), parseMode?: string) {
    this.db.prepare(`INSERT OR IGNORE INTO outbox(id,chat_id,text,silent,urgent,created_at,markup,parse_mode) VALUES(?,?,?,?,?,?,?,?)`)
      // A menu is one message by definition, so it cannot be split — but if something ever
      // overruns, say so rather than letting the tail disappear without a trace.
      .run(hash(`${key}\0${chatId}\0menu`), chatId,
        text.length > 3500 ? `${text.slice(0, 3400)}\n\n… показано не полностью` : text,
        0, 1, now, JSON.stringify(markup), parseMode ?? null);
  }
  stats() {
    const count = (table: string, where = '') => Number(this.db.prepare(`SELECT count(*) n FROM ${table} ${where}`).get()!.n);
    return { messages: count('messages'), memory: count('memory'), pendingAnalysis: count('messages', 'WHERE analyzed=0 AND historical=0'), pendingAttachments: count('attachments', "WHERE state='waiting'"),
      pendingDelivery: count('outbox', 'WHERE sent_at IS NULL'), deliveryFailures: count('outbox', 'WHERE sent_at IS NULL AND attempts>0') };
  }
  prune(days: number, now = Date.now()) {
    if (!days) return;
    const before = now - days * 86400000;
    this.transaction(() => {
      this.db.prepare('DELETE FROM messages WHERE timestamp<?').run(before);
      this.db.prepare('DELETE FROM analyses WHERE created_at<?').run(before);
      // An event outlives its retention while its notice is queued or its day is ahead: without
      // it, a cancellation could no longer take that notice back.
      this.db.prepare(`DELETE FROM events WHERE updated_at<? AND (due_at IS NULL OR due_at<?) AND id NOT IN (${Store.queuedEvents})`).run(before, now - 86400000);
      this.db.prepare('DELETE FROM outbox WHERE sent_at IS NOT NULL AND created_at<?').run(before);
      this.db.prepare('DELETE FROM memory WHERE confirmed=0 AND updated_at<?').run(before);
    });
  }
}
