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

test("a shifted CSV column never promotes a private number or releases a partial file batch", async () => {
  for (const [header, row] of [
    ["שם,הערה,טלפון", "דנה,כהן,0501000199,0501000100"],
    ["שם,טלפון,הערה", "דנה,0501000199"],
  ]) {
    const text = header + '\r\n"אור, בר",0501000101,0501000102\r\n' + row;
    await assert.rejects(
      readContactFiles([first, new File([text], "private.csv")]),
      (error) =>
        /קובץ 2 מתוך 2.*רשומה 3.*עמודות/.test(error.message) &&
        !/private|דנה|כהן|050/.test(error.message),
    );
  }
  const contacts = await readContactFiles([
    new File(['שם,הערה,טלפון\n"כהן, דנה","0501000199\nטיוטה",0501000100\n\nאור,,'], "ok.csv"),
  ]);
  assert.deepEqual(contacts, [
    { fullName: "כהן, דנה", phones: ["0501000100"] },
    { fullName: "אור", phones: [] },
  ]);
});

test("broken quoted CSV fields cannot swallow another contact or release a partial batch", async () => {
  for (const broken of [
    '"דנה,0501234555\nנועם מנכ"ל,0501234566',
    '"דנה,0501234555\nנועם,0501234566',
  ]) {
    const file = new File(["שם,טלפון\n", broken], "private.csv");
    await assert.rejects(
      readContactFiles([first, file]),
      (error) =>
        /קובץ 2 מתוך 2.*מרכאות/.test(error.message) && !/private|דנה|נועם|050/.test(error.message),
    );
  }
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

const limit = 5 * 1024 * 1024;

test("vCard preferences survive photo removal and late fax labels in both file readers", async () => {
  for (const size of [24, limit]) {
    const card = [
      "BEGIN:VCARD",
      "VERSION:4.0",
      "FN:דנה",
      "TEL:031112222",
      "item1.TEL;PREF=1:031113333",
      "PHOTO;ENCODING=b:" + "A".repeat(size),
      "TEL;TYPE=cell;PREF=2:tel:+972501112222",
      "item1.X-ABLabel:fax",
      "END:VCARD",
    ].join("\r\n");
    const raw = await readContactFiles([new File([card], "contacts.vcf")]);
    const [row] = prepareContactPreview(raw, []);
    assert.deepEqual(row.normalizedPhones, ["+97231112222", "+972501112222"]);
    assert.equal(row.selectedPhone, "+972501112222");
  }
});

test("a labeled fax is excluded on both sides of the photo streaming threshold", async () => {
  for (const size of [24, limit]) {
    const card = [
      "BEGIN:VCARD",
      "VERSION:3.0",
      "FN:נועה",
      "item1.TEL;TYPE=WORK:030015863",
      "PHOTO;ENCODING=b:" + "A".repeat(size),
      "item1.X-ABLabel;ENCODING=QUOTED-PRINTABLE:=D7=A4=D7=A7=D7=A1",
      "item2.TEL;TYPE=PREF:0520015863",
      "item2.X-ABLabel:private-label",
      "END:VCARD",
    ].join("\r\n");
    assert.deepEqual(await readContactFiles([new File([card], "contacts.vcf")]), [
      { fullName: "נועה", phones: ["0520015863"] },
    ]);
  }
});

test("quoted vCard parameters do not become names or phone values across folds", async () => {
  for (const size of [24, limit]) {
    const body = [
      "BEGIN:VCARD",
      "VERSION:4.0",
      'FN;ALTID="contacts:45":דנה לוי',
      'N;X-LABEL="פרטי;קשר:אישי":לוי;דנה;;;',
      'item1.TEL;VALUE=uri;X-LABEL="סלולרי:',
      '  פרטי";TYPE=cell:tel:+972500012345',
      'PHOTO;X-LABEL="family:private";ENCODING=b:' + "A".repeat(size),
      "END:VCARD",
    ].join("\r\n");
    const data = await readContactFiles([new File([body], "contacts.vcf")]);
    assert.deepEqual(data, [{ fullName: "דנה לוי", givenName: "דנה", phones: ["+972500012345"] }]);
    assert.equal(prepareContactPreview(data, [])[0].status, "ready");
  }
});

test("only an actual encoding parameter can continue a note over a TEL line", async () => {
  for (const size of [24, limit]) {
    const card = [
      "BEGIN:VCARD",
      "VERSION:2.1",
      'FN;X-LABEL="local:full";ENCODING="QUOTED-PRINTABLE":=D7=90=D7=95=D7=A8',
      'NOTE;X-LABEL="text:internal";ENCODING=QUOTED-PRINTABLE:private=',
      "PHOTO:embedded=",
      "TEL:0501111111",
      'NOTE;X-LABEL="text;ENCODING=QUOTED-PRINTABLE;not-encoding":plain=',
      "TEL:0502222222",
      "PHOTO;ENCODING=b:" + "A".repeat(size),
      "END:VCARD",
    ].join("\r\n");
    assert.deepEqual(await readContactFiles([new File([card], "phone.vcf")]), [
      { fullName: "אור", phones: ["0502222222"] },
    ]);
  }
});

test("an unfinished quoted parameter cannot expose a note continuation as a number", async () => {
  const invalid = new File(
    ['BEGIN:VCARD\nFN:דנה\nNOTE;X-LABEL="private:broken=\nTEL:0501111111\nEND:VCARD'],
    "private.vcf",
  );
  await assert.rejects(
    readContactFiles([first, invalid]),
    (error) => /קובץ 2 מתוך 2.*VCF/.test(error.message) && !/דנה|private|050/.test(error.message),
  );
});

test("phone exports restore UTF-8 split inside display and given names before decoding", async () => {
  const name = Buffer.from("דנה");
  const symbol = Buffer.from("🌷");
  for (const photoSize of [20, limit]) {
    const photo = "PHOTO;ENCODING=b:" + "A".repeat(photoSize);
    const file = new File(
      [
        "BEGIN:VCARD\r\nVERSION:4.0\r\nFN:",
        name.subarray(0, 1),
        "\r\n ",
        name.subarray(1),
        " לוי ",
        symbol.subarray(0, 2),
        "\r\n\t",
        symbol.subarray(2),
        "\r\nN:לוי;",
        name.subarray(0, 3),
        "\r\n\t",
        name.subarray(3),
        ";;;\r\n",
        photo,
        "\r\n TEL:0501111111\r\nNOTE:private\r\n\tTEL:0502222222\r\nTEL:0503333333\r\nEND:VCARD",
      ],
      "phone.vcf",
    );
    assert.deepEqual(await readContactFiles([file]), [
      { fullName: "דנה לוי 🌷", givenName: "דנה", phones: ["0503333333"] },
    ]);
  }
});

test("a broken sequence or missing fold marker still rejects the complete contact batch", async () => {
  for (const split of ["\r\n", "\r\n  ", "\r\n \r\n ", "\r\n X"]) {
    const file = new File(
      [
        "BEGIN:VCARD\r\nFN:private",
        Uint8Array.of(0xd7),
        split,
        Uint8Array.of(0x93),
        "\r\nEND:VCARD",
      ],
      "private.vcf",
    );
    await assert.rejects(
      readContactFiles([first, file]),
      (error) => /קובץ 2 מתוך 2.*UTF-8/.test(error.message) && !/private|דנה/.test(error.message),
    );
  }
});

test("2,000 contacts with folded photos fit without reading the complete file into memory", async () => {
  const photo = "item1.PHOTO;ENCODING=b;TYPE=JPEG:AAAA" + "\r\n AAAAAAAA".repeat(300);
  const cards = Array.from({ length: 2_000 }, (_, index) =>
    [
      "BEGIN:VCARD",
      "VERSION:3.0",
      "N:לוי;ג׳ורג׳;;;",
      photo,
      " TEL:0501111111",
      "TEL:050" + (2000000 + index),
      "END:VCARD",
    ].join("\r\n"),
  );
  const file = new File([cards.join("\r\n")], "photo.vcf");
  assert.ok(file.size > limit);
  let chunks = 0;
  const rows = await readContactFiles([
    {
      name: file.name,
      size: file.size,
      slice(start, end) {
        chunks++;
        assert.ok(end - start <= 512 * 1024);
        return file.slice(start, end);
      },
    },
  ]);
  assert.ok(chunks > 1);
  assert.equal(rows.length, cards.length);
  rows.forEach((row, index) => {
    assert.deepEqual(row, {
      fullName: "ג׳ורג׳ לוי",
      givenName: "ג׳ורג׳",
      phones: ["050" + (2000000 + index)],
    });
  });
});

test("legacy base64 photo lines without indentation preserve adjacent contacts and numbers", async () => {
  const image = ("A+/9".repeat(19) + "\r\n").repeat(72_000);
  const text = [
    "BEGIN:VCARD",
    "VERSION:2.1",
    "N:כהן;ליה;;;",
    "TEL;CELL:0501234567",
    'item1.PHOTO;ENCODING="BASE64";JPEG:',
    image + "QQ==",
    "",
    "TEL;VOICE:030123458",
    "END:VCARD",
    "BEGIN:VCARD",
    "VERSION:2.1",
    "PHOTO;ENCODING=BASE64:AAAA",
    "YWJjZA==",
    "FN:דנה",
    "TEL;CELL:0521234567",
    "END:VCARD",
  ].join("\r\n");
  const file = new File([text], "android.vcf");
  assert.ok(file.size > limit);
  const result = await readContactFiles([file]);
  assert.deepEqual(result, [
    { fullName: "ליה כהן", givenName: "ליה", phones: ["0501234567", "030123458"] },
    { fullName: "דנה", phones: ["0521234567"] },
  ]);
  for (const next of ["NOTE:private\r\n", 'NOTE;X-LABEL="ENCODING=BASE64":\r\n', "\r\n"]) {
    const oversized = new File(
      ["BEGIN:VCARD\r\nPHOTO;ENCODING=BASE64:\r\n", next, image, "END:VCARD"],
      "oversized.vcf",
    );
    await assert.rejects(readContactFiles([first, oversized]), /קובץ 2 מתוך 2.*5MB/);
  }
});

test("a folded property after a photo keeps its name, number and private note boundaries", async () => {
  for (const size of [16, limit + 12]) {
    const text = [
      "BEGIN:VCARD",
      "VERSION:2.1",
      "PHOTO;ENCODING=b:" + "A".repeat(size),
      "NO",
      " T",
      "\tE;ENCODING=QUOTED-PRINTABLE:private=",
      "TEL:0501111111",
      "PHOTO;ENCODING=BASE64:",
      "Y29udGFjdA==",
      "N",
      " :לוי;דנה;;;",
      "PHOTO;ENCODING=b:AAAA",
      "TE",
      "\tL;CELL:0502222222",
      "PHOTO;ENCODING=BASE64:",
      "Y29udGFjdA==",
      "item",
      " 1.TEL:0503333333",
      "END:VCARD",
    ].join("\r\n");
    assert.deepEqual(await readContactFiles([new File([text], "contacts.vcf")]), [
      { fullName: "דנה לוי", givenName: "דנה", phones: ["0502222222", "0503333333"] },
    ]);
  }
});

test("oversized inline photos cannot merge properties, split UTF-8 or expose other fields", async () => {
  for (const eol of ["\n", "\r\n", "\r"]) {
    const contents = [
      "BEGIN:VCARD",
      "FN:ג׳",
      " ני",
      "PHOTO;VALUE=uri:data:image/jpeg;base64," + "A".repeat(limit + 97),
      "\tTEL:0501111111",
      "NOTE;ENCODING=QUOTED-PRINTABLE:private=",
      "TEL:0502222222",
      "TEL;TYPE=CELL:0503333333",
      "END:VCARD",
    ].join(eol);
    const file = new File([contents], "contacts", { type: "text/vcard" });
    assert.deepEqual(await readContactFiles([file]), [
      { fullName: "ג׳ני", phones: ["0503333333"] },
    ]);
    const truncated = new File([contents.slice(0, -10)], "private.vcard");
    await assert.rejects(
      readContactFiles([first, truncated]),
      (error) =>
        /קובץ 2 מתוך 2.*VCF/.test(error.message) && !/private|050|ג׳ני/.test(error.message),
    );
  }
});

test("the 5MB data limit still rejects large text and spreadsheets without partial results", async () => {
  for (const name of ["large.csv", "large.xlsx"]) {
    let opened = false;
    const big = {
      name,
      size: limit + 1,
      arrayBuffer() {
        opened = true;
      },
    };
    await assert.rejects(readContactFiles([first, big]), /5MB/);
    assert.equal(opened, false);
  }
  const large = new File([vcard("א".repeat(limit / 2), "0503333333")], "private.vcf");
  await assert.rejects(readContactFiles([first, large]), /קובץ 2 מתוך 2.*5MB/);
});

test("an orphan continuation after a blank line cannot supply a name or phone", async () => {
  for (const length of [20, limit]) {
    const file = new File(
      [
        [
          "BEGIN:VCARD",
          "PHOTO;ENCODING=b:" + "A".repeat(length),
          "",
          " FN:private",
          "",
          "\tTEL:0501111111",
          "FN:דנה",
          "TEL:0502222222",
          "END:VCARD",
        ].join("\r\n"),
      ],
      "contacts.vcf",
    );
    assert.deepEqual(await readContactFiles([file]), [{ fullName: "דנה", phones: ["0502222222"] }]);
  }
});

test("a quoted-printable note continuation beginning with PHOTO remains private", async () => {
  const card = [
    "BEGIN:VCARD",
    "VERSION:2.1",
    "FN:דנה",
    "NOTE;ENCODING=QUOTED-PRINTABLE:private=",
    "PHOTO:embedded=",
    "TEL:0555555555",
    "TEL:0501234567",
    "PHOTO;ENCODING=b:" + "A".repeat(limit),
    "END:VCARD",
  ].join("\r\n");
  assert.deepEqual(await readContactFiles([new File([card], "phone.vcf")]), [
    { fullName: "דנה", phones: ["0501234567"] },
  ]);
});

test("folded photo parameters cannot consume the remaining contact data budget", async () => {
  const card = [
    "BEGIN:VCARD",
    "FN:דנה",
    "PHOTO;ENCODING=b;",
    " TYPE=JPEG:" + "A".repeat(limit),
    "TEL:0501234567",
    "END:VCARD",
  ].join("\r\n");
  assert.deepEqual(await readContactFiles([new File([card], "phone.vcf")]), [
    { fullName: "דנה", phones: ["0501234567"] },
  ]);
});

test("closing an import stops the large photo read and discards the entire batch", async () => {
  let active = true;
  let reads = 0;
  const big = {
    name: "phone.vcf",
    size: limit + 1,
    slice() {
      reads++;
      active = false;
      return new Blob(["BEGIN:VCARD\nPHOTO;ENCODING=b:AAA"]);
    },
  };
  assert.deepEqual(await readContactFiles([first, big], undefined, () => active), []);
  assert.equal(reads, 1);
});
