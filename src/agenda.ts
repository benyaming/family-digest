import type { Digest } from './types.js';

/** A message as it read when something was understood from it. */
export interface Source { id: string; revision: number }
/** What parents were told of that has a day of its own. It is kept until then, to remind them the evening before. */
export interface Planned { id: number; day: string; children: string[]; text: string; chats: string[]; sources: Source[] }
/** A finding a digest is written from. A shown one asks something of the family, and is told whatever the model makes of the rest. */
export interface Found extends Omit<Planned, 'id' | 'day'> { id: string; day: string | null; shown: boolean; said: number }
/** `again` is what earlier digests have told more than once, made one: it is reminded of, and is no news. */
export type Told = Omit<Found, 'id'> & { again?: true };
/** What a digest does to the agenda once it is sent. Whatever was before `today` is over. */
export interface Plan { today: string; add: Omit<Planned, 'id'>[]; drop: number[] }

/** The id the digest model knows an item of the agenda by. */
export const knownId = (item: Pick<Planned, 'id'>) => `k${item.id}`;
/** A text that another sentence may follow. */
export const ended = (text: string) => /[.!?…:]$/.test(text) ? text : `${text}.`;
/** One item of a digest has to fit one message, which no real one comes near. What would not is told apart. */
export const LONGEST = 3000;
/** Two sets of children with nobody in common. A group nobody is assigned to speaks to everyone. */
const strangers = (a: string[], b: string[]) => a.length > 0 && b.length > 0 && !a.some(child => b.includes(child));
/** Whether one speaks to everybody the other was for. A chat always does of what it told, whoever it is assigned to by now. */
const speaksFor = (one: Pick<Planned, 'children' | 'chats'>, other: Pick<Planned, 'children' | 'chats'>) =>
  one.chats.some(id => other.chats.includes(id)) || !one.children.length || (other.children.length > 0 && other.children.every(child => one.children.includes(child)));
const union = <T>(lists: T[][]) => [...new Set(lists.flat())];
/** Everybody and everything behind several items. */
const behind = (items: Pick<Planned, 'children' | 'chats' | 'sources'>[]) => ({ children: items.some(item => !item.children.length) ? [] : union(items.map(item => item.children)), chats: union(items.map(item => item.chats)),
  sources: [...new Map(items.flatMap(item => item.sources).map(source => [source.id, source])).values()] });
/** What a text says: links, numbers, and words by how they begin, for Russian changes how they end. Of the shortest only "not" counts. */
const tokens = (text: string) => (text.toLowerCase().match(/https?:\/\/\S+|\p{L}+|\d+/gu) ?? []).filter(token => !/^\p{L}{1,2}$/u.test(token) || /^н[еи]$/.test(token)).map(token => /^\p{L}+$/u.test(token) ? token.slice(0, 4) : token.replace(/^0(?=\d)/, ''));
/** The fullest of several texts about one thing, and after it every sentence of the others that says anything more. */
function together(texts: string[]) {
  const [fullest = '', ...others] = [...texts].sort((a, b) => b.length - a.length);
  return others.flatMap(text => text.split(/(?<=[.!?…])\s+(?=\p{Lu})/u)).reduce((all, sentence) => {
    const said = new Set(tokens(all));
    return tokens(sentence).every(token => said.has(token)) ? all : `${ended(all)} ${sentence}`;
  }, fullest);
}

/**
 * What a digest tells, and what of the agenda still stands after it. The model only says which
 * findings are one and the same, and what no longer stands because of which finding. No text is
 * lost by either, and whatever it leaves out is told and reminded of as it was found: a repeat is
 * an annoyance, and a test nobody was told of is not. What a `changed` item says is not so any
 * more, so it only explains what was made of its messages since.
 */
export function settle(digest: Pick<Digest, 'same' | 'replaced'>, found: Found[], known: (Planned & { changed?: boolean })[]): { told: Told[]; kept: Planned[] } {
  const findings = new Map(found.map(f => [f.id, { ...f }])), planned = new Map(known.map(k => [knownId(k), k]));
  // What now stands in the place of what, and what of it is off.
  const heirs = new Map<string, string>(), off = new Set<string>();
  const heir = (id: string): string => { const next = heirs.get(id); return next ? heir(next) : id; };
  const said = (id: string) => findings.get(id)?.said ?? 0;
  // Both may have been said since the last digest, the trip in one group and its new day in
  // another. The last word stands, in whatever order the reply puts them: moved and then called
  // off, or called off and then on again.
  for (const { id, by, how } of [...digest.replaced].sort((a, b) => said(a.by) - said(b.by))) {
    const old = heir(id), before = planned.get(old) ?? findings.get(old), after = findings.get(heir(by));
    if (!before || !after || before === after || said(old) > after.said || !speaksFor(after, before)) continue;
    // "It is on Tuesday" says nothing of the form and the money, which are still to be brought.
    const text = `${ended(after.text)} Раньше сообщали: ${before.text}`;
    if (text.length > LONGEST) continue;
    heirs.set(old, after.id);
    if (how === 'called_off' && (!after.day || after.day === before.day)) off.add(after.id);
    Object.assign(after, behind([before, after]), { day: after.day ?? before.day, shown: true, text });
  }
  // That a trip is off is told once, and nobody is reminded of it on the day it was to be.
  for (const id of off) findings.get(id)!.day = null;
  const told: Told[] = [];
  for (const ids of digest.same) {
    const own = [...new Set(ids.map(heir))].filter(id => !heirs.has(id) && (findings.has(id) || (planned.has(id) && !planned.get(id)!.changed)));
    const items = own.map(id => findings.get(id) ?? { ...planned.get(id)!, shown: true });
    const days = union(items.map(item => item.day ? [item.day] : []));
    // One occurrence has one day, and one child's test is not another's.
    if (own.length < 2 || days.length > 1) continue;
    if (items.some((a, i) => items.slice(i + 1).some(b => strangers(a.children, b.children)))) continue;
    const text = together(items.map(item => item.text));
    if (text.length > LONGEST) continue;
    for (const id of own) heirs.set(id, 'told');
    told.push({ day: days[0] ?? null, shown: items.some(item => item.shown), text, said: Math.max(...own.map(said)), ...behind(items), ...(own.some(id => findings.has(id)) ? {} : { again: true }) });
  }
  for (const [id, { id: _, ...finding }] of findings) if (!heirs.has(id)) told.push(finding);
  return { told: told.filter(item => item.shown), kept: known.filter(k => !k.changed && !heirs.has(knownId(k))) };
}
