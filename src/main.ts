import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import pino from 'pino';
import { loadConfig, loadEnv } from './config.js';
import { Store } from './db.js';
import { JsonModel } from './llm.js';
import { FamilyService } from './service.js';
import { Telegram } from './telegram.js';
import { WhatsApp } from './whatsapp.js';
import { AttachmentReader, DocumentModel, PictureModel, VoiceModel } from './attachments.js';
import { Scheduler } from './scheduler.js';
import { watchOutages } from './outage.js';
import { buildApi } from './api.js';

process.umask(0o077);
const log = pino({ level: process.env.LOG_LEVEL || 'info' });
const config = loadConfig(), env = loadEnv();
mkdirSync(env.dataDir, { recursive: true, mode: 0o700 });
chmodSync(env.dataDir, 0o700);
const store = new Store(join(env.dataDir, 'family.sqlite'));
store.set('model:configured', !!env.llmModel);
store.set('telegram:configured', !!env.telegramToken);
const model = new JsonModel(env);
// Asked for other things than the model of the alerts, also when it is the same one.
const digestModel = new JsonModel(env.digestModel || env.digestReasoningEffort ? { ...env, llmModel: env.digestModel || env.llmModel, llmReasoningEffort: env.digestReasoningEffort } : env, fetch, true);
const service = new FamilyService(store, config, model, env.telegramChats, digestModel);
const readers = [
  ...(env.visionModel ? [new AttachmentReader(service, 'image', new PictureModel(env, fetch, store.withheld), log), new AttachmentReader(service, 'document', new DocumentModel(new PictureModel(env, fetch, store.withheld)), log)] : []),
  ...(env.speechModel ? [new AttachmentReader(service, 'audio', new VoiceModel(env), log)] : []),
];
service.reads = new Set(readers.map(r => r.kind));
const whatsapp = new WhatsApp(service, log.child({ component: 'whatsapp' }));
const telegram = new Telegram(service, env, fetch, whatsapp), scheduler = new Scheduler(service);
const api = buildApi(service, env.apiToken, whatsapp);
whatsapp.onConnected = () => track(telegram.announceLinked());
let stopping = false, working = false;
const tasks = new Set<Promise<unknown>>();
const track = (p: Promise<unknown>) => { tasks.add(p); void p.catch(() => {}).finally(() => tasks.delete(p)); };
async function work() {
  if (working || stopping) return;
  working = true;
  try {
    // An alert this old is not sent any more, and nothing is kept for longer, even when reading was turned off.
    store.expireAttachments(Date.now() - config.alertMaxAgeHours * 3600000);
    if (env.llmModel) {
      try {
        await service.analyzePending();
        store.set('worker:lastSuccess', new Date().toISOString());
        store.set('worker:error', null);
      } catch {
        store.set('worker:error', 'Some group analyses failed; queued messages will be retried. Check model configuration/connectivity.');
        log.warn('Analysis failed; retrying on next tick. Details suppressed to protect message content.');
      }
      await scheduler.tick();
    }
    store.prune(config.retentionDays);
  } catch {
    store.set('worker:error', 'Analysis failed; queued messages will be retried. Check model configuration/connectivity.');
    log.warn('Analysis failed; retrying on next tick. Details suppressed to protect message content.');
  } finally { working = false; }
}
await api.listen({ host: env.host, port: env.port });
log.info({ port: env.port, groups: service.groups.length, modelConfigured: !!env.llmModel }, 'Family Brief started');
if (env.whatsappEnabled && store.get('wa:enabled', null) === null) store.set('wa:enabled', true);
if (store.get('wa:enabled', false)) await whatsapp.connect(); else store.set('wa:status', 'disabled');
track(telegram.publishCommands());
track(telegram.poll());
track(work());
const workerTimer = setInterval(() => track(work()), config.alertPollSeconds * 1000);
// On a timer of its own: catching up after an outage keeps the worker busy for a long time.
const outageTimer = setInterval(() => {
  try { watchOutages(service); } catch { log.warn('Outage check failed; retrying in a minute.'); }
}, 60000);
// On its own as well: a dozen photos of a party take minutes, and other chats need not wait for them.
const readerTimer = setInterval(() => { for (const reader of readers) track(reader.tick().catch(() => log.warn({ kind: reader.kind }, 'Reading attachments failed; retrying.'))); }, 5000);
const deliveryTimer = setInterval(() => track(telegram.deliver()), 2000);
async function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(workerTimer); clearInterval(outageTimer); clearInterval(readerTimer); clearInterval(deliveryTimer);
  telegram.stop(); whatsapp.stop(); for (const reader of readers) reader.stop();
  // Exit if an external model request fails to settle in the Docker grace period.
  const force = setTimeout(() => process.exit(1), 25000).unref();
  await api.close();
  await Promise.allSettled([...tasks]);
  store.close(); clearTimeout(force);
}
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
