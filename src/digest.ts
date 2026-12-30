import { DateTime } from 'luxon';
import { dayAfter, EVENING } from './calendar.js';
import { escapeHtml } from './menu.js';

/** What was sent in a group beside text, and not told: how many of each kind. Albums are documents of nothing but photos of people. */
export interface Attached { group: string; children: string[]; videos: number; people: number; albums: number; images: number; documents: number; voices: number }
export interface Action { children: string[]; text: string }
/** What is on the days that come before the next digest, a list for each. `today` is empty for what is read on another day than it was written. */
export interface Ahead { today: string | null; days: { day: string; actions: Action[] }[] }
export interface DigestView extends Ahead {
  from: number; to: number; timezone: string; empty: boolean;
  /** What is to be done later than that, or on no day in particular. */
  actions: Action[];
  groups: { group: string; children: string[]; summary: string }[];
  attached: Attached[];
}

const RTL = '\\u0590-\\u08ff\\ufb1d-\\ufdff\\ufe70-\\ufeff';
const LRM = '\u200e', FSI = '\u2068', PDI = '\u2069';
const hebrew = new RegExp(`[${RTL}]`);
/** Hebrew words with whatever stands between them, such as the quote mark in a Hebrew year. */
const phrase = new RegExp(`[${RTL}]+(?:[^\\p{L}\\n]*[${RTL}]+)*`, 'gu');
const link = /https?:\/\/[^\s<>"«»“”„]+/giu;
const months = 'январ[ья]|феврал[ья]|марта?|апрел[ья]|ма[йя]|июн[ья]|июл[ья]|августа?|сентябр[ья]|октябр[ья]|ноябр[ья]|декабр[ья]';
const clock = '\\d{1,2}:\\d{2}(?:\\s?[–—-]\\s?\\d{1,2}:\\d{2})?';
/** A date or a time of day, as the digest model writes them in Russian. */
const when = new RegExp(`(?<![\\p{L}\\d.:])(?:\\d{1,2}(?:\\s?[–—-]\\s?\\d{1,2})?\\s(?:${months})(?:\\s\\d{4})?|(?:0?[1-9]|[12]\\d|3[01])\\.(?:0[1-9]|1[0-2])(?!\\s?(?:₪|\\$|€|шек|руб))|\\d{1,2}\\.\\d{1,2}\\.(?:\\d{4}|\\d{2})|${clock})(?![\\p{L}\\d]|[.:]\\d)`, 'giu');

/** One line of somebody else's words, without the marks that would turn the text around them. */
const clean = (text: string) => text.replace(/[\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim();
/** A name as it is, whatever it begins and ends with: what follows it stays where it belongs. */
const isolate = (name: string) => { const text = clean(name); return hebrew.test(text) ? `${FSI}${text}${PDI}` : text; };
const words = (text: string) => text.replace(phrase, found => `${FSI}${found}${PDI}`);
/** Telegram turns a paragraph to the right when Hebrew is the first thing in it. */
const line = (text: string) => hebrew.test(text) ? `${LRM}${text}` : text;
const names = (children: string[]) => children.map(child => isolate(child.split('/')[0]!)).filter(Boolean).join(', ');

/** The same words twice: as Telegram's rich HTML, and as they are sent when it refuses that. */
interface Piece { html: string; plain: string }
/** A link without the punctuation of the sentence around it. A bracket that was opened inside belongs to it. */
function address(found: string): string {
  const url = found.replace(/[.,;:!?'’]+$/, '');
  return url.endsWith(')') && url.split(')').length > url.split('(').length ? address(url.slice(0, -1)) : url;
}
/** What a model wrote: dates and times stand out, and a link is named by its site. */
function prose(text: string): Piece {
  const emphasised = (part: string) => {
    let html = '', at = 0;
    for (const found of part.matchAll(when)) {
      html += `${escapeHtml(part.slice(at, found.index))}<b>${found[0]}</b>`;
      at = found.index + found[0].length;
    }
    return html + escapeHtml(part.slice(at));
  };
  const source = clean(text), out = { html: '', plain: '' };
  let at = 0;
  const upTo = (end: number) => { const part = words(source.slice(at, end)); out.html += emphasised(part); out.plain += part; };
  for (const found of source.matchAll(link)) {
    const written = address(found[0]);
    let url: URL;
    try { url = new URL(written); } catch { continue; }
    upTo(found.index);
    out.html += `<a href="${escapeHtml(url.href).replace(/"/g, '&quot;')}">${escapeHtml(url.hostname.replace(/^www\./, ''))}</a>`;
    out.plain += written;
    at = found.index + written.length;
  }
  upTo(source.length);
  return out;
}

/** "четверг, 24 декабря" for a day that ends in the evening, "25–27 декабря" for several, and the exact hours of anything else. */
export function period(from: number, to: number, timezone: string): string {
  const at = (ms: number) => DateTime.fromMillis(ms, { zone: timezone }).setLocale('ru');
  const start = at(from), end = at(to);
  if (end.hour >= EVENING && to - from > 20 * 3600000) {
    // What was said after one digest, in the evening, belongs to the day of the next.
    const first = start.hour >= EVENING ? start.plus({ days: 1 }) : start;
    if (first.hasSame(end, 'day')) return end.toFormat('cccc, d MMMM');
    return first.hasSame(end, 'month') ? `${first.day}–${end.toFormat('d MMMM')}` : `${first.toFormat('d MMMM')} – ${end.toFormat('d MMMM')}`;
  }
  return start.hasSame(end, 'day') ? `${end.toFormat('d MMMM')}, ${start.toFormat('HH:mm')}–${end.toFormat('HH:mm')}`
    : `${start.toFormat('d MMMM, HH:mm')} – ${end.toFormat('d MMMM, HH:mm')}`;
}

const plural = new Intl.PluralRules('ru');
const count = (n: number, one: string, few: string, many: string) => n ? [`${n} ${{ one, few }[plural.select(n) as 'one' | 'few'] ?? many}`] : [];
/** Videos and photos of people are only mentioned; the rest should have been read and was not. */
export function attachedLine(a: Attached): string {
  const seen = [...count(a.videos, 'видео', 'видео', 'видео'), ...count(a.people, 'фото с людьми', 'фото с людьми', 'фото с людьми'),
    ...count(a.albums, 'документ с фото людей', 'документа с фото людей', 'документов с фото людей')];
  const unread = [...count(a.images, 'картинка', 'картинки', 'картинок'), ...count(a.documents, 'документ', 'документа', 'документов'),
    ...count(a.voices, 'голосовое', 'голосовых', 'голосовых')];
  return [seen.join(', '), unread.length ? `не прочитано: ${unread.join(', ')}` : ''].filter(Boolean).join('; ');
}

/** One message: rich HTML for `sendRichMessage`, and the same as plain text. */
export type DigestPart = Piece;
type Block = Piece & { item?: number; opens?: boolean };
const named = (g: { group: string; children: string[] }): Piece => {
  const who = names(g.children), group = isolate(g.group);
  return who ? { html: `<b>${escapeHtml(who)}</b> · ${escapeHtml(group)}`, plain: `${who} · ${group}` } : { html: `<b>${escapeHtml(group)}</b>`, plain: group };
};
const heading = (text: string): Block => ({ html: `<h3>${text}</h3>`, plain: `\n${text}`, opens: true });
/** "Завтра, четверг, 31 декабря", and "Воскресенье, 3 января" for a day further ahead. */
function dayName(day: string, today: string | null): string {
  const name = DateTime.fromISO(day, { zone: 'utc' }).setLocale('ru').toFormat('cccc, d MMMM');
  return today === day ? `Сегодня, ${name}` : today && dayAfter(today) === day ? `Завтра, ${name}` : name[0]!.toLocaleUpperCase('ru') + name.slice(1);
}
/** Lists under headings, counted through. */
function lists(titled: { title: string; actions: Action[] }[]): Block[] {
  const out: Block[] = [];
  let item = 0;
  for (const { title, actions } of titled) {
    if (actions.length) out.push(heading(title));
    for (const action of actions) {
      const who = names(action.children), text = prose(action.text);
      out.push({ item: ++item, html: `<li>${line(`${who ? `<b>${escapeHtml(who)}:</b> ` : ''}${text.html}`)}</li>`, plain: line(`${item}. ${who ? `${who}: ` : ''}${text.plain}`) });
    }
  }
  return out;
}
const headed = (text: string): Block => ({ html: `<h2>${text}</h2>`, plain: text });
const paragraph = (text: string): Block => ({ html: `<p>${text}</p>`, plain: text });
const dated = (v: Ahead) => v.days.map(({ day, actions }) => ({ title: dayName(day, v.today), actions }));
function blocks(v: DigestView): Block[] {
  const out = [headed(`Сводка за ${period(v.from, v.to, v.timezone)}`)], todo = lists([...dated(v), { title: 'Сделать', actions: v.actions }]);
  if (!todo.length && !v.groups.length) out.push(paragraph(v.empty ? 'За этот период в сохранённой истории сообщений нет.' : 'Ничего важного.'));
  out.push(...todo);
  if (v.groups.length) out.push(heading('В группах'));
  for (const group of v.groups) {
    const name = named(group), text = prose(group.summary);
    out.push({ html: `<details><summary>${line(name.html)}</summary><p>${line(text.html)}</p></details>`, plain: line(`• ${name.plain}: ${text.plain}`) });
  }
  if (v.attached.length) out.push({ html: '<hr/>', plain: '', opens: true });
  for (const attached of v.attached) {
    const name = named(attached), text = attachedLine(attached);
    out.push({ html: `<p>${line(`📎 ${name.html} — ${text}`)}</p>`, plain: line(`📎 ${name.plain} — ${text}`) });
  }
  return out;
}
/**
 * The digest as messages, cut between blocks. Each is short enough for its plain text to be one
 * ordinary message of 4096 characters, which is far below what a rich one may hold.
 */
export const digestParts = (view: DigestView, maxLength = 3800) => cut(blocks(view), maxLength);
/** What is due soon, when there is no digest to tell it in. */
export const reminderParts = (ahead: Ahead) => cut([headed('Напоминание'),
  paragraph('Сводка не готова, и новые сообщения ещё не прочитаны: что-то могло измениться.'), ...lists(dated(ahead))]);
function cut(all: Block[], maxLength = 3800): DigestPart[] {
  const messages: Block[][] = [[]];
  let length = 0;
  for (const block of all) {
    if (messages.at(-1)!.length && length + block.plain.length > maxLength) {
      // A heading goes with what it is about.
      const heading = messages.at(-1)!.at(-1)!.opens ? messages.at(-1)!.splice(-1) : [];
      messages.push(heading); length = heading[0]?.plain.length ?? 0;
    }
    messages.at(-1)!.push(block); length += block.plain.length + 1;
  }
  return messages.map(message => ({
    html: message.map((block, i) => !block.item ? block.html
      : `${message[i - 1]?.item ? '' : `<ol start="${block.item}">`}${block.html}${message[i + 1]?.item ? '' : '</ol>'}`).join(''),
    plain: message.map(block => block.plain).join('\n').trim(),
  }));
}
/** The digest for a program or a terminal, which need no help with the direction. */
export const plainText = (parts: DigestPart[]) => parts.map(part => part.plain).join('\n').replace(/[\u200e\u2068\u2069]/g, '');
