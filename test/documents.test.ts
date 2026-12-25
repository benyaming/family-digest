import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { crc32, deflateRawSync, deflateSync, inflateSync } from 'node:zlib';
import { AttachmentReader, attachmentSource, Checked, DocumentModel, PartlyRead, PEOPLE, PictureModel, pictureType, Unasked } from '../src/attachments.js';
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
const scan = (width = 2480, height = 3508) => stream(deflateSync(Buffer.alloc(width * height * 3, 130), { level: 1 }), `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode`);
/** A PDF of so many equal pages, drawn by these commands. After them come so many `shorter` ones, each unlike the others. */
function pdf(commands: string | Buffer, { pages = 1, box = '0 0 595 842', packed = '', extra = [] as Buffer[], page = '', catalog = '', scans = 0, shorter = 0, resources = '/Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >>' } = {}) {
  // A scanned page is one large grey picture, not shared with the others.
  const scanned = Array.from({ length: scans }, (_, i) => [Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [${box}] /Contents 4 0 R /Resources << /XObject << /I ${6 + 2 * i} 0 R >> >> >>`), scan()]).flat();
  const kids = scans ? Array.from({ length: scans }, (_, i) => `${5 + 2 * i} 0 R`) : [...Array(pages).fill('3 0 R'), ...Array.from({ length: shorter }, (_, i) => `${5 + i} 0 R`)];
  const objects = [Buffer.from(`<< /Type /Catalog /Pages 2 0 R ${catalog} >>`), Buffer.from(`<< /Type /Pages /Count ${kids.length} /Kids [${kids.join(' ')}] >>`),
    Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [${box}] /Contents 4 0 R /Resources << ${resources} >> ${page} >>`), stream(Buffer.from(commands as string), packed), ...scanned, ...Array.from({ length: shorter }, (_, i) => Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 ${800 - 20 * i}] /Contents 4 0 R /Resources << ${resources} >> >>`)), ...extra];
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
  assert.equal(await text(word(table(['Пн', '8:00', 'Чтение'], ['', '9:00', 'Счёт'], ['', '', ''], ['Вт', '8:00', '']))), 'Пн | 8:00 | Чтение\n | 9:00 | Счёт\n |  |\nВт | 8:00 |');
});
test('merged cells keep the others under their own days', async () => {
  const cell = (inside: string, properties = '') => `<w:tc><w:tcPr><w:tcW w:w="0"/>${properties}</w:tcPr>${p(inside)}</w:tc>`, row = (cells: string, properties = '') => `<w:tr w:rsidR="1"><w:trPr>${properties}</w:trPr>${cells}</w:tr>`;
  const long = 'а'.repeat(300), whole = `<w:tbl>${[
    row(cell('Час') + cell('Вс') + cell('Пн') + cell('Вт')),
    row(cell('8:00') + cell('Экскурсия', '<w:gridSpan w:val="2"/><w:vMerge w:val="restart"/>') + cell('Бассейн')),
    row(cell('9:00') + cell('', '<w:gridSpan w:val="2"/><w:vMerge/>') + cell('Счёт')),
    row(cell('Хор'), '<w:gridBefore w:val="3"/>'),
    row(cell(long, '<w:gridSpan w:val="4"/>')),
  ].join('')}</w:tbl>`;
  assert.equal(await text(word(whole)), `Час | Вс | Пн | Вт\n8:00 | Экскурсия | Экскурсия | Бассейн\n9:00 | (как выше) | (как выше) | Счёт\n |  |  | Хор\n${long} |  |  |`);
  // How cells were merged before a tracked change is no more.
  const once = '<w:tcPrChange w:id="1"><w:tcPr><w:gridSpan w:val="2"/></w:tcPr></w:tcPrChange>', before = '<w:trPrChange w:id="2"><w:trPr><w:gridBefore w:val="1"/></w:trPr></w:trPrChange>';
  assert.equal(await text(word(`<w:tbl>${row(cell('Бассейн', once) + cell('Экскурсия'), before)}</w:tbl>`)), 'Бассейн | Экскурсия');
  // A row that was deleted is no more, whatever is left in it. A deleted end of a paragraph is no deleted row.
  const deleted = '<w:del w:id="3" w:author="x"/>', mark = `<w:tc><w:p><w:pPr><w:rPr>${deleted}</w:rPr></w:pPr><w:r><w:t>Хор</w:t></w:r></w:p></w:tc>`;
  assert.equal(await text(word(`<w:tbl>${row(cell('Вс') + cell('Пн'))}${row(cell('Счёт') + `<w:tc><w:tbl>${row(cell('б'))}</w:tbl></w:tc>`, deleted)}${row(cell('Лес'), '<w:del w:id="4"></w:del>')}${row(mark + cell(`Бассейн</w:t></w:r><w:del w:id="5"><w:r><w:t>13:00</w:t></w:r></w:del><w:r><w:t>`))}</w:tbl>`)), 'Вс | Пн\nХор | Бассейн');
  // A table in a cell has rows of its own, and a cell without a table none.
  assert.equal(await text(word(`<w:tbl>${row(cell('А') + `<w:tc><w:tbl>${row(cell('б') + cell('в'))}${row(cell('г'))}</w:tbl>${p()}</w:tc>` + cell('Д'))}</w:tbl></w:tc>${p('После')}`)), 'А | б | в г | Д\nПосле');
});
test('words struck out or hidden in Word are not read, and a hyphen that keeps a line together is', async () => {
  const run = (properties: string, words: string) => `<w:r w:rsidR="1"><w:rPr>${properties}</w:rPr>${words}</w:r>`, t = (words: string) => `<w:t>${words}</w:t>`;
  assert.equal(await text(word(`<w:p><w:pPr><w:rPr><w:strike/></w:rPr></w:pPr>${run('', t('Забрать в '))}${run('<w:b/><w:strike/>', t('13:00'))}${run('<w:dstrike w:val="true"/>', t('13:15'))}${['<w:vanish/>', '<w:vanish></w:vanish>', '<w:vanish />', '<w:vanish\n/>', "<w:vanish w:val='1'/>", '<w:strike></w:strike>'].map(hidden => run(hidden, t('служебное'))).join('')}${run('<w:strike/><w:vanish w:val="0"/>', t('13:30'))}${run(`<w:strike w:val="0"/><w:vanish w:val='false'></w:vanish>`, t('12:30'))}<w:r>${t(', классы 1')}<w:noBreakHyphen/>${t('3')}</w:r></w:p>`)), 'Забрать в 12:30, классы 1-3');
});
test('what was struck out, and the copy of a text box for older programs, are not read', async () => {
  const box = `<mc:AlternateContent><mc:Choice Requires="wps">${p('Рамка')}</mc:Choice><mc:Fallback>${p('Рамка')}</mc:Fallback></mc:AlternateContent>`;
  assert.equal(await text(word(`<w:p><w:del><w:r><w:delText>в среду</w:delText></w:r></w:del><w:r><w:t>в четверг</w:t><w:tab/><w:t>9:30</w:t><w:br/><w:t>двор</w:t></w:r></w:p>${box}${p('После')}`)), 'в четверг\t9:30\nдвор\nРамка\nПосле');
});
test('an empty Word document has no words, and what is missing of one with pictures is said', async () => {
  const picture = '<w:p><w:r><w:drawing><pic:pic><pic:blipFill><a:blip r:embed="rId3"/></pic:blipFill></pic:pic></w:drawing></w:r></w:p>';
  assert.equal(await text(word(p(' '))), '');
  await assert.rejects(unpackDocument(word(picture)), refused(/only pictures/));
  assert.equal(await text(word(p('Расписание:') + picture)), 'Расписание:\n[Картинки, сноски и вставки в документе не прочитаны]');
  for (const part of ['<w:drawing><dgm:relIds xmlns:r="x" r:dm="rId4"/></w:drawing>', '<w:drawing><c:chart r:id="rId5"/></w:drawing>', '<w:object><o:OLEObject Type="Embed" r:id="rId6"/></w:object>', '<w:pict><v:imagedata r:id="rId7" o:title=""/></w:pict>',
    '<w:drawing><wps:spPr><a:blipFill><a:blip r:embed="rId8"/></a:blipFill></wps:spPr></w:drawing>', '<w:footnoteReference w:id="2"/>', '<w:endnoteReference w:id="2"/>', '<w:commentReference w:id="2"/>', '<w:pict><v:shape><v:textpath string="Сбор в 8:00"/></v:shape></w:pict>', '<m:oMath><m:r><m:t>x</m:t></m:r></m:oMath>', '<w:altChunk r:id="rId9"/>']) {
    const holder = `<w:p><w:r>${part}</w:r></w:p>`;
    assert.match(await text(word(p('Расписание:') + holder)), /^Расписание:\n+\[Картинки, сноски и вставки/, part);
    await assert.rejects(unpackDocument(word(holder)), refused(/only pictures/), part);
  }
  // Links, headers and the paper it is printed on are in most files, and say nothing that is missed.
  const usual = '<w:hyperlink r:id="rId1"><w:r><w:t>форма</w:t></w:r></w:hyperlink>', section = '<w:sectPr><w:headerReference w:type="default" r:id="rId2"/><w:footerReference r:id="rId3"/><w:printerSettings r:id="rId4"/></w:sectPr>';
  assert.equal(await text(word(`<w:p>${usual}</w:p>${section}`)), 'форма');
  // A box that was drawn is not a picture.
  assert.equal(await text(word(`<w:p><w:r><w:drawing><wps:wsp><wps:txbx><w:txbxContent>${p('Сбор')}</w:txbxContent></wps:txbx></wps:wsp></w:drawing></w:r></w:p>`)), 'Сбор');
});
test('the words of a Word file are found under whatever name it gives', async () => {
  const xml = `<w:document xmlns:w="x"><w:body>${p('Сбор в 8:00')}</w:body></w:document>`, kind = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const names = (target: string) => `<?xml version="1.0"?><Relationships><Relationship Id="rId3" Type="${kind}/extended-properties" Target="docProps/app.xml"/><Relationship Id="rId1" Type="${kind}/officeDocument" Target="${target}"/></Relationships>`;
  for (const target of ['word/document2.xml', '/word/document2.xml']) assert.equal(await text(zip({ '_rels/.rels': names(target), 'word/document2.xml': xml })), 'Сбор в 8:00');
  await assert.rejects(unpackDocument(zip({ '_rels/.rels': names('xl/workbook.xml'), 'xl/workbook.xml': '<workbook/>' })), refused(/Not a PDF/));
});
test('a row stays on its line whatever its cells are made of', async () => {
  const cell = (inside: string) => `<w:tc>${inside}</w:tc>`, br = '<w:p><w:r><w:t>8:00</w:t><w:br/><w:t>9:00</w:t></w:r></w:p>';
  assert.equal(await text(word(`<w:tbl><w:tr>${cell(p('Пн') + p('утро'))}${cell(br)}${cell(table(['а', 'б'], ['в', 'г']) + p())}</w:tr></w:tbl>${p('После')}`)), 'Пн утро | 8:00 9:00 | а | б в | г\nПосле');
});
test('ticks and crosses are kept, and a sign nobody knows leaves a mark', async () => {
  const sign = (font: string, char: string) => `<w:r><w:sym w:font="${font}" w:char="${char}"/></w:r>`, run = (words: string) => `<w:r><w:t xml:space="preserve">${words}</w:t></w:r>`;
  assert.equal(await text(word(`<w:p>${sign('Wingdings', 'F0FC')}${run(' Вс ')}${sign('Wingdings', 'F0FB')}${run(' Пн ')}${sign('Wingdings', '00A8')}${run(' Вт ')}${sign('Webdings', 'F0FC')}</w:p>`)), '✓ Вс ✗ Пн ☐ Вт [?]');
});
test('words in a style that hides them are not read', async () => {
  const kind = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships', run = (style: string, words: string) => `<w:r><w:rPr>${style}</w:rPr><w:t>${words}</w:t></w:r>`;
  const styles = `<w:styles><w:docDefaults/>${[
    ['Note', '<w:rPr><w:b/><w:vanish/></w:rPr>'], ['Child', "<w:basedOn w:val='Note'></w:basedOn>"], ['Shown', '<w:basedOn w:val="Note"/><w:rPr><w:vanish w:val="0"/></w:rPr>'],
    ['Plain', '<w:rPr><w:b/></w:rPr>'], ['Round', '<w:basedOn w:val="Round"/>'],
  ].map(([id, inside]) => `<w:style w:type="character" w:styleId="${id}"><w:name w:val="x"/>${inside}</w:style>`).join('')}</w:styles>`;
  const body = `<w:p>${run('<w:rStyle w:val="Note"/>', 'а')}${run('<w:rStyle w:val="Child"/>', 'б')}${run('<w:rStyle w:val="Shown"/>', 'В')}${run('<w:rStyle w:val="Plain"/>', 'Г')}${run('<w:rStyle w:val="Round"/>', 'Д')}${run('<w:rStyle w:val="Note"/><w:vanish w:val="0"/>', 'Е')}${run('', 'Ж')}</w:p>`
    + `<w:p><w:pPr><w:pStyle w:val="Note"/></w:pPr>${run('', 'з')}${run('<w:vanish w:val="0"/>', 'И')}${run('', 'к')}</w:p>${p('Л')}`;
  const named = (target: string) => zip({ 'word/document.xml': `<w:document ><w:body>${body}</w:body></w:document>`, 'word/_rels/document.xml.rels': `<Relationships><Relationship Id="rId1" Type="${kind}/styles" Target="${target}"/></Relationships>`, 'word/styles2.xml': styles });
  for (const target of ['styles2.xml', '/word/styles2.xml']) assert.equal(await text(named(target)), 'ВГДЕЖ\nИ\nЛ');
  // Named in another way the file allows, or not at all.
  for (const names of [`<Relationship Target='styles.xml'\nType='${kind}/styles' Id='rId1'/>`, '', `<Relationship Type="${kind}/styles" Target="../word/styles.xml"/>`]) {
    assert.equal(await text(zip({ 'word/document.xml': `<w:document ><w:body>${body}</w:body></w:document>`, 'word/_rels/document.xml.rels': `<Relationships>${names}</Relationships>`, 'word/styles.xml': styles })), 'ВГДЕЖ\nИ\nЛ', names);
  }
});
test('a text box stands apart from the words it was drawn beside', async () => {
  const box = (before: string) => `<w:p>${before}<w:r><w:pict><w:txbxContent>${p('12 января')}</w:txbxContent></w:pict></w:r><w:r><w:t>двор</w:t></w:r></w:p>`;
  assert.equal(await text(word(box('<w:r><w:t>Сбор в 8:00</w:t></w:r>'))), 'Сбор в 8:00\n12 января\nдвор');
  assert.equal(await text(word(box(''))), '12 января\nдвор');
});
test('of tracked changes only the last state is read', async () => {
  const moved = (tag: string) => `<w:p><w:pPr><w:rPr><w:${tag} w:id="1"/></w:rPr></w:pPr><w:${tag}RangeStart w:id="2"/><w:${tag} w:id="3"><w:r><w:t>Экскурсия 9:00</w:t></w:r></w:${tag}></w:p>`;
  const changed = '<w:p><w:r><w:rPr><w:rPrChange w:id="4"><w:rPr><w:strike/></w:rPr></w:rPrChange></w:rPr><w:t>взять воду</w:t></w:r></w:p>';
  assert.equal(await text(word(`${p('Пн')}${moved('moveFrom')}${p('Вт')}${moved('moveTo')}${changed}`)), 'Пн\n\nВт\nЭкскурсия 9:00\nвзять воду');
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
/** The colour in the middle of a drawn page: 255 is white. */
const middle = ({ picture }: { picture: Uint8Array }) => {
  const file = Buffer.from(picture), width = file.readUInt32BE(16), height = file.readUInt32BE(20), at = file.indexOf('IDAT', 0, 'latin1');
  return inflateSync(file.subarray(at + 4, at + 4 + file.readUInt32BE(at - 4)))[(height >> 1) * (1 + width * 3) + 1 + (width >> 1) * 3];
};
test('ten scanned pages are all drawn, and what was typed into a form is too', { timeout: 60000 }, async () => {
  const scans = await pages(pdf('595 0 0 842 0 0 cm /I Do', { scans: MAX_PAGES }));
  assert.deepEqual(scans.pages.map(page => page && middle(page)), Array(MAX_PAGES).fill(130));
  const field = Buffer.from('<< /Type /Annot /Subtype /Widget /FT /Tx /T (when) /V (15.2) /Rect [100 300 500 540] /P 3 0 R /F 4 /DA (/F1 12 Tf 0 g) /AP << /N 6 0 R >> >>');
  const look = stream(Buffer.from('0 0 400 240 re f'), '/Type /XObject /Subtype /Form /BBox [0 0 400 240]');
  const form = await pages(pdf('', { page: '/Annots [5 0 R]', catalog: '/AcroForm << /Fields [5 0 R] >>', extra: [field, look] }));
  assert.ok(middle(form.pages[0]!)! < 100, `the field is ${middle(form.pages[0]!)}`);
});
test('a page with a picture there was no memory for is not taken for a whole one', { timeout: 60000 }, async () => {
  // The eighth does not fit any more, and a little more is asked for and given after it.
  const extra = [[5100, 3800], [5100, 3800], [2592, 1944], [1600, 1200], [1600, 1200], [2480, 3508], [4000, 3000], [4600, 4000], [4000, 3000]].map(([width, height]) => scan(width, height));
  const album = (count: number) => pdf(extra.slice(0, count).map((_, i) => `q 595 0 0 80 0 ${i * 85} cm /I${i} Do Q`).join('\n'), { extra, resources: `/XObject << ${extra.map((_, i) => `/I${i} ${5 + i} 0 R`).join(' ')} >>` });
  assert.ok((await pages(album(3))).pages[0]);
  assert.deepEqual((await pages(album(9))).pages, [null]);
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
test('a small Word file that says one thing millions of times is read from its beginning', { timeout: 60000 }, async () => {
  const cells = (count: number, inside: string) => `<w:tr>${`<w:tc><w:gridSpan w:val="63"/>${p(inside)}</w:tc>`.repeat(count)}</w:tr>`;
  for (const [body, start] of [[cells(25000, 'a'.repeat(200)), 'aaa'], [cells(30000, 'ש'.repeat(200)), 'ששש'], [`${p('Сбор')}<w:tr>${'<w:gridBefore w:val="63"/>'.repeat(400000)}</w:tr>`, 'Сбор'], [`${p('Сбор')}${'<w:tr><w:tc>'.repeat(400000)}`, 'Сбор']] as const) {
    const said = await text(word(body));
    assert.ok(said.startsWith(start) && said.length < 41000 && said.endsWith('\n[Прочитано только начало документа]'), said.slice(-50));
  }
  const started = Date.now();
  assert.match(await text(word(`<w:p><w:r><w:t>а${' '.repeat(390000)}б</w:t></w:r></w:p>`)), /^а\n\[Прочитано только/);
  assert.ok(Date.now() - started < 10000);
  // What was open when the file broke off is not lost.
  assert.equal(await text(word(`<w:tr><w:tc>${p('Вс')}</w:tc><w:tc><w:tr><w:tc>${p('Пн')}</w:tc><w:tc>${p('Вт')}`)), 'Вс | Пн | Вт');
  assert.equal(await text(word(p('Сбор'))), 'Сбор');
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

const reading = (...answers: (string | undefined | Error | typeof PEOPLE)[]) => {
  const sent: Buffer[] = [], words: string[] = [];
  return { sent, words, model: new DocumentModel({ readPage: async (page, held) => { sent.push(page); words.push(held); const answer = answers[sent.length - 1]; if (answer instanceof Error) throw answer; return answer; } }) };
};
const timeout = Object.assign(new Error('late'), { name: 'TimeoutError' }), bad = new Error('truncated'), away = new ModelUnavailable('away');
const PAGES = '[Прочитан по изображению, даты еврейскими буквами могут быть неточны]', LOST = '[Эту страницу не удалось прочитать]';
const three = pdf(notice, { pages: 3 }), yes = () => true;
test('the pages of a PDF are read one after another and put together', async () => {
  const number = 'BT /F1 12 Tf 300 20 Td (1) Tj ET';
  for (const [answers, said, drawn] of [
    [['один', 'два', 'три'], `${PAGES}\nодин\n\nдва\n\nтри`],
    [['один', undefined, ''], `${PAGES}\nодин\n\n${LOST}`],
    [['', '', ''], ''], [['', undefined, ''], undefined], [[undefined, undefined, undefined], undefined],
    // The file has words where the model sees none.
    [['', '', ''], undefined, notice], [['', '', ''], undefined, 'BT /F1 40 Tf 50 700 Td (15.2 08:30) Tj ET'], [['', 'два', ''], `${PAGES}\n${LOST}\n\nдва\n\n${LOST}`, notice],
  ] as [(string | undefined)[], string | undefined, string?][]) {
    const { model, sent, words } = reading(...answers);
    assert.equal(await model.read(pdf(drawn ?? number, { pages: 3 }), yes), said);
    assert.deepEqual(words, Array(3).fill(drawn === notice ? 'Trip on Monday' : drawn ? '15.2 08:30' : '1'));
    assert.ok(sent.length === 3 && sent.every(page => pictureType(page) === 'image/png'));
  }
  const long = reading(...Array(MAX_PAGES).fill('слова'));
  const more = '[Прочитаны только первые 10 страниц из 24]';
  assert.ok(String(await long.model.read(pdf(notice, { pages: 24 }), yes)).endsWith(`слова\n\n${more}`));
  // Nobody knows whether the others have no words either.
  assert.equal(await reading(...Array(MAX_PAGES).fill('')).model.read(pdf('', { pages: 24 }), yes), more);
  assert.equal(long.sent.length, MAX_PAGES);
});
test('what was read is not lost with a page that fails, unless nobody answers', async () => {
  for (const [answers, asked, said] of [
    [['один', bad, 'три'], 3, `один\n\n${LOST}\n\nтри`], [['один', timeout, 'три'], 3, `один\n\n${LOST}\n\nтри`], [[bad, 'два', bad], 3, `${LOST}\n\nдва\n\n${LOST}`],
    [['один', away], 2], [[timeout], 1], [[bad, bad, bad], 3], [['', timeout, timeout], 3], [['', bad, ''], 3],
  ] as const) {
    const { model, sent } = reading(...answers);
    await assert.rejects(model.read(three, yes), (e: unknown) => said ? e instanceof PartlyRead && e.text === `${PAGES}\n${said}` : e === answers.find(a => a instanceof Error));
    assert.equal(sent.length, asked);
  }
  // Two in a row that wait in vain, and the other seven are not tried.
  const hangs = reading('один', timeout, timeout);
  await assert.rejects(hangs.model.read(pdf(notice, { pages: 10 }), yes), PartlyRead);
  assert.equal(hangs.sent.length, 3);
});
test('a page with people on it leaves a line saying so, and a document of nothing else is a photo of people', async () => {
  const line = '[На этой странице фотография людей, она не прочитана]', numbered = pdf('BT /F1 12 Tf 300 20 Td (1) Tj ET', { pages: 3 });
  for (const [answers, said] of [[['один', PEOPLE, 'три'], `${PAGES}\nодин\n\n${line}\n\nтри`], [[PEOPLE, PEOPLE, PEOPLE], PEOPLE], [['', PEOPLE, ''], PEOPLE], [[PEOPLE, undefined, ''], `${PAGES}\n${line}\n\n${LOST}`]] as const) {
    assert.equal(await reading(...answers).model.read(numbered, yes), said);
  }
  const more = await reading(...Array(MAX_PAGES).fill(PEOPLE)).model.read(pdf(notice, { pages: 24 }), yes);
  // Nothing was read, so it says nothing about whether the model can.
  assert.ok(more instanceof Checked && more.text!.endsWith(`${line}\n\n[Прочитаны только первые 10 страниц из 24]`));
  // Such a page is never shown again to see whether the model is there.
  const failing = reading(PEOPLE, bad, bad, bad, bad, bad);
  await assert.rejects(failing.model.read(three, yes), (e: unknown) => e instanceof PartlyRead && e.text === `${PAGES}\n${line}\n\n${LOST}\n\n${LOST}`);
  await assert.rejects(failing.model.read(three, yes), (e: unknown) => e === bad);
  assert.equal(failing.sent.length, 6);
});
test('no page is shown to the model again once it was made out, to be judged otherwise', async () => {
  const { model, sent } = reading('один', bad, bad, bad, '', bad);
  await assert.rejects(model.read(three, yes), PartlyRead);
  await assert.rejects(model.read(three, yes), (e: unknown) => e instanceof PartlyRead && e.text === `${PAGES}\nодин\n\n${LOST}\n\n${LOST}`);
  // The fifth is an empty one, which only shows that the model is there.
  assert.equal(sent.length, 6); assert.ok(sent[4]!.length < 2000 && !sent.some((page, i) => i !== 4 && page.equals(sent[4]!)));
});
test('a page that fails to be checked does not hide that none can be read', async () => {
  const verdicts = ['{"people":"yes"}', 'garbage', '{"people":"no"}'];
  const request = (async (_url: unknown, init: RequestInit) => (init.body as string).includes('{\\"people\\":')
    ? Response.json({ choices: [{ message: { content: verdicts.shift() }, finish_reason: 'stop' }] }) : new Response('', { status: 400 })) as typeof fetch;
  const model = new DocumentModel(new PictureModel({ visionBaseUrl: 'http://mock/v1', visionModel: 'sees', visionApiKey: '' }, request));
  await assert.rejects(model.read(pdf(notice, { shorter: 2 }), yes), (e: Error) => !(e instanceof PartlyRead) && /HTTP 400/.test(e.message));
});
/** Reads with a new model each time, as after a restart, that says what it is told to about people, and fails to read while `broken`. */
function restarting(verdicts: string[], store = setup().store) {
  const asked: string[] = [], now = { broken: true };
  const request = (async (_url: unknown, init: RequestInit) => {
    const check = (init.body as string).includes('{\\"people\\":'); asked.push(check ? 'check' : 'read');
    if (!check && now.broken) return new Response('', { status: 503 });
    return Response.json({ choices: [{ message: { content: check ? `{"people":"${verdicts.shift()}"}` : '{"kind":"text","text":"слова"}' }, finish_reason: 'stop' }] });
  }) as typeof fetch;
  return { asked, now, store, model: () => new DocumentModel(new PictureModel({ visionBaseUrl: 'http://mock/v1', visionModel: 'sees', visionApiKey: '' }, request, store.withheld)) };
}
test('a page of people stays unread after a restart, whatever the model says then', async () => {
  const { asked, now, model, store } = restarting(['yes', 'no', 'no', 'no']), file = pdf(notice, { shorter: 1 });
  await assert.rejects(model().read(file, yes), ModelUnavailable);
  now.broken = false;
  assert.equal(await model().read(file, yes), `${PAGES}\n[На этой странице фотография людей, она не прочитана]\n\nслова`);
  assert.deepEqual(asked, ['check', 'check', 'read', 'check', 'read']); store.close();
});
test('words read from a page are taken back once it is found to show people', async () => {
  const { store } = setup(), one = pdf(notice, { shorter: 1 }), answers = ['один', bad];
  const model = new DocumentModel({ readPage: async () => { const answer = answers.shift(); if (answer instanceof Error) throw answer; return answer as string; }, withheld: store.withheld });
  const partly = await model.read(one, yes).then(() => assert.fail(), (e: PartlyRead) => e);
  assert.equal(partly.text, `${PAGES}\nодин\n\n${LOST}`);
  const { pages: [page] } = await pages(one);
  store.withheld.add(createHash('sha256').update(page!.picture).digest('hex'));
  assert.equal(partly.text, `${PAGES}\n[На этой странице фотография людей, она не прочитана]\n\n${LOST}`); store.close();
});
test('a document of which every page is known says nothing about the model, which is not asked', async () => {
  for (const pages of [2, 11]) {
    const { asked, model, store } = restarting(['yes']), file = pdf(notice, { pages });
    await model().read(file, yes);
    const again = await model().read(file, yes);
    assert.ok(again instanceof Unasked && !(again instanceof Checked) && (pages === 11 || again.text === PEOPLE));
    assert.deepEqual(asked, ['check']); store.close();
  }
});
test('documents of photos do not speak against one that cannot be read while nothing can', async () => {
  let photos = false, asked = 0;
  const request = (async (_url: unknown, init: RequestInit) => {
    if (!(init.body as string).includes('{\\"people\\":')) return new Response('', { status: 400 });
    return photos && ++asked % 2 === 0 ? new Response('', { status: 400 }) : Response.json({ choices: [{ message: { content: `{"people":"${photos ? 'yes' : 'no'}"}` }, finish_reason: 'stop' }] });
  }) as typeof fetch;
  const env = setup(); env.store.set('wa:status', 'connected');
  const add = (name: string, at: number) => env.store.insert(fixture(name, { kind: 'document', text: `[Документ: ${name}${UNREAD_DOCUMENT}`, attachment: name }), at);
  const reader = new AttachmentReader(env.service, 'document', new DocumentModel(new PictureModel({ visionBaseUrl: 'http://mock/v1', visionModel: 'sees', visionApiKey: '' }, request)), undefined,
    async source => { photos = source !== 'good'; return photos ? pdf(notice, { shorter: 1, box: `0 0 595 ${500 - 20 * Number(source.slice(6))}` }) : pdf(notice); });
  add('good', now);
  for (let i = 0; i < 4; i++) { const at = now + i * 60 * minute; add(`photos${i}`, at); await reader.tick(() => at); await reader.tick(() => at + 20 * minute); }
  assert.equal(env.store.db.prepare("SELECT state FROM attachments a JOIN messages m ON m.id=a.message_id WHERE external_id='good'").get()!.state, 'waiting'); env.store.close();
});
test('a document no longer wanted is not read any further, and the model is not asked without need', async () => {
  const { model, sent } = reading('один', 'два', 'три');
  assert.equal(await model.read(three, () => sent.length < 1), undefined);
  assert.equal(sent.length, 1);
  const none = reading();
  assert.deepEqual(await none.model.read(word(p('Сбор в 8:00')), yes), new Unasked('Сбор в 8:00'));
  assert.deepEqual(await none.model.read(pdf(notice, { box: '0 0 1 100000' }), yes), new Unasked());
  assert.equal(none.sent.length, 0);
});
const minute = 60000;
/** Documents in a chat and a reader that finds them by name. */
function shelf(files: Record<string, Buffer>, readPage: () => Promise<string | undefined | typeof PEOPLE>) {
  const env = setup(); env.store.set('wa:status', 'connected');
  const add = (name: string, at: number) => env.store.insert(fixture(name, { kind: 'document', text: `[Документ: ${name}${UNREAD_DOCUMENT}`, attachment: name }), at);
  const reader = new AttachmentReader(env.service, 'document', new DocumentModel({ readPage }), undefined, async source => files[source]!);
  const of = (name: string) => ({ ...env.store.db.prepare('SELECT a.state,m.text FROM attachments a JOIN messages m ON m.id=a.message_id WHERE m.external_id=?').get(name)! }) as { state: string; text: string };
  return { env, reader, add, of, tick: (at: number) => reader.tick(() => at), error: () => env.store.get('attachments:document:error', null) };
}
test('Word files say nothing about a model that refuses everything, and cost no PDF', { timeout: 60000 }, async () => {
  const docx = word(p('Сбор в 8:00')), files = { pdf: pdf(notice), a: docx, b: docx, c: docx, d: docx };
  for (const failure of [Object.assign(new Error('late'), { name: 'TimeoutError' }), away]) {
    const { env, add, of, tick, error } = shelf(files, async () => { throw failure; });
    let at = now; add('pdf', at); await tick(at);
    for (const name of ['a', 'b', 'c', 'd'] as const) { add(name, at += 30 * minute); await tick(at); await tick(at += 6 * minute); assert.equal(of(name).state, 'read'); }
    assert.equal(of('pdf').state, 'waiting'); assert.ok(error()); env.store.close();
  }
});
test('what was read of a document is kept too when the model hangs at the last attempt', async () => {
  const answers: (string | Error)[] = ['один', bad, 'три', bad, 'один', 'другой', timeout, timeout];
  const { env, add, of, tick } = shelf({ pdf: three, other: pdf(notice) }, async () => { const answer = answers.shift()!; if (answer instanceof Error) throw answer; return answer; });
  add('pdf', now); await tick(now); await tick(now + 10 * minute);
  add('other', now + 11 * minute); await tick(now + 11 * minute); assert.equal(of('other').state, 'read');
  await tick(now + 40 * minute);
  assert.equal(of('pdf').text, `[Документ: pdf; его текст:]\n${PAGES}\nодин\n\n${LOST}\n\nтри`);
  assert.equal(answers.length, 0); env.store.close();
});
test('what was read of a document is not kept once nobody may read it any more', async () => {
  // WhatsApp is unlinked while the last answer is awaited, or the message is deleted before it is asked for.
  const answers: (string | Error)[] = ['один', bad, 'три', bad, 'один', bad, 'один', bad, 'один'];
  const { env, reader, add, of, tick } = shelf({ pdf: three }, async () => { const answer = answers.shift()!; if (answers.length === 3) env.store.set('wa:status', 'disabled'); if (answer instanceof Error) throw answer; return answer; });
  const faults = (reader as unknown as { faults: Map<string, unknown> }).faults;
  add('pdf', now); await tick(now); await tick(now + 10 * minute); await tick(now + 30 * minute);
  assert.equal(answers.length, 3); assert.equal(of('pdf').state, 'waiting'); assert.ok(of('pdf').text.endsWith(UNREAD_DOCUMENT));
  env.store.set('wa:status', 'connected'); assert.equal(faults.size, 1);
  env.store.edit(fixture('pdf').chatId, 'pdf', DELETED, now + 31 * minute, true);
  await tick(now + 32 * minute); assert.deepEqual([faults.size, answers.length], [0, 3]); env.store.close();
});
test('a page made out once is kept, whichever fails later, and the model is known to be back', async () => {
  // The second page never comes, and the third not the first time. Before that nobody answers.
  const answers: (string | Error)[] = [away, 'один', timeout, bad, timeout, 'один', 'завтра', timeout, 'один'];
  const { env, add, of, tick, error } = shelf({ pdf: three }, async () => { const answer = answers.shift()!; if (answer instanceof Error) throw answer; return answer; });
  add('pdf', now); await tick(now); assert.ok(error());
  await tick(now + 20 * minute); assert.equal(error(), null);
  await tick(now + 60 * minute); assert.equal(of('pdf').state, 'waiting');
  await tick(now + 120 * minute);
  assert.equal(of('pdf').text, `[Документ: pdf; его текст:]\n${PAGES}\nодин\n\n${LOST}\n\nзавтра`); assert.equal(answers.length, 0); env.store.close();
  // A page read before nobody answered any more is kept, and not asked about again.
  const cut = reading('один', away, 'два', 'три');
  await assert.rejects(cut.model.read(three, yes), ModelUnavailable);
  assert.equal(await cut.model.read(three, yes), `${PAGES}\nодин\n\nдва\n\nтри`);
  // So is one read before WhatsApp was cut off.
  const off = reading('', 'два', 'три'), numbered = pdf('BT /F1 12 Tf 300 20 Td (1) Tj ET', { pages: 3 });
  let asked = 0;
  assert.equal(await off.model.read(numbered, () => asked++ < 1), undefined);
  assert.equal(await off.model.read(numbered, yes), `${PAGES}\nдва\n\nтри`);
  // One made out before shows whether the model is there. When that fails too, it is asked about no more.
  const useless = reading('один', bad, bad, bad, bad, bad);
  await assert.rejects(useless.model.read(three, yes), PartlyRead);
  await assert.rejects(useless.model.read(three, yes), (e: unknown) => e === bad);
  assert.equal(useless.sent.length, 6);
  const hung = reading('один', bad, bad, timeout, timeout);
  await assert.rejects(hung.model.read(three, yes), PartlyRead);
  await assert.rejects(hung.model.read(three, yes), (e: unknown) => e === timeout);
  assert.equal(hung.sent.length, 5);
  // When every page came at one time or another, nothing is missing.
  const parts = reading('один', bad, 'три', 'другой', bad, 'раз', 'два');
  await assert.rejects(parts.model.read(three, yes), PartlyRead);
  await assert.rejects(parts.model.read(pdf(notice, { pages: 2 }), yes), PartlyRead);
  assert.equal(await parts.model.read(pdf(notice), yes), `${PAGES}\nраз`);
  assert.equal(await parts.model.read(three, yes), `${PAGES}\nодин\n\nдва\n\nтри`);
});
test('a document with a page that keeps failing is tried three times, and the rest of it kept', async () => {
  let asked = 0;
  const { env, add, of, tick, error } = shelf({ pdf: three }, async () => { if ([2, 4, 6].includes(++asked)) throw bad; return 'слова'; });
  add('pdf', now);
  for (const [after, state] of [[0, 'waiting'], [10, 'waiting'], [30, 'read']] as const) { await tick(now + after * minute); assert.equal(of('pdf').state, state); }
  assert.equal(of('pdf').text, `[Документ: pdf; его текст:]\n${PAGES}\nслова\n\n${LOST}\n\nслова`);
  // Twice one page more, to know that the model is there.
  assert.deepEqual([asked, error()], [7, null]); env.store.close();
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
  for (const [answer, told] of [['Сбор в 8:00', '[Документ: Список.docx; его текст:]\nСбор в 8:00'], ['', '[Документ: Список.docx; в нём нет текста]'], [PEOPLE, '[Документ: Список.docx; в нём фотографии людей, не прочитаны]']] as const) {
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
