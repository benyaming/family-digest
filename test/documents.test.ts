import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { crc32, deflateRawSync, deflateSync } from 'node:zlib';
import { AttachmentReader, attachmentSource, DocumentModel, pictureType } from '../src/attachments.js';
import { DELETED, UNREAD_DOCUMENT } from '../src/db.js';
import { MAX_PAGES, unpackDocument } from '../src/documents.js';
import { AttachmentRefused, ModelUnavailable } from '../src/types.js';
import { extractText } from '../src/whatsapp.js';
import { fixture, now, setup } from './helpers.js';

/** A ZIP archive, packed or not. */
function zip(files: Record<string, string | Buffer>, packed = true) {
  const parts: Buffer[] = [], list: Buffer[] = [];
  let at = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content as string), body = packed ? deflateRawSync(data) : data, title = Buffer.from(name);
    const local = Buffer.alloc(30), entry = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0); entry.writeUInt32LE(0x02014b50, 0);
    for (const [b, from] of [[local, 8], [entry, 10]] as const) {
      b.writeUInt16LE(packed ? 8 : 0, from); b.writeUInt32LE(crc32(data), from + 6); b.writeUInt32LE(body.length, from + 10);
      b.writeUInt32LE(data.length, from + 14); b.writeUInt16LE(title.length, from + 18);
    }
    entry.writeUInt32LE(at, 42);
    parts.push(local, title, body); list.push(entry, title); at += 30 + title.length + body.length;
  }
  const directory = Buffer.concat(list), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, directory, end]);
}
const word = (body: string, packed = true) => zip({ '[Content_Types].xml': '<Types/>', 'word/document.xml': `<?xml version="1.0"?><w:document><w:body>${body}</w:body></w:document>` }, packed);
const p = (...runs: string[]) => `<w:p w:rsidR="00A1"><w:pPr><w:jc w:val="right"/></w:pPr>${runs.map(r => `<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">${r}</w:t></w:r>`).join('')}</w:p>`;
const table = (...rows: string[][]) => `<w:tbl><w:tblPr/>${rows.map(r => `<w:tr>${r.map(c => `<w:tc><w:tcPr/>${p(c)}</w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>`;
const stream = (data: Buffer, dictionary = '') => Buffer.concat([Buffer.from(`<< ${dictionary} /Length ${data.length} >>\nstream\n`), data, Buffer.from('\nendstream')]);
/** A PDF of so many equal pages, drawn by these commands. */
function pdf(commands: string | Buffer, { pages = 1, box = '0 0 595 842', packed = '', extra = [] as Buffer[], resources = '/Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >>' } = {}) {
  const objects = [Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'), Buffer.from(`<< /Type /Pages /Count ${pages} /Kids [${Array(pages).fill('3 0 R').join(' ')}] >>`),
    Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [${box}] /Contents 4 0 R /Resources << ${resources} >> >>`), stream(Buffer.from(commands as string), packed), ...extra];
  const parts = [Buffer.from('%PDF-1.7\n')], offsets: number[] = [];
  let at = parts[0]!.length;
  objects.forEach((o, i) => { const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), o, Buffer.from('\nendobj\n')]); offsets.push(at); at += b.length; parts.push(b); });
  return Buffer.concat([...parts, Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${at}\n%%EOF`)]);
}
const notice = 'BT /F1 40 Tf 50 700 Td (Trip on Monday) Tj ET';
const text = async (file: Buffer) => { const content = await unpackDocument(file); return 'text' in content ? content.text : assert.fail('pages'); };
const pages = async (file: Buffer) => { const content = await unpackDocument(file); return 'pages' in content ? content : assert.fail('text'); };
const refused = (reason: RegExp) => (e: unknown) => e instanceof AttachmentRefused && reason.test(e.message);

