const sharp = require("sharp");
const createError = require("http-errors");
const { query } = require("../db/pool");

const MAX_BYTES = 2 * 1024 * 1024;

function printTime(now = new Date()) {
  const date = now.toLocaleDateString("id-ID", {
    timeZone: "Asia/Jakarta", day: "2-digit", month: "long", year: "numeric"
  });
  const time = now.toLocaleTimeString("id-ID", {
    timeZone: "Asia/Jakarta", hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit"
  });
  return `${date}, ${time.replace(/\./g, ":")} WIB`;
}

async function normalizeSignature(value) {
  if (typeof value !== "string" || value.length > Math.ceil(MAX_BYTES / 3) * 4 + 23) {
    throw createError(400, "Ukuran tanda tangan maksimal 2 MB.");
  }
  const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) throw createError(400, "Gunakan gambar PNG atau JPG untuk tanda tangan.");
  const bytes = Buffer.from(match[2], "base64");
  if (bytes.length > MAX_BYTES) throw createError(400, "Ukuran tanda tangan maksimal 2 MB.");
  const magic = match[1] === "png" ? "89504e470d0a1a0a" : "ffd8ff";
  if (bytes.subarray(0, magic.length / 2).toString("hex") !== magic) {
    throw createError(400, "Isi gambar tidak sesuai dengan format PNG atau JPG.");
  }
  try {
    const image = sharp(bytes, { limitInputPixels: 16000000, failOn: "warning" });
    const meta = await image.metadata();
    if (meta.format !== match[1] || meta.pages > 1) throw new Error("Invalid format");
    return await image.rotate().resize(600, 240, { fit: "inside", withoutEnlargement: true }).png().toBuffer();
  } catch {
    throw createError(400, "Gambar tanda tangan tidak valid. Gunakan PNG atau JPG hingga 16 megapiksel.");
  }
}

async function getPrinterProfile(user) {
  const { rows } = await query(
    `SELECT printer_name, position_title, signature_png IS NOT NULL AS has_signature
     FROM export_printer_profiles WHERE user_id = $1`, [user.id]
  );
  const profile = rows[0];
  return {
    name: profile?.printer_name ?? user.name ?? "",
    position: profile?.position_title ?? "",
    hasSignature: Boolean(profile?.has_signature)
  };
}

async function resolvePrinter(userId, format, input) {
  if (!input || typeof input.name !== "string" || !input.name.trim() || input.name.length > 100 ||
      typeof (input.position ?? "") !== "string" || (input.position ?? "").length > 80 ||
      /[\x00-\x1f\x7f]/.test(input.name + (input.position ?? ""))) {
    throw createError(400, "Isi nama pencetak (maksimal 100 karakter) dan periksa jabatan (maksimal 80 karakter).");
  }
  const { showLetterhead, showSignature, saveProfile = false } = input;
  if (![showLetterhead, showSignature, saveProfile].every(value => typeof value === "boolean")) {
    throw createError(400, "Pilihan tampilan dan penyimpanan tidak valid.");
  }
  if (format === "csv" && (showLetterhead || showSignature)) {
    throw createError(400, "CSV tidak mendukung kop atau gambar tanda tangan.");
  }
  let signature = null;
  if (showSignature) {
    if (input.signature !== undefined) {
      signature = await normalizeSignature(input.signature);
    } else {
      const { rows } = await query(
        "SELECT signature_png FROM export_printer_profiles WHERE user_id = $1", [userId]
      );
      signature = rows[0]?.signature_png;
      if (!signature) throw createError(400, "Unggah tanda tangan atau nonaktifkan tampilannya.");
    }
  }
  return {
    name: input.name.trim(), position: (input.position ?? "").trim(),
    showLetterhead, signature, saveProfile,
    newSignature: showSignature && input.signature !== undefined ? signature : null
  };
}

async function savePrinterProfile(userId, printer) {
  await query(
    `INSERT INTO export_printer_profiles (user_id, printer_name, position_title, signature_png)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id) DO UPDATE SET
       printer_name = EXCLUDED.printer_name, position_title = EXCLUDED.position_title,
       signature_png = COALESCE(EXCLUDED.signature_png, export_printer_profiles.signature_png)`,
    [userId, printer.name, printer.position, printer.newSignature]
  );
}

module.exports = { getPrinterProfile, resolvePrinter, savePrinterProfile, printTime };
