import {
  CONTACT_CSV_ENCODING_ERROR,
  parseContactCsv,
  parseVCardContacts,
  readVCardHeader,
  type RawContact,
} from "./contact-import.ts";
import { MAX_EXCEL_FILE_BYTES, readContactSpreadsheet } from "./excel-files.ts";

function readCsv(bytes: Uint8Array, confirmHebrew: () => boolean): RawContact[] {
  const [a, b, c] = bytes;
  const utf16 =
    a === 0xff && b === 0xfe ? "utf-16le" : a === 0xfe && b === 0xff ? "utf-16be" : null;
  let text: string;
  try {
    text = new TextDecoder(utf16 ?? "utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Only offer the legacy Hebrew interpretation for unmarked text.
    if (utf16 || (a === 0xef && b === 0xbb && c === 0xbf) || bytes.includes(0))
      throw new Error(CONTACT_CSV_ENCODING_ERROR);
    let contacts: RawContact[];
    try {
      contacts = parseContactCsv(new TextDecoder("windows-1255", { fatal: true }).decode(bytes));
    } catch {
      throw new Error(CONTACT_CSV_ENCODING_ERROR);
    }
    if (!contacts.some((contact) => /[א-ת]/u.test(contact.fullName)) || !confirmHebrew())
      throw new Error(CONTACT_CSV_ENCODING_ERROR);
    return contacts;
  }
  return parseContactCsv(text);
}

const CR = 13,
  LF = 10,
  SPACE = 32,
  TAB = 9;

function parseVCardBytes(bytes: Uint8Array): RawContact[] {
  // RFC 6350 §3.2: some writers fold inside a UTF-8 character. Repair only
  // those folds here. The parser needs other line breaks for quoted-printable
  // values, detached continuations and property boundaries.
  let length = 0;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if ((byte === CR || byte === LF) && bytes[i - 1] >= 0x80) {
      const marker = i + (byte === CR && bytes[i + 1] === LF ? 2 : 1);
      const next = bytes[marker + 1];
      if ((bytes[marker] === SPACE || bytes[marker] === TAB) && next >= 0x80 && next < 0xc0) {
        i = marker;
        continue;
      }
    }
    bytes[length++] = byte;
  }
  return parseVCardContacts(new TextDecoder().decode(bytes.subarray(0, length)));
}

