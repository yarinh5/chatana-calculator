import assert from "node:assert/strict";
import test from "node:test";
import readExcelFile from "read-excel-file/browser";
import writeExcelFile from "write-excel-file/browser";
import {
  readContactSpreadsheet,
  readGuestSpreadsheetText,
  toExcelSheetData,
} from "../src/lib/excel-files.ts";

async function workbook(name, sheets) {
  const blob = await writeExcelFile(sheets).toBlob();
  return new File([blob], name, { type: blob.type });
}

test("writes and reads a two-sheet guest workbook with Hebrew and literal formula-looking text", async () => {
  const file = await workbook("guests.xlsx", [
    {
      sheet: "מוזמנים",
      data: toExcelSheetData(
        ["שם מלא", "טלפון"],
        [{ "שם מלא": '=HYPERLINK("https://example.com")', טלפון: "+972501234567" }],
      ),
    },
    {
      sheet: "פירוט אישי",
      data: toExcelSheetData(["שם משתתף", "גיל"], [{ "שם משתתף": "דנה", גיל: "מבוגר" }]),
    },
  ]);
  const sheets = await readExcelFile(file);
  assert.equal(sheets.length, 2);
  assert.equal(sheets[0].sheet, "מוזמנים");
  assert.equal(sheets[1].sheet, "פירוט אישי");
  assert.equal(sheets[0].data[1][0], '=HYPERLINK("https://example.com")');
  const guestText = await readGuestSpreadsheetText(file);
  assert.match(guestText, /שם מלא,טלפון/u);
  assert.match(guestText, /דנה,מבוגר/u);
});

test("smart reimport of a guest export keeps only group names, sizes, sides and phones", async () => {
  const group = {
    "שם מלא": "כהן, מיה ודן",
    "מספר אנשים": 2,
    צד: "כלה",
    "קטגוריית קבוצה": "חברים",
    קרבה: "עבודה",
    "צריכים הסעה": "כן",
    "נקודת איסוף": "private pickup",
    טלפון: "0501234567",
    אימייל: "private@example.test",
    הערות: "private note",
  };
  const members = {
    sheet: "פירוט אישי",
    data: toExcelSheetData(
      ["שם קבוצה", "שם משתתף", "גיל", "מנה", "הערות תזונה", "נגישות"],
      [{ "שם משתתף": "member name", "הערות תזונה": "private diet", נגישות: "private access" }],
    ),
  };
  const expected = 'שם מלא,מספר אנשים,צד,טלפון\n"כהן, מיה ודן",2,כלה,0501234567\nמשפחת לב,3,חתן,';
  const rows = [
    { ...group, הגעה: "הגיע", "הגיעו בפועל": 1, מתנה: 345.67, "אמצעי תשלום": "Bit" },
    { "שם מלא": "משפחת לב", "מספר אנשים": 3, צד: "חתן" },
  ];
  const groups = { sheet: "מוזמנים", data: toExcelSheetData(Object.keys(rows[0]), rows) };
  const file = await workbook("guest-list.xlsx", [groups, members]);
  assert.equal(await readGuestSpreadsheetText(file), expected);

  // Optional attendance and gift columns may be absent depending on the exporting role.
  const limited = await workbook("renamed.xlsx", [
    { sheet: "אחר", data: toExcelSheetData(["private"], [{ private: "unrelated notes" }]) },
    { sheet: "מוזמנים", data: toExcelSheetData(Object.keys(group).reverse(), rows) },
    members,
  ]);
  assert.equal(await readGuestSpreadsheetText(limited), expected);
});

