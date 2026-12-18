const test = require("node:test");
const assert = require("node:assert/strict");
const { inflateSync } = require("node:zlib");
const sharp = require("sharp");
const { PDFDocument } = require("pdf-lib");
const { pool } = require("../db/pool");
const { getPrinterProfile, resolvePrinter, savePrinterProfile, printTime } = require("../utils/exportPrinter");
const { buildPdfBuffer, buildXlsxBuffer, buildCsvBuffer } = require("../utils/exportFiles");

const identity = { name: "Sari & Putri", position: "Operator", showLetterhead: false, showSignature: false };
const printedAt = printTime(new Date("2026-12-31T17:04:05Z"));
const table = { title: "Absensi", headers: ["Nama", "Masuk", "Keluar"], rows: [["Ani", "08:00", "17:00"]] };
const pixel = sharp({ create: { width: 32, height: 16, channels: 3, background: "blue" } });

test("WIB uses the local date across year boundaries, including midnight", () => {
  assert.equal(printedAt, "01 Januari 2027, 00:04:05 WIB");
});

test("rejects missing identity, invalid flags, invalid and oversized files, and graphics in CSV", async () => {
  for (const changes of [
    { name: "  " }, { position: "a".repeat(81) }, { saveProfile: "false" },
    { showSignature: true, signature: "data:image/png;base64,QUJD" },
    { showSignature: true, signature: "data:image/png;base64,iVBORw0KGgo=" },
    { showSignature: true, signature: "a".repeat(3000000) }
  ]) {
    await assert.rejects(resolvePrinter("a", "pdf", { ...identity, ...changes }), { status: 400 });
  }
  await assert.rejects(resolvePrinter("a", "csv", { ...identity, showLetterhead: true }), { status: 400 });
});

test("profile reads and signature reuse are scoped to the authenticated user", async t => {
  const signature = await pixel.clone().png().toBuffer();
  const query = t.mock.method(pool, "query", async (sql, args) => {
    assert.equal(args[0], "owner");
    if (sql.includes("SELECT printer_name")) {
      return { rows: [{ printer_name: "Sari", position_title: "Admin", has_signature: true }] };
    }
    return { rows: [{ signature_png: signature }] };
  });
  const printer = await resolvePrinter("owner", "pdf", { ...identity, userId: "other" });
  assert.equal(printer.signature, null);
  assert.equal(printer.saveProfile, false);
  assert.equal(query.mock.callCount(), 0);
  assert.deepEqual(await getPrinterProfile({ id: "owner" }), { name: "Sari", position: "Admin", hasSignature: true });
  const saved = await resolvePrinter("owner", "xlsx", { ...identity, showSignature: true, userId: "other" });
  assert.deepEqual(saved.signature, signature);
  assert.equal(saved.newSignature, null);
  query.mock.mockImplementation(async () => ({ rows: [] }));
  await assert.rejects(resolvePrinter("other", "pdf", { ...identity, showSignature: true }), { status: 400 });
});

test("normalizes JPG to PNG, saves only supplied images and keeps the previous image when hidden", async t => {
  const jpg = await pixel.clone().jpeg().toBuffer();
  const input = { ...identity, showSignature: true, saveProfile: true, signature: "data:image/jpeg;base64," + jpg.toString("base64") };
  const printer = await resolvePrinter("owner", "pdf", input);
  assert.equal((await sharp(printer.signature).metadata()).format, "png");
  const query = t.mock.method(pool, "query", async () => ({ rows: [] }));
  await savePrinterProfile("owner", printer);
  assert.deepEqual(query.mock.calls[0].arguments[1], ["owner", identity.name, identity.position, printer.signature]);
  const hidden = await resolvePrinter("owner", "pdf", { ...input, showSignature: false });
  await savePrinterProfile("owner", hidden);
  assert.equal(query.mock.calls[1].arguments[1][3], null);
  assert.match(query.mock.calls[1].arguments[0], /COALESCE/);
});

