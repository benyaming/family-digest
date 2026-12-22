import { hash, Store } from './db.js';
import type { Config, Group } from './config.js';
import { escapeHtml } from './menu.js';
import { ReplyError, type Analysis, type DigestGroup, type FamilyEvent, type Finding, type IncomingMessage, type Message, type Model } from './types.js';

const UNREAD = ['image', 'video', 'document', 'audio'];
/** A unit whose messages changed under it while the model was running. */
class StaleUnit extends Error {}
/** What the findings of one unit have led to so far. */
interface Batch {
  unit: Message[]; now: number;
  /** Event keys of what this batch announced first, and the occurrence each became. */
  created: Map<string, string>;
  /** Events written by this batch, which the model has not compared anything with, and on whose word. */
  written: Map<number, Finding['basis']>;
}
/** Something to tell, the position in its unit of the message that said it, and every event key it covers. */
interface Decision { finding: Finding; at: number; keys: Set<string>; told: boolean }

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
export function isQuiet(c: Config, now: number): boolean {
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: c.timezone, hour: '2-digit', hourCycle: 'h23' }).format(now));
  const { start, end } = c.quietHours;
  return start === end ? false : start < end ? hour >= start && hour < end : hour >= start || hour < end;
}
export class FamilyService {
  private analyzing = false;
  private summaries = new Map<string, Promise<{ text: string; messageCount: number; from: number; to: number }>>();
  constructor(public store: Store, public config: Config, public model: Model, public recipients: string[] = []) {}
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
  /** Read for every unit, so a notice alerted from one group is known when the next group is read. */
  private knownEvents(now: number) {
    const occurrences = new Map<string, FamilyEvent[]>();
    for (const e of this.store.openEvents(now)) occurrences.set(`e${e.occurrence}`, [...(occurrences.get(`e${e.occurrence}`) ?? []), e]);
    return occurrences;
  }
  /** Whose parents a group speaks to. One with nobody assigned speaks to the whole family. */
  private audience(group: Group) { return group.children.length ? group.children : this.family.map(kid => kid.name); }
  /** The events that already told something for one of these children. */
  private toldFor(events: FamilyEvent[], audience: string[]) {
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
  private day(at: number) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: this.config.timezone, dateStyle: 'short' }).format(at);
  }
  formatSource(message: Message) {
    const group = this.groups.find(g => g.id === message.chat_id)?.name || message.chat_id;
    const date = new Intl.DateTimeFormat('ru-RU', { timeZone: this.config.timezone, dateStyle: 'short', timeStyle: 'short' }).format(message.timestamp);
    return `${group} · ${date} · ${message.sender}\n${message.text}`;
  }
  private record(group: Group, analysis: Analysis, now: number) {
    this.store.db.prepare('INSERT INTO analyses(chat_id,created_at,result) VALUES(?,?,?)').run(group.id, now, JSON.stringify(analysis));
    for (const memory of analysis.memories) this.store.remember(`${group.id}:${memory.key}`, memory.value, false, memory.sources, now);
  }
  async summarize(from: number, to: number, filter?: string) {
    const key = `${from}:${to}:${filter || ''}`;
    const existing = this.summaries.get(key);
    if (existing) return existing;
    const run = this.buildSummary(from, to, filter);
    this.summaries.set(key, run);
    try { return await run; } finally { this.summaries.delete(key); }
  }
  private async buildSummary(from: number, to: number, filter?: string) {
    if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) throw new ReplyError('Некорректный период.');
    const groups = this.selectGroups(filter);
    const messages = this.store.messages(from, to, groups.map(g => g.id), this.config.maxSummaryMessages + 1);
    if (messages.length > this.config.maxSummaryMessages) throw new ReplyError('Слишком много сообщений. Выберите более короткий период.');
    const date = (ts: number) => new Intl.DateTimeFormat('ru-RU', { timeZone: this.config.timezone, dateStyle: 'short', timeStyle: 'short' }).format(ts);
    const notes: DigestGroup[] = [];
    for (const group of groups) {
      const selected = messages.filter(m => m.chat_id === group.id);
      if (!selected.length) continue;
      const note: DigestGroup = { group: group.name, children: group.children, overviews: [], findings: [] };
      for (const chunk of chunkMessages(selected, this.config.chunkCharacters)) {
        const analysis = await this.model.analyze(chunk, this.context(group, to));
        this.store.transaction(() => this.record(group, analysis, Date.now()));
        note.overviews.push(analysis.overview);
        note.findings.push(...analysis.findings.map(({ title, detail, actionable, dueAt }) => ({ title, detail, actionable, dueAt })));
      }
      notes.push(note);
    }
    const parts = [`Сводка · ${date(from)} — ${date(to)}`];
    if (!messages.length) parts.push('За этот период в сохранённой истории сообщений нет.');
    else {
      const digest = await this.model.digest(notes, this.context(undefined, to));
      if (digest.actions.length) parts.push('\nСделать', ...digest.actions.map(a => `☐ ${a.who ? `${a.who}: ` : ''}${a.text}`));
      const told = digest.groups.filter(g => notes[g.group - 1]);
      if (told.length) parts.push('\nВ группах', ...told.map(g => `• ${notes[g.group - 1]!.group}: ${g.summary}`));
      if (!digest.actions.length && !told.length) parts.push('Ничего важного.');
      const unread = messages.filter(m => UNREAD.includes(m.kind)).length;
      if (unread) parts.push(`\nВложений не прочитано: ${unread}`);
    }
    return { text: parts.join('\n'), messageCount: messages.length, from, to };
  }
  /**
   * Groups pending messages into units of work. A unit owns whole messages, never parts of
   * one: a message too large for a single model call gets a unit to itself, and its
   * fragments are that unit's internal business. The unit is the transaction boundary, so
   * what it decides is published together or not at all.
   */
  private planUnits(messages: Message[], max: number): Message[][] {
    const units: Message[][] = [];
    let unit: Message[] = [], size = 0;
    for (const message of messages) {
      const length = JSON.stringify(message).length;
      if (length > max) {
        if (unit.length) { units.push(unit); unit = []; size = 0; }
        units.push([message]);
        continue;
      }
      if (size + length > max && unit.length) { units.push(unit); unit = []; size = 0; }
      unit.push(message); size += length;
    }
    if (unit.length) units.push(unit);
    return units;
  }

  async analyzePending(now = Date.now()) {
    if (this.analyzing) return;
    this.analyzing = true;
    try {
      const pending = this.store.pending(this.chatIds);
      const stale = pending.filter(m => m.timestamp < now - this.config.alertMaxAgeHours * 3600000);
      this.store.transaction(() => this.store.markAnalyzed(stale.map(m => m.id)));
      const failures: unknown[] = [];
      // Read in the order it was said, across groups: after a backlog, the original in one
      // group must not be read after its cancellation in another. A unit is therefore a run
      // of one group's messages that no other group interrupts.
      const runs: { group: Group; messages: Message[] }[] = [];
      for (const message of pending.filter(m => !stale.includes(m)).sort((a, b) => a.timestamp - b.timestamp)) {
        const group = this.groups.find(g => g.id === message.chat_id);
        if (!group) continue;
        if (runs.at(-1)?.group.id === group.id) runs.at(-1)!.messages.push(message);
        else runs.push({ group, messages: [message] });
      }
      const work = runs.flatMap(({ group, messages }) => this.planUnits(messages, this.config.chunkCharacters).map(unit => ({ group, unit })));
      for (const { group, unit } of work) {
        try {
          // Include a small recent conversation window so replies/corrections have context.
          const start = Math.min(...unit.map(m => m.timestamp));
          const earlier = this.store.db.prepare('SELECT * FROM messages WHERE chat_id=? AND timestamp>=? AND timestamp<? ORDER BY timestamp DESC,id DESC LIMIT 15')
            .all(group.id, start - 6 * 3600000, start) as unknown as Message[];
          const context = earlier.filter(m => m.text.length < 2000);
          // A message larger than one model call is split here, inside the unit. Every
          // fragment is analysed and their findings are collected into one decision, so an
          // action in the first part and an unrelated one in the last both survive, and
          // neither is published until the whole message has been read.
          const analyses: Analysis[] = [];
          // Compared with what was told for this group's children. What another child's
          // parents know only helps to recognise the event.
          const knownEvents = [...this.knownEvents(now)].map(([id, events]) => {
            const own = this.toldFor(events, this.audience(group));
            return { id, told: (own.length ? own : events).map(e => ({ children: e.children, title: e.title, text: e.told, basis: e.basis,
              saidAt: e.saidAt, dueAt: e.dueAt && new Date(e.dueAt).toISOString() })) };
          });
          for (const fragment of chunkMessages(unit, this.config.chunkCharacters)) {
            analyses.push(await this.model.analyze(fragment, { ...this.context(group, now), knownEvents }, context));
          }
          this.store.transaction(() => {
            // Selection and alert permission are read here, not captured before the model
            // ran: a group unfollowed or muted while it was running must not be published.
            const current = this.groups.find(g => g.id === group.id);
            if (!current) throw new StaleUnit();
            // The work was computed against these exact revisions. If any was edited or
            // completed while the model was running, the whole unit is abandoned and the
            // corrected text is left pending for a fresh analysis.
            if (!this.store.completeUnit(unit.map(m => ({ id: m.id, revision: m.revision })),
              context.map(m => ({ id: m.id, revision: m.revision })))) {
              throw new StaleUnit();
            }
            for (const analysis of analyses) this.record(group, analysis, now);
            if (!current.alerts || !this.recipients.length) return;

            // One decision per unit, identified by what it was computed from rather than by
            // what the model called it: the group and the exact revisions it read. Model
            // wording varies between fragments and between attempts and cannot be identity.
            const decision = hash(`${group.id}:${unit.map(m => `${m.id}:${m.revision}`).join(',')}`);
            // Keyed by the decision, so re-running a unit that never committed cannot
            // deliver the same notice twice.
            const batch: Batch = { unit, now, created: new Map(), written: new Map() };
            for (const [ordinal, item] of this.decide(unit, analyses, this.audience(current), now).entries()) this.tell(current, item, `alert:${decision}:${ordinal}`, batch);
          });
        } catch (error) {
          // A unit that lost its race is not a failure worth reporting: its messages are
          // still pending and the corrected text will be analysed on the next pass.
          if (!(error instanceof StaleUnit)) failures.push(error);
        }
      }
      if (failures.length) throw new AggregateError(failures, 'One or more group analyses failed');
    } finally { this.analyzing = false; }
  }
  /** What a finding changes about a known event, or nothing when the model plainly said so. */
  private changeIn(finding: Finding) {
    return finding.change?.trim() || (finding.changed.length ? finding.detail : '');
  }
  /**
   * More of what parents say about a matter they raised. It is news again only as an
   * emergency: the first one while nobody has answered, or one that follows an answer.
   */
  private talk(finding: Finding, event: FamilyEvent) {
    return finding.basis === 'report' && event.basis !== 'announcement' && !(finding.priority === 'urgent' && (event.basis === 'answered' || !event.urgent));
  }
  /** Staff speaking for the first time to what parents raised. */
  private answers(finding: Finding, event: FamilyEvent) { return finding.basis !== 'report' && event.basis === 'report'; }
  private said(finding: Finding, text: string) { return text && finding.basis === 'report' ? `${text}\nСо слов родителей.` : text; }
  /**
   * What one unit has to tell, in the order it was said. A trip called off leaves nothing to
   * do and is still news, so what bears on an event this group's parents know is weighed
   * against it in tell(); anything else has to be clear and worth telling by itself.
   */
  private decide(unit: Message[], analyses: Analysis[], audience: string[], now: number): Decision[] {
    const known = this.knownEvents(now);
    const found: Decision[] = [];
    // Fragments of one long notice often report the same action in different words. Only
    // another fragment's report is dropped: two findings of one reply are two things.
    const reported = new Set<string>();
    for (const analysis of analyses) {
      const fresh: string[] = [];
      for (const finding of analysis.findings) {
        // An open question is not news. Whatever settles it will be.
        if (finding.basis === 'question' || finding.priority === 'routine') continue;
        // Compared by day, not by instant: a model given a date with no clock time
        // answers midnight, and every same-day notice would read as already expired.
        // An unparseable deadline suppresses nothing — the schema's offset pattern
        // accepts values Date.parse cannot read, and a malformed one is not evidence
        // that the notice has passed.
        const due = finding.dueAt ? Date.parse(finding.dueAt) : Number.NaN;
        if (Number.isFinite(due) && this.day(due) < this.day(now)) continue;
        const at = unit.findLastIndex(m => finding.sources.includes(m.id));
        if (at < 0) continue; // Never alert on old context alone.
        // Last week's practice is not this week's, whatever the model matched. A change is
        // told either way, and needs its event to take back what is queued.
        const events = finding.event ? known.get(finding.event) : undefined;
        const over = !!events && !this.changeIn(finding) && Number.isFinite(due) && events.every(e => e.dueAt && this.day(e.dueAt) < this.day(now) && this.day(e.dueAt) !== this.day(due));
        const event = events && !over ? finding.event : null;
        const told = !!event && this.toldFor(events!, audience).length > 0;
        const key = finding.eventKey.trim().toLocaleLowerCase();
        if (!told) {
          if (!this.clear(finding)) continue;
          const action = `${at}:${key || finding.sources.slice().sort().join(',')}`;
          if (reported.has(action)) continue;
          fresh.push(action);
        }
        found.push({ finding: { ...finding, event }, at, keys: new Set(key ? [key] : []), told });
      }
      for (const action of fresh) reported.add(action);
    }
    // The model lists what is urgent first; what happened last has to be told last.
    found.sort((a, b) => a.at - b.at);
    const decided: Decision[] = [];
    for (const next of found) {
      // One message for everything new in one post, and for everything another child's
      // parents already know about one event.
      const { event } = next.finding;
      const first = next.told ? undefined : decided.find(d => !d.told && d.finding.event === event && (!!event || d.at === next.at));
      if (!first) { decided.push(next); continue; }
      first.finding = this.together(first.finding, next.finding);
      for (const key of next.keys) first.keys.add(key);
    }
    return decided;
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
   * Findings are told one after another, each against what the one before it left.
   *
   * A queued message speaks for exactly one event, so that taking it back or changing it
   * never touches what another child's parents were told.
   */
  private tell(group: Group, { finding, keys }: Decision, key: string, { unit, now, created, written }: Batch) {
    const due = finding.dueAt ? Date.parse(finding.dueAt) : Number.NaN;
    const dueAt = Number.isFinite(due) ? due : null;
    const urgent = finding.priority === 'urgent';
    const names = (children: string[]) => children.map(c => c.split('/')[0]!.trim()).join(', ');
    const send = (recipient: string, eventId: number, who: string, title: string, lines: string[], loud: boolean) =>
      this.store.enqueue(`${key}:${eventId}`, recipient, `${loud ? '🚨' : '🔔'} <b>${escapeHtml(`${who ? `${who}: ` : ''}${title}`)}</b>\n${escapeHtml(lines.join('\n'))}`, false, loud, now, 'HTML', eventId);
    const audience = this.audience(group);
    // An edited message says what it says as of now, whatever its timestamp.
    const saidAt = Math.max(...unit.filter(m => finding.sources.includes(m.id)).map(m => m.revision > 1 ? now : m.timestamp));
    // Something this very batch announced has no id the model could have named.
    const occurrence = finding.event ?? [...keys].map(k => created.get(k)).find(Boolean);
    const events = (occurrence && this.knownEvents(now).get(occurrence)) || [];
    const untold = audience.filter(child => !events.some(e => !e.children.length || e.children.includes(child)));
    const detail = this.said(finding, finding.detail);
    if (events.length) this.store.mentionEvent(events[0]!.occurrence, now);
    if (!events.length || (untold.length && this.clear(finding))) {
      // In its own words, even when another child's parents know: that class may have been
      // asked for less, or for more.
      const children = events.length ? untold : audience;
      const id = this.store.addEvent({ occurrence: events[0]?.occurrence, title: finding.title, told: detail, children, dueAt,
        basis: finding.basis === 'report' ? 'report' : 'announcement', urgent, saidAt }, now);
      if (!events.length) for (const k of keys) created.set(k, `e${id}`);
      written.set(id, finding.basis);
      for (const recipient of this.recipients) send(recipient, id, `${events.length ? 'Также ' : ''}${names(children)}`, finding.title, [detail], urgent);
    }
    for (const event of this.toldFor(events, audience)) {
      if (this.talk(finding, event)) continue;
      const answer = this.answers(finding, event);
      const emergency = finding.basis === 'report' && event.basis !== 'announcement';
      // The model named no change against what it knew. It did not know what this batch has
      // written: a correction of a new notice, or staff's last word on what a parent just said.
      const word = written.get(event.id);
      const unseen = !!word && (!finding.event || (word === 'report' && finding.basis !== 'report' && !this.changeIn(finding)));
      const whole = answer || emergency || unseen;
      const news = whole ? detail : this.said(finding, this.changeIn(finding));
      if (!news) continue;
      const line = whole ? news : `Изменилось: ${news}`;
      const history = `${event.title}. ${event.told}`;
      // A strike called off in the kindergarten says nothing about the school: the children
      // this group speaks for go on with an event of their own, and the others keep theirs.
      const children = !audience.length ? event.children : event.children.length ? event.children.filter(child => audience.includes(child)) : audience;
      const others = event.children.filter(child => !children.includes(child));
      const id = this.store.addEvent({ occurrence: event.occurrence, title: finding.title, told: `${history}\n${line}`.slice(-3000), children,
        dueAt: dueAt ?? event.dueAt,
        // An emergency reopens what was answered: the next answer is awaited, and told.
        basis: answer ? 'answered' : emergency ? 'report' : event.basis,
        urgent: urgent || (event.urgent && !answer), saidAt: Math.max(saidAt, event.saidAt) }, now);
      written.set(id, finding.basis);
      for (const recipient of this.recipients) {
        // What is still queued is out of date. It leaves with its replacement, which then has
        // to stand on its own: this parent has not read the original.
        const withdrawn = this.store.withdraw(event.id, recipient);
        if (withdrawn && others.length) send(recipient, event.id, names(others), event.title, [event.told], withdrawn.urgent);
        send(recipient, id, names(children), finding.title, withdrawn ? [news, `Раньше: ${history}`] : [line], urgent || !!withdrawn?.urgent);
      }
      this.store.narrowEvent(event.id, others);
    }
  }
  async ask(question: string) {
    const terms = await this.model.searchTerms(question);
    const found = new Map<string, Message>();
    for (const query of [question, ...terms]) for (const m of this.store.search(query, this.chatIds, 12)) found.set(m.id, m);
    const messages = [...found.values()].slice(0, 50);
    // Keep retrieval bounded; disclose when only part of the matching history fits.
    const chunks = chunkMessages(messages, this.config.chunkCharacters * 2);
    const selected = chunks[0] || [];
    const result = await this.model.answer(question, selected, this.context());
    const sources = result.sources.map(id => this.store.source(id, this.chatIds)).filter((m): m is Message => !!m);
    return { ...result, sources, text: `${result.answer}${chunks.length > 1 ? '\nПоказана часть найденных сообщений. Уточните запрос для более точного поиска.' : ''}` };
  }
  topics(query = '') {
    const rows = this.store.db.prepare('SELECT chat_id,created_at,result FROM analyses ORDER BY created_at DESC LIMIT 100').all();
    return rows.filter(r => this.chatIds.includes(r.chat_id as string)).map(r => ({ chatId: r.chat_id, createdAt: r.created_at, ...JSON.parse(r.result as string) }))
      .filter(r => !query || JSON.stringify(r).toLocaleLowerCase().includes(query.toLocaleLowerCase())).slice(0, 20);
  }
}
