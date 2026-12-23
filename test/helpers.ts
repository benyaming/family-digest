import { Store } from '../src/db.js';
import { validateConfig } from '../src/config.js';
import { FamilyService } from '../src/service.js';
import { ModelUnavailable, type Analysis, type Model, type Message } from '../src/types.js';

export const now = Date.parse('2026-09-07T12:00:00Z');
export const group = 'kids@g.us';
export const fixture = (id: string, extra = {}) => ({ chatId: group, externalId: id, sender: 'המורה', timestamp: now - 60000, text: 'מחר טיול, להביא מים וכובע', ...extra });
export function analysis(messages: Message[]): Analysis {
  return { overview: 'Завтра экскурсия.', findings: messages.length ? [{ title: 'Подготовиться к экскурсии', detail: 'Взять воду и головной убор.', priority: 'important', actionable: true, confidence: 0.95,
    eventKey: 'class-trip-2026-09-08', dueAt: '2026-09-08T07:00:00+03:00', sources: [messages.at(-1)!.id],
    event: null, changed: [], change: null, basis: 'announcement' }] : [], memories: [] };
}
/** What the real model is told to do with a repeat: name the known event and report no change. */
export function recognise(result: Analysis, context: unknown): Analysis {
  const known = (context as { knownEvents?: { id: string; told: { title: string }[] }[] }).knownEvents ?? [];
  for (const finding of result.findings) finding.event = known.find(e => e.told.some(t => t.title === finding.title))?.id ?? null;
  return result;
}
/** A model that answers nobody while `down()` holds. */
export const reachable = (down: () => boolean, model: Partial<Model> = {}): Partial<Model> => {
  const guard = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => async (...args: A) => { if (down()) throw new ModelUnavailable('down'); return call(...args); };
  return { ...model, analyze: guard(model.analyze ?? (async () => ({ overview: '', memories: [], findings: [] }))), searchTerms: guard(async () => []) };
};
export const digest: Model['digest'] = async notes => ({
  actions: notes.flatMap(n => n.findings.map(f => ({ who: null, text: `${f.title}: ${f.detail}` }))),
  groups: notes.map((n, i) => ({ group: i + 1, summary: n.overviews.join(' ') })),
});
export function setup(overrides: Partial<Model> = {}, config = {}) {
  const store = new Store(':memory:');
  const model: Model = { analyze: async messages => analysis(messages), digest, searchTerms: async () => ['טיול'], extractFacts: async () => ({ facts: [] }), answer: async (_q, messages) => ({ answer: messages.length ? 'Завтра экскурсия.' : 'Недостаточно данных.', sources: messages.map(m => m.id) }), ...overrides };
  // A digest every day, so that a test may count days without minding which they are.
  const service = new FamilyService(store, validateConfig({ skipRestDays: false, groups: [{ id: group, name: 'Класс', children: ['Ребёнок'] }], ...config }), model, ['111', '222']);
  return { store, model, service };
}
