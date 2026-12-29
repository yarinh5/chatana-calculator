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

test("UTF-16 contact exports keep structured names, phone choices and all duplicate checks", async () => {
  const csv =
    "\uFEFFName\tGiven Name\tFamily Name\tPhone 1 - Value\tPhone 2 - Value\n" +
    "\tשירה\tבר\t0501000700 ::: +972 50 100 0701\t0501000702\n" +
    "גל אור\tגל\tלוי\t0501000701\t";
  const bytes = Buffer.from(csv, "utf16le");
  for (const data of [bytes, Buffer.from(bytes).swap16()]) {
    const raw = await readContactFiles([new File([data], "contacts.csv")]);
    assert.deepEqual(raw, [
      {
        fullName: "שירה בר",
        givenName: "שירה",
        phones: ["0501000700", "+972 50 100 0701", "0501000702"],
      },
      { fullName: "גל אור", givenName: "גל", phones: ["0501000701"] },
    ]);
    const rows = prepareContactPreview(raw, []);
    assert.deepEqual(
      rows.map((r) => r.status),
      ["ready", "duplicate_import"],
    );
    assert.equal(
      prepareContactPreview(raw, [{ id: "other", phone: "0501000701" }])[0].status,
      "existing_guest",
    );
  }
});

test("a legacy Hebrew CSV requires specific approval before adding the batch", async () => {
  const legacy = new File(
    ["Name,Phone\n", Uint8Array.of(0xe3, 0xf0, 0xe4), ",0501000700"],
    "private.csv",
  );
  const batch = [first, legacy];
  for (const confirm of [undefined, () => false]) {
    await assert.rejects(
      readContactFiles(batch, confirm),
      (error) =>
        /קובץ 2 מתוך 2/.test(error.message) &&
        /UTF-8/.test(error.message) &&
        !/private|0501000700|דנה/.test(error.message),
    );
  }
  const asks = [];
  const accepted = await readContactFiles(batch, (number) => {
    asks.push(number);
    return true;
  });
  assert.deepEqual(asks, [2]);
  assert.equal(accepted[1].fullName, "דנה");
  assert.equal(accepted.length, 2);
});

test("declared or already damaged Unicode CSV never gets silently reinterpreted", async () => {
  for (const data of [
    ["\uFEFFName,Phone\n", Uint8Array.of(0xe3, 0xf0, 0xe4), ",0501000700"],
    ["Name,Phone\nנ\uFFFDעם,0501000700"],
    ["Name,Phone\nנו\0עם,0501000700"],
    [Buffer.from("\uFEFFName,Phone\nנועם,0501000700", "utf16le").subarray(0, -1)],
  ]) {
    let requests = 0;
    await assert.rejects(
      readContactFiles([new File(data, "private.csv")], () => {
        requests++;
        return true;
      }),
      /UTF-8/,
    );
    assert.equal(requests, 0);
  }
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
