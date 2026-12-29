import {
  CONTACT_CSV_ENCODING_ERROR,
  parseContactCsv,
  parseVCardContacts,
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

async function readFile(file: File, confirmHebrew: () => boolean): Promise<RawContact[]> {
  if (file.size > MAX_EXCEL_FILE_BYTES) throw new Error("הקובץ גדול מדי. הגודל המרבי הוא 5MB.");
  const extension = file.name.match(/\.([^.]+)$/u)?.[1]?.toLowerCase();
  if (extension === "xls")
    throw new Error("קובצי XLS ישנים אינם נתמכים. שמרו את הקובץ כ־XLSX או CSV.");
  if (extension === "xlsx") return readContactSpreadsheet(file);
  if (extension === "csv") return readCsv(new Uint8Array(await file.arrayBuffer()), confirmHebrew);
  if (
    extension === "vcf" ||
    extension === "vcard" ||
    (!extension && /^text\/(?:x-)?vcard(?:;|$)/i.test(file.type))
  )
    return parseVCardContacts(await file.text());
  throw new Error("יש לבחור קובץ VCF, CSV או XLSX.");
}

/** Read locally, one file at a time. Only expose the batch once every file has parsed. */
export async function readContactFiles(
  files: readonly File[],
  confirmHebrew?: (fileNumber: number) => boolean,
): Promise<RawContact[]> {
  const contacts: RawContact[] = [];
  for (const [index, file] of files.entries()) {
    try {
      const parsed = await readFile(file, () => confirmHebrew?.(index + 1) ?? false);
      if (!parsed.length) throw new Error("לא נמצאו אנשי קשר בקובץ.");
      for (const contact of parsed) contacts.push(contact);
    } catch (cause) {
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