// Keep the vCard parser's input bounded even when a phone embeds an entire photo
// album. Keep the PHOTO header as a field boundary so the preceding name / number
// cannot absorb a continuation. Only decode the retained UTF-8 bytes once complete.
async function readVCard(file: File, isCurrent: () => boolean): Promise<RawContact[]> {
  if (file.size <= MAX_EXCEL_FILE_BYTES)
    return parseVCardBytes(new Uint8Array(await file.arrayBuffer()));
  const bytes = new Uint8Array(MAX_EXCEL_FILE_BYTES);
  const decoder = new TextDecoder();
  const chunkSize = 256 * 1024;
  let size = 0;
  const COLON = 58,
    QUOTE = 34,
    EQUALS = 61;
  let headerStart = 0;
  let inQuotes = false;
  let base64Photo = false;
  let lineStart = true;
  let field: "header" | "value" | "quoted" | "photo" | "photo-fold" = "header";
  let lastCR = false;
  const append = (byte: number) => {
    // A full provisional line can only be discarded as photo data. If the
    // line becomes a property instead, its delimiter must still fit below.
    if (size === bytes.length && base64Photo && field === "header") return;
    if (size === bytes.length)
      throw new Error("נתוני ה־VCF ללא תמונות גדולים מ־5MB. פצלו את הרשימה לכמה קבצים.");
    bytes[size++] = byte;
  };
  for (let start = 0; start < file.size; start += chunkSize) {
    if (!isCurrent()) return [];
    const chunk = await file.slice(start, start + chunkSize).arrayBuffer();
    if (!isCurrent()) return [];
    for (const byte of new Uint8Array(chunk)) {
      const crlf = lastCR && byte === LF;
      lastCR = byte === CR;
      if (crlf) continue;
      // vCard 2.1 photo data may span unindented lines. Wait for a new logical
      // line before discarding one: "NO" followed by " TE:..." is a NOTE.
      const folded = byte === SPACE || byte === TAB;
      if (lineStart && base64Photo && field === "header" && !folded) {
        size = headerStart;
        field = "photo-fold";
      }
      if (lastCR || byte === LF) {
        if (field !== "photo-fold" || lineStart) append(LF);
        if (lineStart) {
          field = "value";
          base64Photo = false;
        }
        lineStart = true;
        continue;
      }
      if (lineStart) {
        lineStart = false;
        // A soft break keeps the next line inside a quoted-printable value,
        // even if it looks like a new PHOTO or TEL property.
        const soft = field === "quoted" && bytes[size - 2] === EQUALS;
        if (folded) {
          if (field === "photo") field = "photo-fold";
        } else if (!soft) {
          field = "header";
          inQuotes = false;
          headerStart = size;
        }
      }
      if (field === "photo" || field === "photo-fold") continue;
      if (base64Photo && field === "header" && !folded) {
        // A colon, parameter or any other non-base64 character ends the block.
        base64Photo =
          (byte >= 65 && byte <= 90) ||
          (byte >= 97 && byte <= 122) ||
          (byte >= 48 && byte <= 57) ||
          byte === 43 ||
          byte === 47 ||
          byte === EQUALS;
      }
      append(byte);
      if (field === "header" && byte === QUOTE) inQuotes = !inQuotes;
      if (field === "header" && byte === COLON && !inQuotes) {
        const lines = decoder.decode(bytes.subarray(headerStart, size)).split("\n");
        const header = readVCardHeader(lines, 0);
        base64Photo = header?.key === "PHOTO" && header.base64 && !header.quotedPrintable;
        if (header?.quotedPrintable) field = "quoted";
        else field = header?.key === "PHOTO" ? "photo" : "value";
      }
    }
  }
  return parseVCardBytes(bytes.subarray(0, size));
}

async function readFile(
  file: File,
  confirmHebrew: () => boolean,
  isCurrent: () => boolean,
): Promise<RawContact[]> {
  const extension = file.name.match(/\.([^.]+)$/u)?.[1]?.toLowerCase();
  if (
    extension === "vcf" ||
    extension === "vcard" ||
    (!extension && /^text\/(?:x-)?vcard(?:;|$)/i.test(file.type))
  )
    return readVCard(file, isCurrent);
  if (file.size > MAX_EXCEL_FILE_BYTES) throw new Error("הקובץ גדול מדי. הגודל המרבי הוא 5MB.");
  if (extension === "xls")
    throw new Error("קובצי XLS ישנים אינם נתמכים. שמרו את הקובץ כ־XLSX או CSV.");
  if (extension === "xlsx") return readContactSpreadsheet(file);
  if (extension === "csv") return readCsv(new Uint8Array(await file.arrayBuffer()), confirmHebrew);
  throw new Error("יש לבחור קובץ VCF, CSV או XLSX.");
}

/** Read locally, one file at a time. Only expose the batch once every file has parsed. */
export async function readContactFiles(
  files: readonly File[],
  confirmHebrew?: (fileNumber: number) => boolean,
  isCurrent: () => boolean = () => true,
): Promise<RawContact[]> {
  const contacts: RawContact[] = [];
  for (const [index, file] of files.entries()) {
    try {
      if (!isCurrent()) return [];
      const parsed = await readFile(file, () => confirmHebrew?.(index + 1) ?? false, isCurrent);
      if (!isCurrent()) return [];
      if (!parsed.length) throw new Error("לא נמצאו אנשי קשר בקובץ.");
      for (const contact of parsed) contacts.push(contact);
    } catch (cause) {
      if (!isCurrent()) return [];
      const message =
        cause instanceof Error && cause.name === "Error"
          ? cause.message
          : "לא הצלחנו לקרוא את הקובץ. בדקו את הפורמט ונסו שוב.";
      throw new Error(
        files.length > 1 ? `קובץ ${index + 1} מתוך ${files.length} · ${message}` : message,
      );
    }
  }
  return contacts;
}
