import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync, inflateRawSync } from 'node:zlib';
import { AttachmentRefused } from './types.js';

/** What is in a document: words, or its first pages (nothing for one that cannot be drawn) and how many there are. */
type Content = { text: string } | { pages: (Page | null)[]; total: number };
/** A page as it looks, and the words the file holds for it. */
export type Page = { picture: Uint8Array; words: string };
export const MAX_PAGES = 10;
// A page of A4 at about 150 dots an inch.
const LONG_SIDE = 1700;
const MAX_PAGE_CHARACTERS = 12000, MAX_WORD_BYTES = 20 * 1024 * 1024, MAX_WORD_CHARACTERS = 40000;
// Real notices take up to 64 MB. A page scanned in colour at 600 dots an inch is 104 MB unpacked.
const MAX_MEMORY = 256 * 1024 * 1024;
const TASK = 'unpack a document';

/**
 * Opens a document away from everything else the service does: whoever is in a group can send one
 * that takes hours or gigabytes to draw. A thread that runs out of memory may take the whole
 * service with it, so this is a process of its own, which is given none of the service's keys.
 */
export async function unpackDocument(file: Buffer, patience = 60000): Promise<Content> {
  const opener = fork(fileURLToPath(import.meta.url), [TASK], {
    execArgv: [...process.execArgv.filter(flag => !flag.startsWith('--env-file')), '--max-old-space-size=256'],
    env: {}, serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    const { content, refused } = await new Promise<{ content?: Content; refused?: string }>((resolve, reject) => {
      timer = setTimeout(() => reject(new AttachmentRefused('The document takes too long to open')), patience);
      opener.once('message', answer => resolve(answer as { content?: Content; refused?: string }));
      opener.on('error', e => reject(new AttachmentRefused('The document cannot be opened', { cause: e })));
      opener.once('close', () => reject(new AttachmentRefused('The document cannot be opened')));
      opener.send(file);
    });
    if (!content) throw new AttachmentRefused(refused);
    return content;
  } finally { clearTimeout(timer); opener.kill('SIGKILL'); }
}

/** A file out of a ZIP archive, by the list at its end. */
function unzip(archive: Buffer, name: string): Buffer | undefined {
  const end = archive.lastIndexOf('PK\x05\x06', undefined, 'latin1');
  if (end < 0) return;
  let at = archive.readUInt32LE(end + 16);
  for (let left = archive.readUInt16LE(end + 10); left > 0; left--) {
    if (archive.readUInt32LE(at) !== 0x02014b50) return;
    const length = archive.readUInt16LE(at + 28);
    if (archive.toString('utf8', at + 46, at + 46 + length) !== name) { at += 46 + length + archive.readUInt16LE(at + 30) + archive.readUInt16LE(at + 32); continue; }
    const method = archive.readUInt16LE(at + 10), size = archive.readUInt32LE(at + 20), local = archive.readUInt32LE(at + 42);
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28), packed = archive.subarray(start, start + size);
    return method === 0 ? packed : inflateRawSync(packed, { maxOutputLength: MAX_WORD_BYTES });
  }
}
/** Where a part of a Word file says another one is, by the last word of what that is to it. */
function related(file: Buffer, part: string, kind: string) {
  const cut = part.lastIndexOf('/') + 1, folder = part.slice(0, cut);
  const relation = unzip(file, `${folder}_rels/${part.slice(cut)}.rels`)?.toString('utf8').match(/<Relationship\s[^<>]*>/g)?.find(tag => tag.includes(`/${kind}"`) || tag.includes(`/${kind}'`));
  const target = relation && /\sTarget=["']([^"']+)/.exec(relation)?.[1];
  return target && (target.startsWith('/') ? target.slice(1) : folder + target);
}
/** What a property is set to, if it says so, and whether it is switched off. */
const value = (tag: string) => /\sw:val=["']([^"']*)/.exec(tag)?.[1], off = (tag: string) => /^(?:0|false|off)$/.test(value(tag) ?? '');
/** Tells the styles that hide whatever is written in them, by themselves or like the one they are based on. */
function hidingStyles(xml = '') {
  const styles = new Map<string, { hides?: boolean; base?: string }>();
  let style: { hides?: boolean; base?: string } = {};
  for (const [all, tag] of xml.matchAll(/<w:(style|basedOn|vanish)\b[^<>]*>/g)) {
    if (tag === 'style') styles.set(/\sw:styleId=["']([^"']*)/.exec(all)?.[1] ?? '', style = {});
    else if (tag === 'basedOn') style.base = value(all);
    else style.hides = !off(all);
  }
  const hides = (id = '', depth = 0): boolean => { const found = styles.get(id); return !!found && depth < 20 && (found.hides ?? hides(found.base, depth + 1)); };
  return (tag: string) => hides(value(tag));
}
/** The marks of the fonts Word draws them with, by their numbers there. */
const MARKS: Record<string, string> = { fc: '✓', fb: '✗', fe: '☑', fd: '☒', a8: '☐', '6f': '☐', '71': '☐' };
/** A copy for older programs of what stands before it, what was moved away from here or deleted, and how words, cells and rows were before they were changed. */
const skipped = (name?: string) => !!name && /^(?:mc:Fallback|w:moveFrom|w:del|w:\w+PrChange)$/.test(name);
/**
 * What a Word document says anywhere but in its own words. A notice may be a picture put under a
 * greeting. Pictures, diagrams, charts and whole files lie in other parts of the archive, and are
 * all named by an attribute of the same family, as links, headers and footers are, which do not
 * count. Notes are named by number; formulas and decorative lettering have words of their own kind.
 */
const ELSEWHERE = /<(?!w:hyperlink |w:headerReference |w:footerReference |w:printerSettings |a:hlink)[^<>]* r:[a-z]+="|<(?:w:footnoteReference|w:endnoteReference|w:commentReference|v:textpath|m:t)[ >]/i;
/** The words of a Word document, a paragraph or a table row to a line, without those struck out or hidden. */
function wordText(xml: string, hides: (style: string) => boolean) {
  let text = '', skip = 0, struck = false, hidden = false, size = 0;
  /** Whether the paragraph is in a style that hides it. */
  let buried = false;
  // The rows being read, and the cells, with what stands before each: a cell may hold a table.
  const rows: { cells: string[]; gone?: boolean }[] = [], cells: { before: string; columns: number }[] = [];
  // Whatever would end a line, inside a cell stays on the line of its row.
  const end = () => cells.length ? ' ' : '\n';
  const endCell = () => {
    const cell = cells.pop();
    if (!cell) return;
    // What stands across several days is said under each, or those after it would move to other days.
    const said = text.trim(), again = said.length > 200 ? '' : said;
    rows.at(-1)?.cells.push(said, ...Array<string>(Math.max(0, cell.columns - 1)).fill(again));
    size += cell.columns * (again.length + 1); text = cell.before;
  };
  const endRow = () => { const row = rows.pop(); if (!row?.gone) text += (row?.cells ?? []).join(' | ') + end(); };
  for (const [all, words, tag, close, open] of xml.matchAll(/<w:t(?:\s[^<>]*)?>([^<]*)|<w:(tab|br|cr|noBreakHyphen|sym|d?strike|vanish|[rp]Style|gridSpan|gridBefore|vMerge)(?:\s[^<>]*)?\/?>|<\/(w:p|w:tc|w:tr|mc:Fallback|w:moveFrom|w:del|w:\w+PrChange)>|<(w:r|w:tr|w:tc|w:txbxContent|mc:Fallback|w:moveFrom|w:del|w:\w+PrChange)(?:\s[^<>]*)?\/?>/g)) {
    // Before the first cell of a row it is said of the whole row.
    if (open === 'w:del' && !skip && cells.length < rows.length) rows.at(-1)!.gone = true;
    if (skipped(open)) { if (!all.endsWith('/>')) skip++; continue; }
    if (skipped(close)) { skip--; continue; }
    if (skip > 0 || (open && all.endsWith('/>'))) continue;
    // A small file can say one thing millions of times. This is well past what is kept of it.
    if ((size += 1 + (words?.length ?? 0)) > 10 * MAX_WORD_CHARACTERS) break;
    if (words !== undefined) { text += struck || hidden ? '' : words; continue; }
    // Word has no more than 63 columns.
    const row = rows.at(-1), cell = cells.at(-1), columns = Math.min(63, Number(/w:val="(\d{1,3})"/.exec(all)?.[1] ?? 1));
    switch (tag ?? open ?? `/${close}`) {
      case 'strike': case 'dstrike': struck ||= !off(all); break;
      case 'vanish': hidden = !off(all); break;
      case 'rStyle': hidden ||= hides(all); break;
      case 'pStyle': buried = hides(all); break;
      case '/w:p': buried = false; text += end(); break;
      case 'w:r': struck = false; hidden = buried; break;
      case 'tab': text += '\t'; break;
      case 'noBreakHyphen': text += '-'; break;
      case 'sym': text += struck || hidden ? '' : /"Wingdings"/.test(all) && MARKS[/w:char="(?:F0|00)?(..)"/i.exec(all)?.[1]?.toLowerCase() ?? ''] || '[?]'; break;
      // A text box hangs in the middle of the paragraph it was drawn beside.
      case 'w:txbxContent': text += /\S/.test(text.at(-1) ?? '') ? end() : ''; break;
      case 'w:tr': rows.push({ cells: [] }); break;
      case 'gridBefore': row?.cells.push(...Array<string>(columns).fill('')); size += columns; break;
      case 'w:tc': cells.push({ before: text, columns: 1 }); text = ''; break;
      case 'gridSpan': if (cell) cell.columns = columns; break;
      case 'vMerge': if (!all.includes('"restart"')) text += '(как выше)'; break;
      case '/w:tc': endCell(); break;
      case '/w:tr': endRow(); break;
      default: text += end();
    }
  }
  while (cells.length || rows.length) if (cells.length < rows.length) endRow(); else endCell();
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  text = text.replace(/&(?:#x([\da-f]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/gi, (all, hex, dec, name) => {
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return name ? entities[name.toLowerCase()]! : code <= 0x10ffff ? String.fromCodePoint(code) : all;
  }).split('\n').map(line => line.trimEnd()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return Math.max(text.length, size / 10) > MAX_WORD_CHARACTERS ? `${text.slice(0, MAX_WORD_CHARACTERS).trimEnd()}\n[Прочитано только начало документа]` : text;
}
/** Red, green, blue and an unused byte for each dot, as a PNG file. */
export function png(width: number, height: number, dots: Uint8Array) {
  const rows = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0, from = 0, to = 0; y < height; y++) {
    to++; // Every row starts with the filter it was packed with: none.
    for (let x = 0; x < width; x++, from += 4) { rows[to++] = dots[from]!; rows[to++] = dots[from + 1]!; rows[to++] = dots[from + 2]!; }
  }
  const part = (type: string, data: Buffer) => {
    const b = Buffer.alloc(12 + data.length);
    b.writeUInt32BE(data.length, 0); b.write(type, 4, 'latin1'); data.copy(b, 8);
    b.writeUInt32BE(crc32(b.subarray(4, 8 + data.length)), 8 + data.length);
    return b;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), part('IHDR', head), part('IDAT', deflateSync(rows)), part('IEND', Buffer.alloc(0))]);
}
async function drawPages(file: Buffer): Promise<Content> {
  // All that the library works with lies in one memory, which only grows through this call.
  const grow = WebAssembly.Memory.prototype.grow;
  let refused = 0, lost = false;
  WebAssembly.Memory.prototype.grow = function (pages) {
    // Each time more than is needed is asked for first, then less, and the third time just enough.
    refused = this.buffer.byteLength + pages * 65536 > MAX_MEMORY ? refused + 1 : 0;
    if (refused >= 3) lost = true;
    if (refused) throw new RangeError('The document takes too much memory');
    return grow.call(this, pages);
  };
  const { PDFiumLibrary } = await import('@hyzyla/pdfium');
  const document = await (await PDFiumLibrary.init()).loadDocument(file), total = document.getPageCount(), pages: (Page | null)[] = [];
  for (let i = 0; i < Math.min(total, MAX_PAGES); i++) {
    let page: ReturnType<typeof document.getPage> | undefined;
    refused = 0; lost = false;
    try {
      page = document.getPage(i);
      const { originalWidth, originalHeight } = page.getOriginalSize(), scale = LONG_SIDE / Math.max(originalWidth, originalHeight);
      const drawn = await page.render({ scale, renderFormFields: true, render: async ({ width, height, data }) => png(width, height, data) });
      let words = '';
      try { words = page.getText().trim().slice(0, MAX_PAGE_CHARACTERS); } catch { /* the picture will do */ }
      // What there is no memory for is left out of the picture without a word.
      pages.push(drawn.width && drawn.height && !lost ? { picture: drawn.data, words } : null);
    } catch { pages.push(null); }
    // An open page keeps all its pictures unpacked.
    finally { page?.close(); }
  }
  return { pages, total };
}
async function open(file: Buffer): Promise<{ content: Content } | { refused: string }> {
  // Some programs put a few bytes of their own before a PDF.
  if (file.subarray(0, 1024).includes('%PDF-')) return { content: await drawPages(file) };
  const zipped = file.toString('latin1', 0, 4) === 'PK\x03\x04';
  // Most programs call the words of a document word/document.xml, and some Word itself does not.
  const main = zipped && related(file, '', 'officeDocument') || 'word/document.xml', source = zipped && unzip(file, main)?.toString('utf8');
  if (!source || !/<w:document[ >]/.test(source)) return { refused: 'Not a PDF or Word document' };
  const styles = unzip(file, related(file, main, 'styles') ?? '') ?? unzip(file, 'word/styles.xml'), text = wordText(source, hidingStyles(styles?.toString('utf8')));
  if (!ELSEWHERE.test(source)) return { content: { text } };
  return text ? { content: { text: `${text}\n[Картинки, сноски и вставки в документе не прочитаны]` } } : { refused: 'The document holds only pictures or other parts that are not read' };
}
if (process.send && process.argv[2] === TASK) process.on('message', async file => { process.send!(await open(Buffer.from(file as Uint8Array))); });