test('the words of a Word document are read in order, a table row by row', async () => {
  const body = p('יום ', 'שלישי 22.12') + p() + p() + p() + p('Сбор в 8:00 &amp; &#x05D0;&#1041; &lt;школа&gt;') + table(['День', 'Кружок'], ['Пн', 'Шахматы']) + p('Конец');
  for (const packed of [true, false]) assert.equal(await text(word(body, packed)), 'יום שלישי 22.12\n\nСбор в 8:00 & אБ <школа>\nДень | Кружок\nПн | Шахматы\nКонец');
});
test('a timetable keeps its rows when their first cells are empty', async () => {
  assert.equal(await text(word(table(['Пн', '8:00', 'Чтение'], ['', '9:00', 'Счёт'], ['', '', ''], ['Вт', '8:00', '']))), 'Пн | 8:00 | Чтение\n | 9:00 | Счёт\n | |\nВт | 8:00 |');
});
test('words struck out in Word are not read, and a hyphen that keeps a line together is', async () => {
  const run = (properties: string, words: string) => `<w:r w:rsidR="1"><w:rPr>${properties}</w:rPr>${words}</w:r>`, t = (words: string) => `<w:t>${words}</w:t>`;
  assert.equal(await text(word(`<w:p><w:pPr><w:rPr><w:strike/></w:rPr></w:pPr>${run('', t('Забрать в '))}${run('<w:b/><w:strike/>', t('13:00'))}${run('<w:dstrike w:val="true"/>', t('13:15'))}${run('<w:strike w:val="0"/>', t('12:30'))}<w:r>${t(', классы 1')}<w:noBreakHyphen/>${t('3')}</w:r></w:p>`)), 'Забрать в 12:30, классы 1-3');
});
test('what was struck out, and the copy of a text box for older programs, are not read', async () => {
  const box = `<mc:AlternateContent><mc:Choice Requires="wps">${p('Рамка')}</mc:Choice><mc:Fallback>${p('Рамка')}</mc:Fallback></mc:AlternateContent>`;
  assert.equal(await text(word(`<w:p><w:del><w:r><w:delText>в среду</w:delText></w:r></w:del><w:r><w:t>в четверг</w:t><w:tab/><w:t>9:30</w:t><w:br/><w:t>двор</w:t></w:r></w:p>${box}${p('После')}`)), 'в четверг\t9:30\nдвор\nРамка\nПосле');
});
test('an empty Word document has no words, and one of pictures only is not taken for it', async () => {
  assert.equal(await text(word(p(' '))), '');
  await assert.rejects(unpackDocument(word('<w:p><w:r><w:drawing><pic:pic xmlns:pic="x"/></w:drawing></w:r></w:p>')), refused(/only pictures/));
});
test('a very long Word document is read from its beginning', async () => {
  const said = await text(word(p('слово '.repeat(20000))));
  assert.ok(said.length < 41000 && said.endsWith('[Прочитано только начало документа]'), said.slice(-60));
});
test('the pages of a PDF are drawn as pictures, the first ten of them', async () => {
  const one = await pages(pdf(notice));
  assert.equal(one.total, 1);
  const picture = Buffer.from(one.pages[0]!.picture), blank = (await pages(pdf(''))).pages[0]!, empty = Buffer.from(blank.picture);
  assert.deepEqual([one.pages[0]!.words, blank.words], ['Trip on Monday', '']);
  assert.equal(pictureType(picture), 'image/png');
  assert.deepEqual([picture.readUInt32BE(16), picture.readUInt32BE(20)], [1201, 1700]);
  assert.ok(picture.length > empty.length + 1000, 'the words are drawn');
  const many = await pages(pdf(notice, { pages: 24 }));
  assert.deepEqual([many.pages.length, many.total], [MAX_PAGES, 24]);
  // A program may put something of its own before the document.
  assert.equal((await pages(Buffer.concat([Buffer.from('\r\n\r\n'), pdf(notice)]))).total, 1);
});
test('a page is drawn at the same size however large it says it is, and one with no width not at all', async () => {
  const huge = Buffer.from((await pages(pdf(notice, { box: '0 0 9000000 9000000' }))).pages[0]!.picture);
  assert.ok(huge.readUInt32BE(16) <= 1700 && huge.readUInt32BE(20) <= 1700);
  assert.deepEqual((await pages(pdf(notice, { box: '0 0 1 100000' }))).pages, [null]);
});
test('a document that takes gigabytes or hours is stopped, and nothing else waits for it', { timeout: 120000 }, async () => {
  let turns = 0;
  const watch = setInterval(() => { turns++; }, 5);
  try {
    const spaces = deflateSync(deflateSync(Buffer.alloc(400_000_000, ' ')));
    assert.deepEqual((await pages(pdf(spaces, { packed: '/Filter [/FlateDecode /FlateDecode]' }))).pages, [null]);
    await assert.rejects(unpackDocument(zip({ 'word/document.xml': Buffer.alloc(30_000_000, ' ') })), refused(/cannot be opened/));
    turns = 0;
    const lines = deflateSync(Buffer.from('0 0 m 595 842 l 0 842 l 595 0 l h f*\n'.repeat(400_000)));
    await assert.rejects(unpackDocument(pdf(lines, { packed: '/Filter /FlateDecode', pages: 10 }), 1000), refused(/too long/));
    // Two hundred on a machine with nothing else to do.
    assert.ok(turns > 10, `${turns} turns in a second`);
  } finally { clearInterval(watch); }
});
test('a file that is damaged or something else is refused', { timeout: 60000 }, async () => {
  const good = pdf(notice), docx = word(p('слова'));
  for (const [name, file, reason] of [
    ['empty', Buffer.alloc(0), /Not a PDF/], ['noise', randomBytes(5000), /Not a PDF/],
    ['another archive', zip({ 'xl/workbook.xml': '<x/>' }), /Not a PDF/], ['an archive cut short', docx.subarray(0, 60), /Not a PDF/],
    ['a list that points nowhere', Buffer.concat([docx.subarray(0, -6), Buffer.from([255, 255, 255, 0, 0, 0])]), /cannot be opened/],
    ['a PDF of noise', Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(5000)]), /cannot be opened/],
    ['a PDF cut short', good.subarray(0, 40), /cannot be opened/],
  ] as const) await assert.rejects(unpackDocument(file), refused(reason), name);
});

