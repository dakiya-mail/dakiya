import { inflateRawSync } from 'node:zlib';
import { runApart } from './apart.js';

/**
 * The words inside attachments, for the search index: PDFs, Word, Excel and PowerPoint files and their OpenDocument
 * counterparts, and plain text of every sort. Pictures, sound and video have no words to find; anything else is left.
 */

type Reader = 'pdf' | 'word' | 'sheet' | 'slides' | 'open' | 'text' | 'html';

const BY_EXTENSION: Record<string, Reader> = {
  pdf: 'pdf',
  docx: 'word',
  docm: 'word',
  xlsx: 'sheet',
  xlsm: 'sheet',
  pptx: 'slides',
  pptm: 'slides',
  odt: 'open',
  ods: 'open',
  odp: 'open',
  txt: 'text',
  csv: 'text',
  tsv: 'text',
  md: 'text',
  log: 'text',
  json: 'text',
  xml: 'text',
  ics: 'text',
  vcf: 'text',
  yaml: 'text',
  yml: 'text',
  html: 'html',
  htm: 'html',
};

/** How an attachment's words would be read, or undefined when it has none Dakiya can read. */
export function readerFor(filename: string, mimeType: string): Reader | undefined {
  const extension = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase();
  if (extension && BY_EXTENSION[extension]) return BY_EXTENSION[extension];
  const type = mimeType.toLowerCase();
  if (type === 'application/pdf') return 'pdf';
  if (type === 'text/html') return 'html';
  if (type.startsWith('text/')) return 'text';
  return undefined;
}

/** Whether a file is a kind whose whole content is needed to read it: a cut-off PDF or zip cannot be opened. */
export const needsWhole = (reader: Reader) => reader !== 'text' && reader !== 'html';

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const entities = (text: string) =>
  text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });

/**
 * The text of an XML document, a line where a paragraph or row ends, without its markup. As everywhere here, a pattern
 * looking for a tag stops at the next "<": one that read on to a ">" that never comes would, from every "<" of a file
 * made of them, take hours.
 */
function xmlText(xml: string, breaks: RegExp): string {
  return entities(xml.replace(breaks, '\n').replace(/<[^<>]+>/g, ' ')).replace(/[ \t]+/g, ' ');
}

/** What is unpacked of one file, at most, and out of how many parts: a small zip can hold gigabytes. */
const UNPACKED_BYTES = 20 * 1024 * 1024;
const UNPACKED_PARTS = 1000;

/**
 * The files of a zip whose names match, in name order, as text. Together they are held to a size as they are unpacked,
 * whatever size the zip says they are, so a crafted one cannot fill the memory or keep the server busy. Read from the
 * list at the end of the zip, as programs that open such files do.
 */
function zipped(bytes: Uint8Array, wanted: RegExp): string[] {
  const zip = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) return [];
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const parts: { name: string; packed: boolean; from: number; size: number }[] = [];
  for (let i = 0; i < count && parts.length < UNPACKED_PARTS && zip.readUInt32LE(at) === 0x02014b50; i += 1) {
    const nameLength = zip.readUInt16LE(at + 28);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    const method = zip.readUInt16LE(at + 10);
    if (wanted.test(name) && (method === 0 || method === 8)) {
      const header = zip.readUInt32LE(at + 42);
      parts.push({ name, packed: method === 8, from: header + 30 + zip.readUInt16LE(header + 26) + zip.readUInt16LE(header + 28), size: zip.readUInt32LE(at + 20) });
    }
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  const texts: string[] = [];
  let room = UNPACKED_BYTES;
  for (const part of parts.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))) {
    const data = zip.subarray(part.from, part.from + part.size);
    if (room <= 0) break;
    let text: Buffer;
    try {
      // Stops by itself once it would pass the room left.
      text = part.packed ? inflateRawSync(data, { maxOutputLength: room }) : data.subarray(0, room);
    } catch (err) {
      if ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') break;
      continue;
    }
    room -= text.length;
    texts.push(text.toString('utf8'));
  }
  return texts;
}

/** At most this many pages of a PDF are read; the words that find a document are seldom further in. */
const PDF_PAGES = 40;

/** Read in a process of its own: a small PDF can unpack to more than the machine holds. */
async function pdfText(bytes: Uint8Array): Promise<string> {
  const text = await runApart(
    'unpdf',
    `const pdf = await lib.getDocumentProxy(new Uint8Array(input));
    const pages = [];
    for (let n = 1; n <= Math.min(pdf.numPages, ${PDF_PAGES}); n += 1) {
      const content = await (await pdf.getPage(n)).getTextContent();
      pages.push(content.items.map((item) => ('str' in item ? item.str : '')).join(' '));
    }
    return pages.join('\\n').slice(0, 5_000_000);`,
    bytes,
    { timeoutMs: 20_000, memoryMb: 512 },
  );
  return text?.toString('utf8') ?? '';
}

/** The words of one attachment, up to `maxChars`. Empty when it cannot be read; a broken file is never an error. */
export async function attachmentText(filename: string, mimeType: string, bytes: Uint8Array, maxChars: number): Promise<string> {
  const reader = readerFor(filename, mimeType);
  if (!reader) return '';
  try {
    let text: string;
    switch (reader) {
      case 'pdf':
        text = await pdfText(bytes);
        break;
      case 'word':
        text = zipped(bytes, /^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/).map((xml) => xmlText(xml, /<\/w:p>|<w:br\/>|<w:tab\/>/g)).join('\n');
        break;
      case 'sheet':
        // The words are in the shared strings; cells typed inline keep their own.
        text = zipped(bytes, /^xl\/(sharedStrings|worksheets\/sheet\d+)\.xml$/)
          .map((xml) => (/<sst\b/.test(xml) ? xmlText(xml, /<\/si>/g) : xml.split('<is>').slice(1).filter((cell) => cell.includes('</is>')).map((cell) => xmlText(cell.slice(0, cell.indexOf('</is>')), /<\/t>/g)).join('\n')))
          .join('\n');
        break;
      case 'slides':
        text = zipped(bytes, /^ppt\/(slides\/slide\d+|notesSlides\/notesSlide\d+)\.xml$/).map((xml) => xmlText(xml, /<\/a:p>/g)).join('\n');
        break;
      case 'open':
        text = zipped(bytes, /^content\.xml$/).map((xml) => xmlText(xml, /<\/text:(p|h)>|<text:line-break\/>|<\/table:table-row>/g)).join('\n');
        break;
      case 'html':
        text = entities(new TextDecoder('utf-8').decode(bytes).replace(/<(script|style)\b[\s\S]*?(<\/\1>|$)/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n').replace(/<[^<>]+>/g, ' '));
        break;
      case 'text':
        text = new TextDecoder('utf-8').decode(bytes);
        break;
    }
    return text
      .replace(/\u0000/g, '')
      .replace(/[ \t]+/g, ' ')
      .replace(/\s+/g, (space) => (space.includes('\n') ? '\n' : space))
      .trim()
      .slice(0, maxChars);
  } catch {
    return '';
  }
}
