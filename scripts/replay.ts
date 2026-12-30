/**
 * Replays stored history through the alert pipeline and prints what the parents would have
 * been told. It has no WhatsApp or Telegram client: the only outside call is to the model.
 *
 *   LLM_BASE_URL=… LLM_API_KEY=… LLM_MODEL=… npx tsx scripts/replay.ts HISTORY.sqlite OUT.sqlite FROM TO [--active | --digest]
 *
 * Nothing is known at FROM, so start before the first notice whose repeats matter.
 * HISTORY is a copy of the service database and is opened read-only; OUT must not exist. Rules
 * come from config.json or CONFIG_PATH, as they do for the service.
 * --active only analyses the moments in which the live service had found something to act on,
 * which is enough to compare what gets repeated and far cheaper than every message.
 * --digest writes the digest for the period instead.
 */
import { closeSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/db.js';
import { JsonModel } from '../src/llm.js';
import { isQuiet } from '../src/calendar.js';
import { loadConfig } from '../src/config.js';
import { FamilyService } from '../src/service.js';
import type { Analysis, Message } from '../src/types.js';

const [historyPath, outPath, fromText, toText, flag] = process.argv.slice(2);
if (!historyPath || !outPath || !fromText || !toText) throw new Error('Usage: replay.ts HISTORY.sqlite OUT.sqlite FROM TO [--active | --digest]');
const from = Date.parse(fromText), to = Date.parse(toText);
if (!Number.isFinite(from) || !Number.isFinite(to)) throw new Error('FROM and TO must be dates');

// OUT holds the family's messages, like the database of the service: a new file, and only ours.
process.umask(0o077);
closeSync(openSync(outPath, 'wx'));
const history = new DatabaseSync(historyPath, { readOnly: true });
const store = new Store(outPath);
const { LLM_BASE_URL = '', LLM_API_KEY = '', LLM_MODEL = '', LLM_JSON_MODE, LLM_REASONING_EFFORT } = process.env;
const model = new JsonModel({ llmBaseUrl: LLM_BASE_URL.replace(/\/$/, ''), llmApiKey: LLM_API_KEY, llmModel: LLM_MODEL, llmJsonMode: LLM_JSON_MODE !== 'false', llmReasoningEffort: LLM_REASONING_EFFORT }, fetch, flag === '--digest');
const config = loadConfig();
const service = new FamilyService(store, config, model, ['parent']);

for (const key of ['groups:selected', 'family:members']) {
  const row = history.prepare('SELECT value FROM kv WHERE key=?').get(key);
  if (row) store.set(key, JSON.parse(String(row.value)));
}
for (const m of history.prepare('SELECT key,value FROM memory WHERE confirmed=1').all()) store.remember(String(m.key), String(m.value), true);

if (!service.groups.length) throw new Error('No groups are configured in HISTORY or config.json');

const POLL = config.alertPollSeconds * 1000;
const activeAt = new Map<string, number[]>();
for (const row of history.prepare('SELECT chat_id,created_at,result FROM analyses WHERE created_at>=? AND created_at<?').all(from, to + 86400000)) {
  const result = JSON.parse(String(row.result)) as Analysis;
  if (!result.findings.some(f => f.priority !== 'routine')) continue;
  activeAt.set(String(row.chat_id), [...(activeAt.get(String(row.chat_id)) ?? []), Number(row.created_at)]);
}
// The live service read a message on the first poll after it arrived, plus the model's time.
const active = (m: Message) => (activeAt.get(m.chat_id) ?? []).some(at => at >= m.timestamp && at - m.timestamp < 3 * POLL);

// Older messages are context only, as they would have been on the day.
const rows = history.prepare('SELECT * FROM messages WHERE timestamp>=? AND timestamp<? ORDER BY timestamp,rowid').all(from - 6 * 3600000, to) as unknown as Message[];
const polls = new Map<number, Message[]>();
for (const m of rows) {
  const at = (Math.floor(m.timestamp / POLL) + 1) * POLL;
  polls.set(at, [...(polls.get(at) ?? []), m]);
}
const time = (at: number) => new Intl.DateTimeFormat('ru-RU', { timeZone: config.timezone, dateStyle: 'short', timeStyle: 'short' }).format(at);
const deliver = (at: number) => {
  for (const row of store.db.prepare('SELECT id,text,urgent FROM outbox WHERE sent_at IS NULL ORDER BY urgent DESC,rowid').all()) {
    if (!row.urgent && isQuiet(config, at)) continue;
    store.db.prepare('UPDATE outbox SET sent_at=? WHERE id=?').run(at, String(row.id));
    console.log(`${time(at)} SENT ${String(row.text).replace(/\n/g, ' / ')}`);
  }
};
const ingest = (batch: Message[]) => service.ingest(batch.map(m => ({ chatId: m.chat_id, externalId: m.external_id, sender: m.sender, timestamp: m.timestamp, text: m.text, kind: m.kind, historical: !!m.historical || m.timestamp < from })));
if (flag === '--digest') {
  for (const batch of polls.values()) ingest(batch);
  console.log((await service.summarize(from, to)).text);
  process.exit();
}
// Quiet hours end between messages too, so the queue is looked at every hour in between.
let clock = from;
const advance = (until: number) => { for (; clock < until; clock += 3600000) deliver(clock); };
let calls = 0, failures = 0, lastAnalysis = 0;
for (const [at, batch] of polls) {
  advance(at);
  ingest(batch);
  if (flag === '--active') {
    const skipped = batch.filter(m => !active(m));
    store.markAnalyzed(store.pending(service.chatIds).filter(p => skipped.some(m => m.chat_id === p.chat_id && m.external_id === p.external_id)).map(p => p.id));
  }
  deliver(at);
  if (!store.pending(service.chatIds).length) continue;
  try { await service.analyzePending(at); }
  catch (e) { failures++; console.log(`${time(at)} FAILED ${e instanceof AggregateError ? e.errors.map(String).join('; ') : String(e)}`); }
  for (const row of store.db.prepare('SELECT id,chat_id,result FROM analyses WHERE id>? ORDER BY id').all(lastAnalysis)) {
    lastAnalysis = Number(row.id); calls++;
    const name = service.groups.find(g => g.id === row.chat_id)?.name;
    for (const f of (JSON.parse(String(row.result)) as Analysis).findings) {
      if (f.priority === 'routine' || !f.actionable) continue;
      console.log(`${time(at)} FOUND ${name} | ${f.priority} ${f.confidence} ${f.basis} event=${f.event} changed=${f.changed.join('+') || '-'} | ${f.title} | ${f.detail} | ${f.change ?? ''}`);
    }
  }
  deliver(at);
}
advance(to);
deliver(to);
const sent = Number(store.db.prepare('SELECT count(*) n FROM outbox WHERE sent_at IS NOT NULL').get()!.n);
const queued = store.stats().pendingDelivery;
const events = Number(store.db.prepare('SELECT count(*) n FROM events').get()!.n);
console.log(`DONE analyses=${calls} failures=${failures} alerts=${sent} queued=${queued} events=${events}`);
store.close(); history.close();