const reading = (...answers: (string | undefined | Error)[]) => {
  const sent: Buffer[] = [], words: (string | undefined)[] = [];
  return { sent, words, model: new DocumentModel({ read: async (page, _wanted, held) => { sent.push(page); words.push(held); const answer = answers[sent.length - 1]; if (answer instanceof Error) throw answer; return answer; } }) };
};
const timeout = Object.assign(new Error('late'), { name: 'TimeoutError' });
const PAGES = '[Прочитан по изображению, даты еврейскими буквами могут быть неточны]';
test('the pages of a PDF are read one after another and put together', async () => {
  const three = pdf(notice, { pages: 3 }), yes = () => true;
  for (const [answers, said] of [
    [['один', 'два', 'три'], `${PAGES}\nодин\n\nдва\n\nтри`],
    [['один', undefined, ''], `${PAGES}\nодин\n\n[Эту страницу не удалось прочитать]`],
    [['', '', ''], ''], [['', undefined, ''], undefined], [[undefined, undefined, undefined], undefined],
    // The model answers, so what it cannot take is that one page.
    [['один', new Error('truncated'), 'три'], `${PAGES}\nодин\n\n[Эту страницу не удалось прочитать]\n\nтри`],
  ] as const) {
    const { model, sent, words } = reading(...answers);
    assert.equal(await model.read(three, yes), said);
    assert.deepEqual(words, Array(3).fill('Trip on Monday'));
    assert.ok(sent.length === 3 && sent.every(page => pictureType(page) === 'image/png'));
  }
  const long = reading(...Array(MAX_PAGES).fill('слова'));
  assert.match((await long.model.read(pdf(notice, { pages: 24 }), yes))!, /\n\n\[Прочитаны только первые 10 страниц из 24\]$/);
  assert.equal(long.sent.length, MAX_PAGES);
  // All is read again later when nobody answers, or nothing it says can be used.
  for (const [answers, asked] of [[['один', new ModelUnavailable('away')], 2], [[timeout], 1], [['', timeout, timeout], 3], [[new Error('first'), new Error('second'), new Error('third')], 3]] as const) {
    const { model, sent } = reading(...answers);
    await assert.rejects(model.read(three, yes), answers.find(a => a instanceof Error));
    assert.equal(sent.length, asked);
  }
});
test('a document no longer wanted is not read any further, and Word needs no model', async () => {
  const { model, sent } = reading('один', 'два', 'три');
  assert.equal(await model.read(pdf(notice, { pages: 3 }), () => sent.length < 1), undefined);
  assert.equal(sent.length, 1);
  const none = reading();
  assert.equal(await none.model.read(word(p('Сбор в 8:00')), () => true), 'Сбор в 8:00');
  assert.equal(none.sent.length, 0);
});