test("contact spreadsheets use structured names when display names are blank and split phone lists", async () => {
  const file = await workbook("contact-list.xlsx", [
    {
      sheet: "אנשי קשר",
      data: toExcelSheetData(
        ["שם מלא", "שם פרטי", "שם משפחה", "נייד"],
        [
          {
            "שם מלא": " ",
            "שם פרטי": "נועה",
            "שם משפחה": "כהן",
            נייד: "0501000701 ::: 0521000702",
          },
          { "שם מלא": "אביב בר", "שם פרטי": "אביב", "שם משפחה": "אחר", נייד: "0501000703" },
        ],
      ),
    },
  ]);
  assert.deepEqual(await readContactSpreadsheet(file), [
    { fullName: "נועה כהן", givenName: "נועה", phones: ["0501000701", "0521000702"] },
    { fullName: "אביב בר", givenName: "אביב", phones: ["0501000703"] },
  ]);
});

test("Hebrew Excel mobile and work columns stay available for destination review", async () => {
  const item = {
    "שם פרטי": "דנה",
    "שם משפחה": "כהן",
    "טלפון בעבודה": "030012345",
    "טלפון נייד": "0500012345",
    "טלפון 1 - ערך": "030012346",
    "טלפון 1 - סוג": "פקס",
    "טלפון לחירום": "0500012346",
  };
  const file = await workbook("contacts.xlsx", [
    { sheet: "אנשי קשר", data: toExcelSheetData(Object.keys(item), [item]) },
  ]);
  assert.deepEqual(await readContactSpreadsheet(file), [
    { fullName: "דנה כהן", givenName: "דנה", phones: ["030012345", "0500012345"] },
  ]);
});

test("Excel export phone labels match by number even when reordered", async () => {
  const file = await workbook("contacts.xlsx", [
    {
      sheet: "אנשי קשר",
      data: toExcelSheetData(
        ["Name", "Phone 1 - Value", "Phone 2 - Type", "Phone 2 - Value", "Phone 1 - Type"],
        [
          {
            Name: "דנה",
            "Phone 1 - Value": "030001234",
            "Phone 2 - Type": "Mobile",
            "Phone 2 - Value": "0500012345",
            "Phone 1 - Type": "Home Fax",
          },
          { Name: "אור", "Phone 2 - Type": "פקס", "Phone 2 - Value": "030001234" },
        ],
      ),
    },
  ]);
  assert.deepEqual(await readContactSpreadsheet(file), [
    { fullName: "דנה", phones: ["0500012345"] },
    { fullName: "אור", phones: [] },
  ]);
});

test("reads Excel contacts from first sheet without saving or guessing a missing leading zero", async () => {
  const file = await workbook("contacts.xlsx", [
    {
      sheet: "אנשי קשר",
      data: toExcelSheetData(
        ["שם מלא", "טלפון"],
        [
          { "שם מלא": "דנה כהן", טלפון: "+972501234567" },
          { "שם מלא": "אורי לוי", טלפון: 501234568 },
        ],
      ),
    },
    {
      sheet: "אחר",
      data: toExcelSheetData(
        ["שם מלא", "טלפון"],
        [{ "שם מלא": "לא יובא", טלפון: "+972501234569" }],
      ),
    },
  ]);
  const contacts = await readContactSpreadsheet(file);
  assert.deepEqual(contacts, [
    { fullName: "דנה כהן", phones: ["+972501234567"] },
    { fullName: "אורי לוי", phones: ["501234568"] },
  ]);
});

test("rejects legacy XLS and files above the configured size before parsing", async () => {
  await assert.rejects(readGuestSpreadsheetText(new File(["x"], "legacy.xls")), /XLS/u);
  await assert.rejects(
    readGuestSpreadsheetText(new File([new Uint8Array(5 * 1024 * 1024 + 1)], "huge.xlsx")),
    /5MB/u,
  );
});

test("rejects an XLSX workbook above the row limit", async () => {
  const data = [["שם מלא", "טלפון"]];
  for (let index = 0; index < 2_000; index += 1) {
    data.push([`אורח ${index}`, "+972501234567"]);
  }
  const file = await workbook("too-many.xlsx", [{ sheet: "אנשי קשר", data }]);
  await assert.rejects(readContactSpreadsheet(file), /2,000/u);
});
