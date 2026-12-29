import { parseContactCsv, parseVCardContacts, type RawContact } from "./contact-import.ts";
import { MAX_EXCEL_FILE_BYTES, readContactSpreadsheet } from "./excel-files.ts";

async function readFile(file: File): Promise<RawContact[]> {
  if (file.size > MAX_EXCEL_FILE_BYTES) throw new Error("הקובץ גדול מדי. הגודל המרבי הוא 5MB.");
  const extension = file.name.match(/\.([^.]+)$/u)?.[1]?.toLowerCase();
  if (extension === "xls")
    throw new Error("קובצי XLS ישנים אינם נתמכים. שמרו את הקובץ כ־XLSX או CSV.");
  if (extension === "xlsx") return readContactSpreadsheet(file);
  if (extension === "csv") return parseContactCsv(await file.text());
  if (
    extension === "vcf" ||
    extension === "vcard" ||
    (!extension && /^text\/(?:x-)?vcard(?:;|$)/i.test(file.type))
  )
    return parseVCardContacts(await file.text());
  throw new Error("יש לבחור קובץ VCF, CSV או XLSX.");
}

/** Read locally, one file at a time. Only expose the batch once every file has parsed. */
export async function readContactFiles(files: readonly File[]): Promise<RawContact[]> {
  const contacts: RawContact[] = [];
  for (const [index, file] of files.entries()) {
    try {
      const parsed = await readFile(file);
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