const mediaKey = Buffer.alloc(32, 7), DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
test('only PDF and Word files are fetched, judged by type or name', () => {
  const kept = (documentMessage: object) => !!attachmentSource({ documentMessage: { directPath: '/v/abc', mediaKey, ...documentMessage } });
  for (const file of [{ mimetype: 'application/pdf' }, { mimetype: DOCX }, { mimetype: 'application/octet-stream', fileName: 'Список.PDF' }, { fileName: 'a.docx' }]) assert.ok(kept(file), JSON.stringify(file));
  for (const file of [{}, { mimetype: 'video/mp4', fileName: 'pdf.mp4' }, { mimetype: 'application/msword', fileName: 'a.doc' }, { fileName: 'a.pdf.zip' }, { mimetype: 'application/pdfx' }]) assert.ok(!kept(file), JSON.stringify(file));
  assert.ok(attachmentSource({ documentWithCaptionMessage: { message: { documentMessage: { directPath: '/v/abc', mediaKey, mimetype: 'application/pdf', caption: 'שלום' } } } }));
});
test('a document that was read says so under its name, also after its caption is edited', async () => {
  const said = (caption?: string) => extractText({ documentMessage: { fileName: 'Список.docx', caption } })!.text;
  assert.equal(said('Вот'), `Вот\n[Документ: Список.docx${UNREAD_DOCUMENT}`);
  for (const [answer, told] of [['Сбор в 8:00', '[Документ: Список.docx; его текст:]\nСбор в 8:00'], ['', '[Документ: Список.docx; в нём нет текста]']] as const) {
    const env = setup(); env.store.set('wa:status', 'connected');
    env.store.insert(fixture('a', { kind: 'document', text: said('Вот'), attachment: 'source' }), now);
    const of = () => env.store.db.prepare("SELECT text FROM messages WHERE external_id='a'").get()!.text, chat = fixture('a').chatId;
    await new AttachmentReader(env.service, 'document', { read: async () => answer }, undefined, async () => Buffer.from('file')).tick(() => now);
    assert.equal(of(), `Вот\n${told}`);
    env.store.edit(chat, 'a', said('Исправлено'), now + 1000);
    assert.equal(of(), `Исправлено\n${told}`);
    env.store.edit(chat, 'a', DELETED, now + 2000, true);
    assert.equal(of(), DELETED); env.store.close();
  }
});
test('what was written above a document without words is still to be read', async () => {
  for (const analyzed of [0, 1]) {
    const env = setup(); env.store.set('wa:status', 'connected');
    env.store.insert(fixture('a', { kind: 'document', text: `Вернуть завтра с подписью\n[Документ: a.pdf${UNREAD_DOCUMENT}`, attachment: 'source' }), now);
    env.store.db.prepare('UPDATE messages SET analyzed=?').run(analyzed);
    await new AttachmentReader(env.service, 'document', { read: async () => '' }, undefined, async () => Buffer.from('file')).tick(() => now);
    assert.deepEqual({ ...env.store.db.prepare('SELECT analyzed,revision FROM messages').get()! }, { analyzed, revision: 2 }); env.store.close();
  }
});
