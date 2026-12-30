import { doubted, ended, knownId, LONGEST, settle, type Found, type Plan, type Planned, type Told } from './agenda.js';
import { dayOf, daysAhead, isQuiet } from './calendar.js';
import { DELETED, hash, PEOPLE_PHOTO, Store } from './db.js';
import type { Config, Group } from './config.js';
import { digestParts, plainText, reminderParts, type Action, type Ahead, type Attached, type DigestPart } from './digest.js';
import { escapeHtml } from './menu.js';
import { ModelUnavailable, ReplyError, saidAt, type Analysis, type Digest, type DigestGroup, type FamilyEvent, type Finding, type IncomingMessage, type Message, type Model } from './types.js';

/** How long a chat waits for an attachment: the time to read a dozen pictures or one long PDF, and not enough to miss a call to come at once. */
const ATTACHMENT_WAIT = 5 * 60000;
/** A message that changed under its analysis while the model was running. */
class StaleMessage extends Error {}

export function chunkMessages(messages: Message[], max: number): Message[][] {
  const chunks: Message[][] = [];
  let batch: Message[] = [], size = 0;
  for (const message of messages) {
    // A long pasted notice is split into parts with the same source, never silently truncated.
    const textSize = Math.max(1000, max - 1000);
    for (let offset = 0; offset < Math.max(1, message.text.length); offset += textSize) {
      const part = { ...message, text: message.text.slice(offset, offset + textSize) };
      const length = JSON.stringify(part).length;
      if (size + length > max && batch.length) { chunks.push(batch); batch = []; size = 0; }
      batch.push(part); size += length;
    }
  }
  if (batch.length) chunks.push(batch);
  return chunks;
}
/** A point in time as a parent reads it: "3 декабря в 18:20". */
export function moment(c: Config, at: number): string {
  return new Intl.DateTimeFormat('ru-RU', { timeZone: c.timezone, day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }).format(at);
}
/** What a digest came to: its words, whether it has something to say without a new message, and what it leaves for later days. */
interface Summary { text: string; parts: DigestPart[]; messageCount: number; from: number; to: number; due: boolean; plan: Plan }
/** No answer at all, as opposed to a bad one. */
const silent = (error: unknown) => error instanceof ModelUnavailable || (error instanceof Error && error.name === 'TimeoutError');
export class FamilyService {
  /** Whether a change to what was just told may be about to be read. */
  analyzing = false;
  /** The kinds of messages whose attachments are read. */
  reads = new Set<string>();
  /** Pending messages the model failed on: in which wording, how often, and when to try again. */
  private failed = new Map<string, { revision: number; count: number; retryAt: number }>();
  private faults(message: Message) { const known = this.failed.get(message.id); return known?.revision === message.revision ? known : undefined; }
  private summaries = new Map<string, Promise<Summary>>();
  /** `digestModel` writes the digests and answers the parents' questions; everything else is for `model`. */
  constructor(public store: Store, public config: Config, public model: Model, public recipients: string[] = [], private digestModel: Model = model) {}
  // Selection lives in the database, not config.json: the file is mounted read-only and
  // onboarding happens from Telegram. config.json seeds the first run and supplies the
  // per-group children/context that a chat command cannot express well.
  get groups(): Group[] {
    const selected = this.store.get<Group[] | null>('groups:selected', null);
    if (!selected) return this.config.groups;
    // config.json seeds, it does not govern. What was chosen in the chat is authoritative,
    // and the file only fills in what nobody has set there — otherwise assigning a child
    // from Telegram would report success while the effective group kept its old one.
    return selected.map(g => {
      const seed = this.config.groups.find(c => c.id === g.id);
      if (!seed) return g;
      // Children are assigned in the chat and deleting one empties them here, so the file
      // must not put them back; it seeds a group's name and note, nothing that is managed.
      return { ...g, name: seed.name || g.name, context: g.context || seed.context };
    });
  }
  setGroups(groups: Group[]) {
    // A newly followed group has no history here: WhatsApp only ships the dump at link time.
    // Mark it so the client can ask for older messages once it has something to page from.
    const before = new Set(this.groups.map(g => g.id));
    const added = groups.map(g => g.id).filter(id => !before.has(id));
    this.store.set('groups:selected', groups);
    this.store.abandonAttachments([...before].filter(id => !groups.some(g => g.id === id)));
    if (added.length) this.store.set('wa:backfill', [...new Set([...this.store.get<string[]>('wa:backfill', []), ...added])]);
  }
  // Kids are managed from chat like groups are; config.json seeds the first run.
  get family(): { name: string; context: string }[] {
    return this.store.get<{ name: string; context: string }[] | null>('family:members', null) ?? this.config.family;
  }
  setFamily(members: { name: string; context: string }[]) { this.store.set('family:members', members); }
  // "Даниэль / דניאל" should answer to either half, and to a unique prefix of either.
  findKid(query: string) {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return undefined;
    const parts = (kid: { name: string }) => kid.name.split('/').map(p => p.trim().toLocaleLowerCase()).filter(Boolean);
    const exact = this.family.find(k => parts(k).some(p => p === needle));
    if (exact) return exact;
    // A prefix is only an answer when it names one child: "Дани" between Даниэль and Данила
    // would otherwise delete or reassign whichever happens to be stored first.
    const prefixed = this.family.filter(k => parts(k).some(p => p.startsWith(needle)));
    return prefixed.length === 1 ? prefixed[0] : undefined;
  }
  get chatIds() { return this.groups.map(g => g.id); }
  context(group?: Group, now = Date.now()) {
    return { now: new Date(now).toISOString(), timezone: this.config.timezone, language: this.config.language,
      family: this.family, group, confirmedMemory: this.store.memories().slice(0, 50), alertRules: this.config.alertRules };
  }
  /**
   * Read for every message, so what one has told is known when the next is read. Turning a
   * group off keeps its words from the model from then on, in what was told as well.
   */
  private knownEvents(now: number) {
    const occurrences = new Map<string, FamilyEvent[]>(), chats = this.chatIds;
    for (const e of this.store.openEvents(now)) if (e.chats.every(id => chats.includes(id))) occurrences.set(`e${e.occurrence}`, [...(occurrences.get(`e${e.occurrence}`) ?? []), e]);
    return occurrences;
  }
  /**
   * The known events as the model is shown them: what was told for this group's children.
   * What another child's parents know only helps to recognise the event.
   */
  private shownEvents(group: Group, now: number) {
    let room = this.config.chunkCharacters;
    return [...this.knownEvents(now)].map(([id, events]) => {
      const own = this.toldFor(events, this.audience(group));
      return { id, told: (own.length ? own : events).map(e => ({ children: e.children, title: e.title, text: e.told, basis: e.basis,
        saidAt: e.saidAt, dueAt: e.dueAt && new Date(e.dueAt).toISOString() })) };
    }).filter(event => {
      // What was told may take as much room as a message, or a model with a small window
      // could read nothing at all. What is queued or ahead was put first.
      const size = JSON.stringify(event).length;
      if (size > room) return false;
      room -= size;
      return true;
    });
  }
  /** Whose parents a group speaks to. One with nobody assigned speaks to the whole family. */
  private audience(group: Group) { return group.children.length ? group.children : this.family.map(kid => kid.name); }
  /** The events, or items of the agenda, that already told something for one of these children. */
  private toldFor<T extends { children: string[] }>(events: T[], audience: string[]) {
    return events.filter(e => !audience.length || !e.children.length || e.children.some(child => audience.includes(child)));
  }
  ingest(messages: IncomingMessage[]) {
    let inserted = 0, ignored = 0;
    this.store.transaction(() => {
      for (const m of messages) {
        if (!this.chatIds.includes(m.chatId) || !m.text.trim()) { ignored++; continue; }
        if (this.store.insert(m)) inserted++; else ignored++;
      }
    });
    return { inserted, ignored };
  }
  selectGroups(filter?: string) {
    if (!filter) return this.groups;
    const matches = this.groups.filter(g => g.id === filter || g.name.toLocaleLowerCase().includes(filter.toLocaleLowerCase()));
    if (!matches.length) throw new ReplyError('Группа не найдена. Используйте /chats.');
    return matches;
  }
  /** The calendar day a finite instant falls on, in the family's own timezone. */
  private day(at: number) { return dayOf(at, this.config.timezone); }
  formatSource(message: Message) {
    const group = this.groups.find(g => g.id === message.chat_id)?.name || message.chat_id;
    const date = new Intl.DateTimeFormat('ru-RU', { timeZone: this.config.timezone, dateStyle: 'short', timeStyle: 'short' }).format(message.timestamp);
    return `${group} · ${date} · ${message.sender}\n${message.text}`;
  }
  private record(group: Group, analysis: Analysis, now: number) {
    this.store.db.prepare('INSERT INTO analyses(chat_id,created_at,result) VALUES(?,?,?)').run(group.id, now, JSON.stringify(analysis));
    for (const memory of analysis.memories) this.store.remember(`${group.id}:${memory.key}`, memory.value, false, memory.sources, now);
  }
  async summarize(from: number, to: number, filter?: string, after?: number, readAfter?: number, last = true) {
    const key = `${from}:${to}:${filter || ''}:${after ?? ''}:${readAfter ?? ''}:${last}`;
    const existing = this.summaries.get(key);
    if (existing) return existing;
    const run = this.buildSummary(from, to, filter, after, readAfter, last);
    this.summaries.set(key, run);
    try { return await run; } finally { this.summaries.delete(key); }
  }
  /** What is on the days a digest written now is the last to speak of beforehand, a list for each, and the rest of it. */
  private ahead<T extends Action & { day: string | null }>(items: T[], now: number): Ahead & { rest: T[] } {
    const { first, last } = daysAhead(this.config, now), days = new Map<string, Action[]>(), rest: T[] = [];
    for (const item of items) if (item.day && item.day >= first && item.day <= last) days.set(item.day, [...(days.get(item.day) ?? []), item]); else rest.push(item);
    // One written in quiet hours is read when they end, and then "tomorrow" is another day.
    return { rest, today: isQuiet(this.config, now) ? null : this.day(now), days: [...days].sort(([a], [b]) => a < b ? -1 : 1).map(([day, actions]) => ({ day, actions })) };
  }
  /** What is due soon as it was told before, for when no digest can be written. */
  reminders(now: number): DigestPart[] {
    const ahead = this.ahead(this.store.agenda(this.chatIds).filter(item => !item.gone).map(item => item.changed ? doubted(item) : item), now);
    return ahead.days.length ? reminderParts(ahead) : [];
  }
  /**
   * What a period that nobody will read any more leaves of the agenda: any of it may have been
   * changed there. What is over stays too, for an edit may have moved it to a day still ahead.
   */
  unread(): Plan {
    const standing = this.store.agenda(this.chatIds).filter(item => !item.changed && doubted(item) !== item);
    return { drop: standing.map(item => item.id), add: standing.map(doubted) };
  }
  /** The finding in full, as it is printed in a digest and repeated the evening before its day. */
  private inFull(finding: Finding) {
    return this.said(finding, `${ended(finding.title.trim())} ${finding.detail.trim()}`);
  }
  private dueDay(finding: Finding) {
    const due = finding.dueAt ? Date.parse(finding.dueAt) : Number.NaN;
    return finding.day ?? (Number.isFinite(due) ? this.day(due) : null);
  }
  /**
   * What there is to say beside the findings. When the model has no readable answer and is not
   * going to be asked again, that is what the groups were found to be about. Nobody has said then
   * what no longer stands, so it is `unsure`.
   */
  private async finish(notes: DigestGroup[], to: number, known: Planned[], last: boolean): Promise<Digest & { unsure?: true }> {
    if (!notes.length) return { same: [], replaced: [], groups: [] };
    try {
      return await this.digestModel.digest(notes, this.context(undefined, to), known.map(item => ({ id: knownId(item), day: item.day, children: item.children, text: item.text })));
    } catch (error) {
      if (!last || await this.modelAway(error, to)) throw error;
      return { unsure: true, same: [], replaced: [], groups: notes.flatMap(({ overviews }, i) => { const summary = overviews.join(' ').trim(); return summary ? [{ group: i + 1, summary }] : []; }) };
    }
  }
  private async buildSummary(from: number, to: number, filter: string | undefined, after: number | undefined, readAfter: number | undefined, last: boolean): Promise<Summary> {
    if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) throw new ReplyError('Некорректный период.');
    const groups = this.selectGroups(filter), chats = groups.map(g => g.id);
    const messages = this.store.messages(from, to, chats, this.config.maxSummaryMessages + 1, after, readAfter);
    if (messages.length > this.config.maxSummaryMessages) throw new ReplyError('Слишком много сообщений. Выберите более короткий период.');
    // What a parent was told from a message that has been edited or deleted since is forgotten,
    // and every message behind it is read again. Its new day may be ahead when the old one is over.
    const { first } = daysAhead(this.config, to), agenda = this.store.agenda(chats);
    const known = agenda.filter(item => item.changed ? !item.gone : item.day >= first), changed = agenda.filter(item => item.changed);
    const again = new Map(changed.flatMap(item => item.sources).flatMap(({ id }) => this.store.source(id, chats) ?? []).filter(m => m.text !== DELETED && !messages.some(({ id }) => id === m.id)).map(m => [m.id, m]));
    const found = new Map<string, Found>();
    const read: { id: string; note: DigestGroup }[] = [];
    for (const group of groups) {
      const selected = [...again.values(), ...messages].filter(m => m.chat_id === group.id && m.text !== PEOPLE_PHOTO).sort((a, b) => a.timestamp - b.timestamp);
      if (!selected.length) continue;
      const expected = known.filter(item => item.chats.includes(group.id) || this.toldFor([item], this.audience(group)).length).map(({ day, text }) => ({ day, text }));
      const context = { ...this.context(group, to), ...(expected.length ? { agenda: expected } : {}) };
      const note: DigestGroup = { group: group.name, children: group.children, overviews: [], findings: [] };
      // What was said before the period is read by itself, with what was said since: a trip may
      // have been called off in a message that an earlier digest has told. Attachments one by
      // one, for between two of them a model loses the order of "trip", "cancelled", "back on".
      const late = selected.filter(m => m.timestamp < from), attached = late.filter(m => m.attachment === 'read');
      const batches = [...attached.map(m => [m]), late.filter(m => m.attachment !== 'read'), selected.filter(m => m.timestamp >= from)];
      for (const chunk of batches.flatMap(batch => chunkMessages(batch, this.config.chunkCharacters))) {
        if (!this.chatIds.includes(group.id)) break;
        const own = new Set(chunk.map(m => m.id));
        const analysis = chunk[0]!.timestamp < from
          ? await this.digestModel.analyze(chunk, { ...context, knownEvents: this.shownEvents(group, to) }, [], this.store.saidAfter(chunk, this.config.chunkCharacters, true))
          : await this.digestModel.analyze(chunk, context);
        analysis.findings = analysis.findings.filter(f => f.sources.some(id => own.has(id)));
        this.store.transaction(() => this.record(group, analysis, Date.now()));
        note.overviews.push(analysis.overview);
        for (const finding of analysis.findings) {
          const id = `n${found.size + 1}`, day = this.dueDay(finding);
          // Whatever asks something of the family is told, unless its day is over: "until 22:00" is
          // not at 20:00, and something serious that parents report of a day is not done with when
          // the day is. A question asks nothing yet.
          const over = !!day && day < first && !(finding.basis === 'report' && finding.priority !== 'routine') && !(finding.dueAt && Date.parse(finding.dueAt) > to);
          const shown = finding.actionable && finding.basis !== 'question' && !over;
          const behind = chunk.filter(m => finding.sources.includes(m.id));
          found.set(id, { id, day, shown, text: this.inFull(finding), children: group.children, chats: [group.id], since: Math.min(...behind.map(m => m.timestamp)), said: Math.max(...behind.map(saidAt)), sources: behind.map(({ id, revision }) => ({ id, revision })) });
          note.findings.push({ id, day, shown, title: finding.title, detail: finding.detail });
        }
      }
      read.push({ id: group.id, note });
    }
    // A group turned off while the others were being read is left out from here on.
    const followed = this.chatIds, notes = read.filter(r => followed.includes(r.id)).map(r => r.note);
    const standing = known.filter(item => item.chats.some(id => followed.includes(id)));
    const digest = await this.finish(notes, to, standing, last);
    const { told, kept } = settle(digest, [...found.values()].filter(f => f.chats.some(id => followed.includes(id))), standing);
    const { rest, ...ahead } = this.ahead<Told | Planned>([...told, ...kept], to), news = told.filter(item => !item.again);
    // What has come into doubt is written anew, for whoever is reminded of it later has to know.
    // Tonight the new things are told side by side, a trip and that it is off. Later one is alone.
    const plan: Plan = { today: this.day(to), add: [...told.flatMap(({ shown: _, again: __, day, ...item }) => day && day >= first ? [{ ...(digest.unsure ? doubted(item) : item), day }] : []), ...kept.filter(item => !agenda.some(known => known === item))],
      drop: agenda.filter(item => item.changed || (standing.includes(item) && !kept.includes(item))).map(item => item.id) };
    const parts = digestParts({
      from: Math.min(from, messages[0]?.timestamp ?? from), to, timezone: this.config.timezone, empty: !messages.length, ...ahead,
      // Those with a day first, in the order of their days.
      actions: news.filter(item => rest.includes(item)).sort((a, b) => (a.day ?? '9').localeCompare(b.day ?? '9')),
      groups: digest.groups.flatMap(({ group, summary }) => { const note = notes[group - 1]; return note ? [{ group: note.group, children: note.children, summary: summary.length > LONGEST ? `${summary.slice(0, LONGEST)}…` : summary }] : []; }),
      attached: groups.filter(g => this.chatIds.includes(g.id)).map(g => this.attached(g, messages.filter(m => m.chat_id === g.id))).filter(a => a.videos + a.people + a.albums + a.images + a.documents + a.voices),
    });
    return { text: plainText(parts), parts, messageCount: messages.length, from, to, due: ahead.days.length > 0 || news.length > 0 || (again.size > 0 && digest.groups.length > 0), plan };
  }
  /** What the digest only mentions: videos and photos of people, which are not read, and what should have been and was not. */
  private attached({ name: group, children }: Group, messages: Message[]): Attached {
    const unread = messages.filter(m => m.text !== DELETED && m.attachment !== 'read' && m.attachment !== 'wordless');
    const of = (kind: string, people = false) => unread.filter(m => m.kind === kind && (m.attachment === 'people') === people).length;
    return { group, children, videos: of('video'), people: of('image', true), albums: of('document', true), images: of('image'), documents: of('document'), voices: of('audio') };
  }
  /** What is still to be read, in the order it was said. What has become too old for that is settled. */
  private waiting(now: number) {
    const pending = this.store.pending(this.chatIds);
    const stale = new Set(pending.filter(m => saidAt(m) < now - this.config.alertMaxAgeHours * 3600000).map(m => m.id));
    if (stale.size) this.store.transaction(() => this.store.markAnalyzed([...stale]));
    for (const id of stale) this.failed.delete(id);
    return pending.filter(m => !stale.has(m.id));
  }
  /** Whether a message is still to be told what its attachment says. After the wait it is read as it is, and once more when its attachment has been. */
  private awaitsAttachment(m: Message, now: number) {
    return this.reads.has(m.kind) && m.attachment === 'waiting' && now < m.attachment_at! + ATTACHMENT_WAIT;
  }
  async analyzePending(at?: number) {
    if (this.analyzing) return;
    this.analyzing = true;
    // A pass that catches up with days may itself take an hour.
    const clock = () => at ?? Date.now();
    try {
      // With nothing left to read, only asking tells whether an outage is over.
      if (!this.waiting(clock()).length && this.store.get('model:failingSince', null) !== null) await this.modelAway(null, clock());
      const failures = new Map<string, unknown>(), held = new Set<string>(), skipped = new Set<string>();
      const next = (now: number) => {
        // What follows an attachment in its chat waits with it: it may answer or call off what that says.
        const unread = new Set<string>();
        return this.waiting(now).find(m => {
          if (this.awaitsAttachment(m, now)) unread.add(m.chat_id);
          return !unread.has(m.chat_id) && !held.has(m.chat_id) && !skipped.has(`${m.id}:${m.revision}`) && now >= (this.faults(m)?.retryAt ?? 0);
        });
      };
      // One message at a time, in the order they were said across all groups. Each is read
      // against what the one before it has told, so a cancellation finds its notice and an
      // answer its question, however close together they were written. What arrives or is
      // corrected meanwhile takes its place in that order. Only a chat that waits for an
      // attachment is passed over, and the others go on.
      for (;;) {
        const now = clock();
        const message = next(now);
        const group = message && this.groups.find(g => g.id === message.chat_id);
        if (!message || !group) break;
        try {
          // Include a small recent conversation window so replies/corrections have context.
          // Of two messages in one second the first to arrive is earlier, once it has been read.
          const start = saidAt(message);
          const earlier = this.store.db.prepare(`SELECT * FROM messages WHERE chat_id=? AND id<>? AND text<>? AND coalesce(edited_at,timestamp)>=? AND (coalesce(edited_at,timestamp)<? OR (coalesce(edited_at,timestamp)=? AND analyzed=1 AND rowid<(SELECT rowid FROM messages WHERE id=?)))
            ORDER BY coalesce(edited_at,timestamp) DESC,rowid DESC LIMIT 15`)
            .all(group.id, message.id, PEOPLE_PHOTO, start - 6 * 3600000, start, start, message.id) as unknown as Message[];
          // A picture or document full of text is cut, for the words under it come first, and so is a long talk.
          const context = earlier.reverse().map(m => m.kind !== 'text' ? { ...m, text: m.text.slice(0, 1999) } : m).filter(m => m.text.length < 2000);
          // Its chat may be about to wait for an attachment, and "Cancelled, sorry!" to stand behind that.
          const held = this.waiting(now).some(m => m.chat_id === group.id && this.awaitsAttachment(m, now));
          const later = this.store.saidAfter([message], this.config.chunkCharacters, held);
          // A message larger than one model call is split. Every fragment is analysed and
          // their findings are collected into one decision, so an action in the first part
          // and an unrelated one in the last both survive, and neither is published until
          // the whole message has been read.
          const analyses: Analysis[] = [];
          for (const fragment of chunkMessages([message], this.config.chunkCharacters)) {
            // Asked anew each time: this group or another may have been turned off meanwhile.
            if (!this.chatIds.includes(group.id)) throw new StaleMessage();
            analyses.push(await this.model.analyze(fragment, { ...this.context(group, now), knownEvents: this.shownEvents(group, now) }, context, later));
          }
          // A history sync delivers the newest messages first: what was said before this one, and
          // has only now arrived, is read before it.
          if (next(now)?.id !== message.id) throw new StaleMessage();
          this.store.transaction(() => {
            // Selection and alert permission are read here, not captured before the model
            // ran: a group unfollowed or muted while it was running must not be published.
            const current = this.groups.find(g => g.id === group.id);
            if (!current) throw new StaleMessage();
            // The work was computed against these exact revisions. If any was edited or
            // completed while the model was running, the result is abandoned and the
            // corrected text is left pending for a fresh analysis.
            if (!this.store.complete(message, [...context, ...later])) throw new StaleMessage();
            for (const analysis of analyses) this.record(group, analysis, now);
            if (!current.alerts || !this.recipients.length) return;

            // Identified by what the decision was computed from rather than by what the model
            // called it: wording varies between fragments and between attempts and cannot be
            // identity. Re-running a message that never committed cannot deliver twice.
            const decision = hash(`${group.id}:${message.id}:${message.revision}`);
            for (const [ordinal, finding] of this.decide(message, analyses, this.audience(current), now).entries()) {
              this.tell(current, finding, `alert:${decision}:${ordinal}`, message, now);
            }
          });
          this.failed.delete(message.id);
          failures.delete(message.id);
          this.modelAnswered();
        } catch (error) {
          // It lost a race with an edit or an earlier message, and is read anew where it belongs.
          if (error instanceof StaleMessage) continue;
          failures.set(message.id, error);
          // Nobody is read ahead of it while the model is away, so when it comes back everything
          // is still read in order.
          if (await this.modelAway(error, clock())) break;
          const count = (this.faults(message)?.count ?? 0) + 1, waited = count >= 3;
          // What follows in its chat waits for it, or a correction would be read before what it
          // corrects. One the model can never read must not silence its chat, so the wait ends
          // after three failures. From then on it is tried ever more rarely, up to once an hour:
          // each try is paid for. A model that was away and is there now has only just come
          // back, and is asked again at once.
          if (waited) skipped.add(`${message.id}:${message.revision}`);
          else if (!(error instanceof ModelUnavailable)) held.add(group.id);
          this.failed.set(message.id, { revision: message.revision, count, retryAt: waited ? clock() + Math.min(3600, this.config.alertPollSeconds * 2 ** (count - 3)) * 1000 : 0 });
        }
      }
      if (failures.size) throw new AggregateError(failures.values(), 'One or more group analyses failed');
    } finally { this.analyzing = false; }
  }
  /**
   * Whether a request failed because the model does not answer at all, rather than over what it
   * was asked: a long message may time out, and a server may fail on one text again and again.
   * A question nobody can fail on tells them apart, and tells when an outage is over.
   */
  async modelAway(error: unknown, now = Date.now()) {
    const known = this.store.get<number | null>('model:failingSince', null) !== null;
    if (!known && !silent(error)) return false;
    try { await this.model.searchTerms('проверка связи'); } catch {
      if (!known) this.store.set('model:failingSince', now);
      return true;
    }
    this.modelAnswered();
    return false;
  }
  private modelAnswered() { if (this.store.get('model:failingSince', null) !== null) this.store.set('model:failingSince', null); }
  /** What a finding changes about a known event, or nothing when the model plainly said so. */
  private changeIn(finding: Finding) {
    return finding.change?.trim() || (finding.changed.length ? finding.detail : '');
  }
  /**
   * More of what parents say about a matter they raised. It is news again only as an
   * emergency: the first one while nobody has answered, or one that follows an answer. One
   * heard late, and said before the answer, has to say something the parents were not told.
   */
  private talk(finding: Finding, event: FamilyEvent, at: number) {
    return finding.basis === 'report' && event.basis !== 'announcement' && !(finding.priority === 'urgent' && (event.basis === 'answered' ? at >= event.saidAt || !!this.changeIn(finding) : !event.urgent));
  }
  /** Staff speaking for the first time to what parents raised. */
  private answers(finding: Finding, event: FamilyEvent) { return finding.basis !== 'report' && event.basis === 'report'; }
  private said(finding: Finding, text: string) { return text && finding.basis === 'report' ? `${text}\nСо слов родителей.` : text; }
  /**
   * What one message has to tell. A trip called off leaves nothing to do and is still news,
   * so what bears on an event this group's parents know is weighed against it in tell();
   * anything else has to be clear and worth telling by itself.
   */
  private decide(message: Message, analyses: Analysis[], audience: string[], now: number): Finding[] {
    const known = this.knownEvents(now);
    const decided: { finding: Finding; told: boolean }[] = [];
    // Fragments of one long notice often report the same action in different words. Only
    // another fragment's report is dropped: two findings of one reply are two things.
    const reported = new Set<string>();
    for (const analysis of analyses) {
      const fresh: string[] = [];
      for (const finding of analysis.findings) {
        // An open question is not news. Whatever settles it will be.
        if (finding.basis === 'question' || finding.priority === 'routine') continue;
        if (!finding.sources.includes(message.id)) continue; // Never alert on old context alone.
        // Compared by day, not by instant: a model given a date with no clock time
        // answers midnight, and every same-day notice would read as already expired.
        // An unparseable deadline suppresses nothing — the schema's offset pattern
        // accepts values Date.parse cannot read, and a malformed one is not evidence
        // that the notice has passed.
        const due = finding.dueAt ? Date.parse(finding.dueAt) : Number.NaN;
        if (Number.isFinite(due) && this.day(due) < this.day(now)) continue;
        // Last week's practice is not this week's, whatever the model matched. A change is
        // told either way, and needs its event to take back what is queued.
        const events = finding.event ? known.get(finding.event) : undefined;
        const over = !!events && !this.changeIn(finding) && Number.isFinite(due) && events.every(e => e.dueAt && this.day(e.dueAt) < this.day(now) && this.day(e.dueAt) !== this.day(due));
        const event = events && !over ? finding.event : null;
        const told = !!event && this.toldFor(events!, audience).length > 0;
        if (told) { decided.push({ finding, told }); continue; }
        if (!this.clear(finding)) continue;
        const action = finding.eventKey.trim().toLocaleLowerCase() || finding.title;
        if (reported.has(action)) continue;
        fresh.push(action);
        // Everything new in one message is told as one, and so is everything it says about
        // an event only another child's parents know.
        const first = decided.find(d => !d.told && d.finding.event === event);
        if (first) first.finding = this.together(first.finding, finding);
        else decided.push({ finding: { ...finding, event }, told });
      }
      for (const action of fresh) reported.add(action);
    }
    return decided.map(d => d.finding);
  }
  /**
   * Whether a finding is worth telling by itself. What parents saw or heard for themselves
   * asks nothing of anyone, and the model rates it important only when it matters.
   */
  private clear(finding: Finding) {
    return (finding.actionable || finding.basis === 'report') && finding.confidence >= this.config.alertMinConfidence;
  }
  /** Two new things told as one: a teacher's list of tasks is one message, not one per task. */
  private together(first: Finding, next: Finding): Finding {
    // When only one of them is hearsay, only its words may be marked as such.
    const mixed = first.basis !== next.basis;
    const text = (f: Finding) => mixed ? this.said(f, f.detail) : f.detail;
    return { ...first, detail: `${text(first)}\n• ${next.title}. ${text(next)}`, change: null, changed: [],
      dueAt: [first.dueAt, next.dueAt].filter(at => at !== null).sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null,
      priority: next.priority === 'urgent' ? 'urgent' : first.priority, basis: mixed ? 'announcement' : first.basis };
  }
  /**
   * Tells the parents about a finding, unless they already know. Silence needs a positive
   * match: the model tied the finding to an event they were told about and named no change,
   * and they were told for each of this group's children. Anything short of that is sent,
   * because a repeat is an annoyance and a silenced cancellation is a child at a shut school.
   * What parents raise themselves is told when it starts and when staff answers it.
   *
   * A queued message speaks for exactly one event, so that taking it back or changing it
   * never touches what another child's parents were told.
   */
  private tell(group: Group, finding: Finding, key: string, message: Message, now: number) {
    const at = saidAt(message);
    const due = finding.dueAt ? Date.parse(finding.dueAt) : Number.NaN;
    const dueAt = Number.isFinite(due) ? due : null;
    const urgent = finding.priority === 'urgent';
    const names = (children: string[]) => children.map(c => c.split('/')[0]!.trim()).join(', ');
    const send = (recipient: string, eventId: number, who: string, title: string, lines: string[], loud: boolean) =>
      this.store.enqueue(`${key}:${eventId}`, recipient, `${loud ? '🚨' : '🔔'} <b>${escapeHtml(`${who ? `${who}: ` : ''}${title}`)}</b>\n${escapeHtml(lines.join('\n'))}`, false, loud, now, 'HTML', eventId);
    const audience = this.audience(group);
    const events = (finding.event && this.knownEvents(now).get(finding.event)) || [];
    const untold = audience.filter(child => !events.some(e => !e.children.length || e.children.includes(child)));
    // A quarter past may be heard as noon, and nobody sees that in a text. It stays with the words
    // for as long as they are repeated.
    const say = (text: string) => text && message.kind === 'audio' ? `${this.said(finding, text)}\nИз голосового сообщения: время и имена могли расслышаться неверно.` : this.said(finding, text);
    const detail = say(finding.detail);
    // After an outage the news may be days old, and has to say so.
    const late = this.day(at) < this.day(now) ? [`Написано ${moment(this.config, at)}.`] : [];
    // The model read every version before it wrote, so its words may repeat any of them.
    const chats = [...new Set([...events.flatMap(e => e.chats), group.id])];
    if (events.length) this.store.mentionEvent(events[0]!.occurrence, now);
    if (!events.length || (untold.length && this.clear(finding))) {
      // In its own words, even when another child's parents know: that class may have been
      // asked for less, or for more.
      const children = events.length ? untold : audience;
      const id = this.store.addEvent({ occurrence: events[0]?.occurrence, title: finding.title, told: detail, children, chats, dueAt,
        basis: finding.basis === 'report' ? 'report' : 'announcement', urgent, saidAt: at }, now);
      for (const recipient of this.recipients) send(recipient, id, `${events.length ? 'Также ' : ''}${names(children)}`, finding.title, [detail, ...late], urgent);
    }
    for (const event of this.toldFor(events, audience)) {
      if (this.talk(finding, event, at)) continue;
      const answer = this.answers(finding, event);
      const emergency = finding.basis === 'report' && event.basis !== 'announcement';
      const whole = answer || emergency;
      const news = whole ? detail : say(this.changeIn(finding));
      if (!news) continue;
      const line = whole ? news : `Изменилось: ${news}`;
      const history = `${event.title}. ${event.told}`;
      // A strike called off in the kindergarten says nothing about the school: the children
      // this group speaks for go on with an event of their own, and the others keep theirs.
      const children = !audience.length ? event.children : event.children.length ? event.children.filter(child => audience.includes(child)) : audience;
      const others = event.children.filter(child => !children.includes(child));
      const id = this.store.addEvent({ occurrence: event.occurrence, title: finding.title, told: `${history}\n${line}`.slice(-3000), children, chats,
        dueAt: dueAt ?? event.dueAt,
        // An emergency reopens what was answered: the next answer is awaited, and told.
        basis: answer ? 'answered' : emergency ? 'report' : event.basis,
        urgent: urgent || (event.urgent && !answer), saidAt: Math.max(at, event.saidAt) }, now);
      for (const recipient of this.recipients) {
        // What is still queued is out of date. It leaves with its replacement, which then has
        // to stand on its own: this parent has not read the original.
        const withdrawn = this.store.withdraw(event.id, recipient);
        if (withdrawn && others.length) send(recipient, event.id, names(others), event.title, [event.told], withdrawn.urgent);
        send(recipient, id, names(children), finding.title, [...(withdrawn ? [news, `Раньше: ${history}`] : [line]), ...late], urgent || !!withdrawn?.urgent);
      }
      this.store.narrowEvent(event.id, others);
    }
  }
  async ask(question: string) {
    const terms = await this.digestModel.searchTerms(question);
    const found = new Map<string, Message>();
    for (const query of [question, ...terms]) for (const m of this.store.search(query, this.chatIds, 12)) found.set(m.id, m);
    const messages = [...found.values()].slice(0, 50);
    // Keep retrieval bounded; disclose when only part of the matching history fits.
    const chunks = chunkMessages(messages, this.config.chunkCharacters * 2);
    const selected = chunks[0] || [];
    const result = await this.digestModel.answer(question, selected, this.context());
    const sources = result.sources.map(id => this.store.source(id, this.chatIds)).filter((m): m is Message => !!m);
    return { ...result, sources, text: `${result.answer}${chunks.length > 1 ? '\nПоказана часть найденных сообщений. Уточните запрос для более точного поиска.' : ''}` };
  }
  topics(query = '') {
    const rows = this.store.db.prepare('SELECT chat_id,created_at,result FROM analyses ORDER BY created_at DESC LIMIT 100').all();
    return rows.filter(r => this.chatIds.includes(r.chat_id as string)).map(r => ({ chatId: r.chat_id, createdAt: r.created_at, ...JSON.parse(r.result as string) }))
      .filter(r => !query || JSON.stringify(r).toLocaleLowerCase().includes(query.toLocaleLowerCase())).slice(0, 20);
  }
}
