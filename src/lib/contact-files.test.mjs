import { test } from "node:test";
import assert from "node:assert/strict";
import { readContactFiles } from "./contact-files.ts";
import { prepareContactPreview } from "./contact-import.ts";

const vcard = (name, tel) =>
  `BEGIN:VCARD\r\nVERSION:3.0\r\nFN:${name}\r\nTEL;TYPE=CELL:${tel}\r\nNOTE:private\r\nEND:VCARD`;
const first = new File([vcard("דנה לוי", "0501234567")], "אחד.VCF");

test("one preview preserves selection order and detects a phone repeated across files", async () => {
  const raw = await readContactFiles([
    first,
    new File(
      [vcard("דנה נוספת", "+972 50-123-4567"), "\r\n", vcard("גל", "0521234567")],
      "שניים.vcard",
    ),
    new File(["Name,Phone\nנועה,0541234567"], "contacts.csv"),
    new File([vcard("מעיין", "0531234567")], "contact", { type: "text/x-vcard" }),
  ]);
  const rows = prepareContactPreview(raw, [{ id: "existing", phone: "+972521234567" }]);
  assert.deepEqual(
    rows.map(({ fullName, status }) => [fullName, status]),
    [
      ["דנה לוי", "ready"],
      ["דנה נוספת", "duplicate_import"],
      ["גל", "existing_guest"],
      ["נועה", "ready"],
      ["מעיין", "ready"],
    ],
  );
  assert.ok(!JSON.stringify(raw).includes("private"));
});

test("a bad file rejects the batch with its position, without identifying contacts", async () => {
  for (const file of [
    new File(["not a contact"], "private.vcf"),
    new File(["Name,Phone"], "private.csv"),
    new File(["not a spreadsheet"], "private.xlsx"),
    new File([vcard("דנה", "0501234567")], "private.txt", { type: "text/vcard" }),
  ]) {
    await assert.rejects(
      readContactFiles([first, file]),
      (error) => /קובץ 2/.test(error.message) && !/private|דנה/.test(error.message),
    );
  }
  await assert.rejects(readContactFiles([new File([""], "old.xls")]), /XLS/);
});

test("a broken card boundary never returns a partial phone export or leaks fields", async () => {
  const complete = vcard("דנה", "0501234567");
  const partial = "BEGIN:VCARD\r\nFN:private\r\nTEL:0501234568";
  for (const contents of [
    [complete, partial],
    [partial, complete],
    ["END:VCARD", complete],
  ]) {
    const file = new File([contents.join("\r\n")], "private.vcf");
    await assert.rejects(
      readContactFiles([first, file]),
      (error) =>
        /קובץ 2 מתוך 2/.test(error.message) &&
        /VCF/.test(error.message) &&
        !/private|דנה|050123456/.test(error.message),
    );
  }
});

test("a large file is never read, even after a valid card", async () => {
  let opened = false;
  const big = {
    name: "large.vcf",
    size: 5 * 1024 * 1024 + 1,
    text() {
      opened = true;
    },
  };
  await assert.rejects(readContactFiles([first, big]), /5MB/);
  assert.equal(opened, false);
});
