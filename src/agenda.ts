import type { Digest } from './types.js';

/** A message as it read when something was understood from it. */
export interface Source { id: string; revision: number }
/** What parents were told of that has a day of its own. It is kept until then, to remind them the evening before. */
export interface Planned { id: number; day: string; children: string[]; text: string; chats: string[]; sources: Source[] }
/** A finding a digest is written from. A shown one asks something of the family, and is told whatever the model makes of the rest. */
export interface Found extends Omit<Planned, 'id' | 'day'> { id: string; day: string | null; shown: boolean }
export type Told = Omit<Found, 'id'>;
/** What a digest does to the agenda once it is sent. Whatever was before `today` is over. */
export interface Plan { today: string; add: Omit<Planned, 'id'>[]; drop: number[] }

/** The id the digest model knows an item of the agenda by. */
export const knownId = (item: Pick<Planned, 'id'>) => `k${item.id}`;
/** Two sets of children with nobody in common. A group nobody is assigned to speaks to everyone. */
const strangers = (a: string[], b: string[]) => a.length > 0 && b.length > 0 && !a.some(child => b.includes(child));
/** Whether what is said to these children is said to all of those. */
const speaksFor = (these: string[], those: string[]) => !these.length || (those.length > 0 && those.every(child => these.includes(child)));
const union = <T>(lists: T[][]) => [...new Set(lists.flat())];
/** Everybody and everything behind several items. */
const behind = (items: Pick<Planned, 'chats' | 'sources'>[]) => ({ chats: union(items.map(item => item.chats)), sources: [...new Map(items.flatMap(item => item.sources).map(source => [source.id, source])).values()] });
/** Amounts, hours, dates and links. The year goes without saying. */
const facts = (text: string) => (text.match(/https?:\/\/[^\s<>"«»]+[^\s<>"«».,;:!?)]|\d+(?:[.:]\d+)*/g) ?? []).filter(fact => !/^20\d\d$/.test(fact));
/** The words that say something, by how they begin, for Russian changes how they end. */
const words = (text: string) => union([(text.toLowerCase().match(/\p{L}{4,}/gu) ?? []).map(word => word.slice(0, 4))]);
/** Whether one text can stand for another: with every fact in it, and most of its words. Texts the model joined well kept three quarters or more. */
function covers(text: string, other: string) {
  const kept = new Set([...facts(text), ...words(text)]), said = words(other);
  return facts(other).every(fact => kept.has(fact)) && said.filter(word => kept.has(word)).length >= said.length * 0.6;
}

/**
 * What a digest tells, and what of the agenda still stands after it. The model only says which
 * findings are one and the same, and what no longer stands because of which finding. Whatever it
 * leaves out, or gets wrong in a way that shows, is told and reminded of as it was found: a
 * repeat is an annoyance, and a test nobody was told of is not.
 */
export function settle(digest: Pick<Digest, 'same' | 'replaced'>, found: Found[], known: Planned[]): { told: Told[]; kept: Planned[] } {
  const findings = new Map(found.map(f => [f.id, { ...f }])), planned = new Map(known.map(k => [knownId(k), k]));
  const gone = new Set<string>(), links = [...digest.replaced];
  while (links.length) {
    // The oldest link of a chain first: a trip was moved, and then the new day was called off.
    const { id, by, how } = links.splice(Math.max(0, links.findIndex(link => !links.some(other => other.by === link.id))), 1)[0]!;
    // Both may have been said since the last digest, the trip in one group and its new day in another.
    const before = planned.get(id) ?? findings.get(id), after = findings.get(by);
    if (!before || !after || before === after || gone.has(id) || gone.has(by) || !speaksFor(after.children, before.children)) continue;
    gone.add(id);
    after.shown = true;
    if (how === 'changed') {
      // "It is on Tuesday" says nothing of the form and the money, which are still to be brought.
      after.day ??= before.day;
      after.text += ` Раньше сообщали: ${before.text}`;
      Object.assign(after, behind([before, after]));
    // That a trip is off is told once, and nobody is reminded of it on the day it was to be.
    } else if (after.day === before.day) after.day = null;
  }
  const told: Told[] = [];
  for (const { ids, text } of digest.same) {
    const own = [...new Set(ids)].filter(id => !gone.has(id) && (findings.has(id) || planned.has(id)));
    const items = own.map(id => findings.get(id) ?? { ...planned.get(id)!, shown: true });
    const days = union(items.map(item => item.day ? [item.day] : []));
    // One occurrence has one day, and one child's test is not another's.
    if (own.length < 2 || !own.some(id => findings.has(id)) || days.length > 1 || !items.every(item => covers(text, item.text))) continue;
    if (items.some((a, i) => items.slice(i + 1).some(b => strangers(a.children, b.children)))) continue;
    for (const id of own) gone.add(id);
    told.push({ day: days[0] ?? null, shown: items.some(item => item.shown), text, children: union(items.map(item => item.children)), ...behind(items) });
  }
  for (const [id, { id: _, ...finding }] of findings) if (!gone.has(id)) told.push(finding);
  return { told: told.filter(item => item.shown), kept: known.filter(k => !gone.has(knownId(k))) };
}