test("PDF and XLSX independently include each image and keep printer details in all four modes", async () => {
  for (const showLetterhead of [false, true]) {
    for (const showSignature of [false, true]) {
      const signature = showSignature ? await pixel.clone().png().toBuffer() : null;
      const printer = { ...identity, printedAt, showLetterhead, signature };
      const pdf = await PDFDocument.load(await buildPdfBuffer({ ...table, printer }));
      const page = pdf.getPage(0);
      const imageCount = page.node.normalizedEntries().XObject.keys().length;
      assert.equal(imageCount, Number(showLetterhead) + Number(showSignature));
      const streams = page.node.Contents().asArray().map(ref => inflateSync(pdf.context.lookup(ref).getContents()).toString());
      assert.ok(streams.join("").includes(printedAt));
      assert.ok(streams.join("").includes(printer.name));

      const book = buildXlsxBuffer({
        ...table, printer, headerRows: [["Nama", "Senin", ""], ["", "Masuk", "Keluar"]],
        merges: ["A1:A2", "B1:C1"]
      });
      assert.equal(book.includes("xl/media/kop.png"), showLetterhead);
      assert.equal(book.includes("xl/media/tanda-tangan.png"), showSignature);
      assert.ok(book.includes("Sari &amp; Putri"));
      assert.ok(book.includes(printedAt));
      assert.ok(book.includes(showLetterhead ? 'ref="B7:C7"' : 'ref="B6:C6"'));
    }
  }
});

test("long PDF entries continue on a new page and the signature appears only on the final page", async () => {
  const signature = await pixel.clone().png().toBuffer();
  const printer = { ...identity, printedAt, signature, showLetterhead: true };
  const pdf = await PDFDocument.load(await buildPdfBuffer({
    ...table, printer, rows: [["Catatan ".repeat(1700), "08:00", "17:00"]]
  }));
  assert.ok(pdf.getPageCount() > 1);
  pdf.getPages().forEach((page, i) => {
    assert.equal(page.node.normalizedEntries().XObject.keys().length, i === pdf.getPageCount() - 1 ? 2 : 1);
  });
});

test("CSV preserves old callers, adds text columns for printer exports and escapes formula prefixes", () => {
  assert.equal(buildCsvBuffer(["A"], [["B"]]).toString(), "\ufeffA\nB");
  const result = buildCsvBuffer(["A"], [["B"]], null, { ...identity, printedAt, name: "=1+1" }).toString();
  assert.ok(result.includes("A,Dicetak oleh,Jabatan pencetak,Waktu cetak"));
  assert.ok(result.includes(`B,'=1+1,Operator,"${printedAt}"`));
});

test("attendance exports number the sorted roster consistently across weeks and daily rows by date", async t => {
  const router = require("../routes/api/exports");
  const students = [{ id: "b", name: "Budi", nim: "02" }, { id: "a", name: "Ani", nim: "01" }];
  t.mock.method(pool, "query", async (sql, params) => {
    let rows = [];
    if (sql.includes("FROM students s")) {
      rows = params.includes("a") ? [students[1]] : students;
    }
    return { rows, rowCount: rows.length };
  });
  const download = (format, filters = {}) => new Promise((resolve, reject) => {
    router.handle({
      method: "POST", url: "/custom", authUser: { id: "op" }, body: { printer: identity },
      query: { type: "kehadiran", format, startDate: "2026-03-02", endDate: "2026-03-09", ...filters }
    }, { setHeader() {}, send: resolve }, reject);
  });

  const csv = (await download("csv")).toString().trim().split("\n");
  assert.match(csv[0], /^No\.,NAMA,02\/03,,03\/03/);
  assert.match(csv[2], /^1,Ani,/);
  assert.match(csv[3], /^2,Budi,/);
  const daily = (await download("csv", { studentId: "a" })).toString().trim().split("\n");
  assert.match(daily[1], /^1,Ani,01,2026-03-09,/);
  assert.match(daily[2], /^2,Ani,01,2026-03-08,/);

  const book = await download("xlsx");
  for (const merge of ["A6:A7", "B6:B7", "C6:D6", "M6:N6", "O6:O7"]) {
    assert.ok(book.includes(`ref="${merge}"`), merge);
  }
  const pdf = await PDFDocument.load(await download("pdf"));
  assert.equal(pdf.getPageCount(), 2);
  for (const page of pdf.getPages()) {
    const stream = page.node.Contents().asArray()
      .map(ref => inflateSync(pdf.context.lookup(ref).getContents()).toString()).join("");
    assert.match(stream, /\(No\.\) Tj.*\(1\) Tj.*\(Ani\) Tj.*\(2\) Tj.*\(Budi\) Tj/s);
  }
});
