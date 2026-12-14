const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");
const { PDFDocument, StandardFonts, rgb } = require("pdf-lib");
const { pool } = require("../db/pool");
const { requireSafeId, requireEnum, parseBoundedLimit, parseBoundedOffset } = require("./securityValidation");
const { buildStudentKey } = require("./documentCenterIdentity");
const { formatIndonesianDate } = require("./jakartaWeek");
const {
  STAGING_ROOT,
  buildStagingFilePath,
  buildVersionStorageKey,
  buildVersionFilePath,
  getVersionDirectory,
  buildTemplateStorageKey,
  buildTemplateFilePath,
  getTemplateDirectory,
  openPrivateTemplateVersion
} = require("./documentCenterStorage");
const {
  isGenericOrAlumniRole,
  SQL_GENERIC_ROLES_LIST,
  pickBestResolvedRole,
  buildResolvedProjectRoleSql,
  inferRoleFromProjectTitle
} = require("./studentResearchRoleResolver");

const PAGE_WIDTH = 842.25;
const PAGE_HEIGHT = 595.5;
const MAX_TEMPLATE_PDF_BYTES = 8 * 1024 * 1024;
const TEMPLATE_KEYS = ["certificate_completed_internship", "certificate_completed_research", "completion_letter_completed_internship"];
const CERTIFICATE_LAYOUT_VERSION = 2;
const BUILTIN_TEMPLATE_FILES = {
  certificate_completed_internship: "certificate-completed-internship.pdf",
  certificate_completed_research: "certificate-completed-research.pdf",
  completion_letter_completed_internship: "completion-letter-completed-internship.pdf"
};
const BUILTIN_TEMPLATE_ROOT = path.join(__dirname, "..", "resources", "document-center", "templates");

const CONTENT_CONFIG = {
  organizationLabel: "CoE STAS-RG",
  issuedCity: "Bandung",
  signerPosition: "Ketua CoE STAS-RG",
  signerName: "Giva Andriana Mutiara., S.T., M.T., Ph.D.",
  signerEmployeeNumber: "14760020"
};

const PRESETS = {
  certificate_completed_internship: {
    templateKey: "certificate_completed_internship",
    activityType: "Magang",
    activityOutcome: "completed",
    layout: {
      number: { x: 126, y: 286, width: 150, fontSize: 12 },
      name: { x: 280, y: 182, width: 520, fontSize: 25, minFontSize: 14 },
      paragraph: { x: 420, y: 318, width: 373, fontSize: 17, minFontSize: 11, lineHeight: 24, maxLines: 6 },
      date: { x: 264, y: 427, width: 170, fontSize: 14 },
      signerPosition: { x: 150, y: 444, width: 260, fontSize: 10 },
      signerName: { x: 150, y: 518, width: 300, fontSize: 9 },
      signerEmployeeNumber: { x: 150, y: 537, width: 260, fontSize: 10 }
    }
  },
  certificate_completed_research: {
    templateKey: "certificate_completed_research",
    activityType: "Riset",
    activityOutcome: "completed",
    layout: {
      number: { x: 126, y: 286, width: 150, fontSize: 12 },
      name: { x: 280, y: 182, width: 520, fontSize: 25, minFontSize: 14 },
      paragraph: { x: 420, y: 318, width: 373, fontSize: 17, minFontSize: 11, lineHeight: 24, maxLines: 6 },
      date: { x: 264, y: 427, width: 170, fontSize: 14 },
      signerPosition: { x: 150, y: 444, width: 260, fontSize: 10 },
      signerName: { x: 150, y: 518, width: 300, fontSize: 9 },
      signerEmployeeNumber: { x: 150, y: 537, width: 260, fontSize: 10 }
    }
  }
};

function httpError(statusCode, message, field = null) {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (field) error.field = field;
  return error;
}

function requirePlainObject(value, label = "body") {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw httpError(400, "Input tidak valid.", label);
  return value;
}

function rejectUnexpectedFields(value, allowed, label = "body") {
  for (const key of Object.keys(value || {})) if (!allowed.has(key)) throw httpError(400, "Input tidak valid.", `${label}.${key}`);
}

function sanitizeFilename(value) {
  const name = String(value || "").replace(/\\/g, "/").split("/").pop().trim();
  const cleaned = name.replace(/[\x00-\x1F\x7F]/g, "").slice(0, 160);
  if (!cleaned || !/\.pdf$/i.test(cleaned)) throw httpError(400, "File harus PDF.", "fileName");
  return cleaned;
}

function decodePdfDataUrl(value) {
  if (typeof value !== "string") throw httpError(400, "File harus PDF.", "fileDataUrl");
  const prefix = "data:application/pdf;base64,";
  if (!value.startsWith(prefix)) throw httpError(400, "File harus PDF.", "fileDataUrl");
  const payload = value.slice(prefix.length);
  if (!payload || payload.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) throw httpError(400, "File PDF tidak valid.", "fileDataUrl");
  const buffer = Buffer.from(payload, "base64");
  if (!buffer.length || buffer.length > MAX_TEMPLATE_PDF_BYTES) throw httpError(400, "Ukuran PDF melebihi batas.", "fileDataUrl");
  if (buffer.slice(0, 5).toString("latin1") !== "%PDF-") throw httpError(400, "File PDF tidak valid.", "fileDataUrl");
  return buffer;
}

async function validateLandscapePdf(buffer) {
  let pdf;
  try {
    pdf = await PDFDocument.load(buffer);
  } catch (_) {
    throw httpError(400, "File PDF tidak valid.", "fileDataUrl");
  }
  if (pdf.getPageCount() !== 1) throw httpError(400, "Template harus satu halaman.", "fileDataUrl");
  const page = pdf.getPage(0);
  const { width, height } = page.getSize();
  if (Math.abs(width - PAGE_WIDTH) > 0.1 || Math.abs(height - PAGE_HEIGHT) > 0.1) {
    throw httpError(400, "Template harus A4 landscape.", "fileDataUrl");
  }
  return { width, height };
}

function mapTemplateRow(row) {
  const hasActiveUpload = Boolean(row.active_version_id);
  const hasBuiltin = Boolean(BUILTIN_TEMPLATE_FILES[row.template_key]);
  return {
    id: row.id,
    documentDefinitionId: row.document_definition_id,
    templateKey: row.template_key,
    name: row.name,
    activityType: row.activity_type,
    activityOutcome: row.activity_outcome,
    status: hasActiveUpload || hasBuiltin ? "active" : row.status,
    activeVersionId: row.active_version_id || (hasBuiltin ? `builtin:${row.template_key}` : null),
    activeVersionNumber: row.active_version_number == null ? (hasBuiltin ? 1 : null) : Number(row.active_version_number),
    templateSource: hasActiveUpload ? "uploaded" : hasBuiltin ? "builtin" : "none",
    usesBuiltinTemplate: !hasActiveUpload && hasBuiltin,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapTemplateVersion(row) {
  return {
    id: row.id,
    versionNumber: Number(row.version_number),
    originalFilename: row.original_filename,
    mimeType: row.mime_type,
    fileSize: Number(row.file_size),
    checksumSha256: row.checksum_sha256,
    pageWidth: Number(row.page_width),
    pageHeight: Number(row.page_height),
    createdAt: row.created_at
  };
}

async function listTemplates(query = {}) {
  const limit = parseBoundedLimit(query.limit, 50, 100);
  const offset = parseBoundedOffset(query.offset, 0, 10000);
  const params = [];
  const predicates = [];
  const templateKey = requireEnum(query.templateKey, TEMPLATE_KEYS, "templateKey");
  if (templateKey) {
    params.push(templateKey);
    predicates.push(`t.template_key = $${params.length}`);
  }
  const status = requireEnum(query.status, ["draft", "active", "inactive"], "status");
  if (status) {
    const builtinKeys = Object.keys(BUILTIN_TEMPLATE_FILES);
    if (status === "active") {
      params.push(status, builtinKeys);
      predicates.push(`(t.status = $${params.length - 1} OR t.template_key = ANY($${params.length}::text[]))`);
    } else if (status === "draft") {
      params.push(status, builtinKeys);
      predicates.push(`(t.status = $${params.length - 1} AND NOT (t.template_key = ANY($${params.length}::text[])))`);
    } else {
      params.push(status);
      predicates.push(`t.status = $${params.length}`);
    }
  }
  const activityType = requireEnum(query.activityType, ["Magang", "Riset"], "activityType");
  if (activityType) {
    params.push(activityType);
    predicates.push(`t.activity_type = $${params.length}`);
  }
  const activityOutcome = requireEnum(query.activityOutcome, ["completed"], "activityOutcome");
  if (activityOutcome) {
    params.push(activityOutcome);
    predicates.push(`t.activity_outcome = $${params.length}`);
  }
  const where = predicates.length ? `WHERE ${predicates.join(" AND ")}` : "";
  params.push(limit, offset);
  const result = await pool.query(
    `
    SELECT COUNT(*) OVER()::int AS total_count,
           t.*, v.version_number AS active_version_number
    FROM dc_document_templates t
    LEFT JOIN dc_document_template_versions v ON v.id = t.active_version_id
    ${where}
    ORDER BY t.template_key ASC
    LIMIT $${params.length - 1} OFFSET $${params.length}
    `,
    params
  );
  return {
    items: result.rows.map(mapTemplateRow),
    pagination: { limit, offset, total: result.rowCount ? Number(result.rows[0].total_count) : 0 }
  };
}

async function detailTemplate(id) {
  const templateId = requireSafeId(id, "id");
  const result = await pool.query(
    `
    SELECT t.*, av.version_number AS active_version_number
    FROM dc_document_templates t
    LEFT JOIN dc_document_template_versions av ON av.id = t.active_version_id
    WHERE t.id = $1
    LIMIT 1
    `,
    [templateId]
  );
  if (!result.rowCount) throw httpError(404, "Template tidak ditemukan.");
  const versions = await pool.query(
    `
    SELECT id, version_number, original_filename, mime_type, file_size,
           checksum_sha256, page_width, page_height, created_at
    FROM dc_document_template_versions
    WHERE document_template_id = $1
    ORDER BY version_number DESC
    `,
    [templateId]
  );
  return { ...mapTemplateRow(result.rows[0]), versions: versions.rows.map(mapTemplateVersion) };
}

async function readBuiltinTemplateBackground(templateKey) {
  const fileName = BUILTIN_TEMPLATE_FILES[templateKey];
  if (!fileName) throw httpError(409, "Template bawaan tidak tersedia.");
  const filePath = path.join(BUILTIN_TEMPLATE_ROOT, fileName);
  const buffer = await fs.readFile(filePath).catch(() => {
    throw httpError(409, "Template bawaan tidak tersedia.");
  });
  await validateLandscapePdf(buffer);
  return { buffer, fileName };
}

async function openTemplateBackground(template) {
  if (template.background_bytes) return { bytes: template.background_bytes, close: async () => {} };
  const opened = await openPrivateTemplateVersion({
    storageKey: template.storage_key,
    mimeType: template.mime_type,
    fileSize: Number(template.file_size)
  });
  return {
    bytes: await opened.handle.readFile(),
    close: async () => opened.handle.close().catch(() => {})
  };
}

async function insertAudit(client, { authUser, ip, event, target = "document_center_template", detail }) {
  await client.query(
    `INSERT INTO audit_logs (id, user_id, user_role, action, target, ip, detail)
     VALUES ($1, $2, 'Operator', 'Create', $3, $4, $5::jsonb)`,
    [`AUD-DC-${crypto.randomUUID()}`, authUser?.id || null, target, ip || null, JSON.stringify({ module: "document_center", event, ...detail })]
  );
}

async function uploadTemplateVersion({ id, body, authUser, ip }) {
  const templateId = requireSafeId(id, "id");
  const payload = requirePlainObject(body);
  rejectUnexpectedFields(payload, new Set(["fileName", "fileDataUrl"]));
  const originalFilename = sanitizeFilename(payload.fileName);
  const buffer = decodePdfDataUrl(payload.fileDataUrl);
  await validateLandscapePdf(buffer);
  const checksum = crypto.createHash("sha256").update(buffer).digest("hex");
  const operatorUserId = requireSafeId(authUser?.id, "userId");
  const stagingPath = buildStagingFilePath(`${crypto.randomUUID()}.pdf`);
  let finalPath = null;
  let client;
  let committed = false;
  let moved = false;
  try {
    await fs.mkdir(STAGING_ROOT, { recursive: true });
    await fs.writeFile(stagingPath, buffer, { flag: "wx" });
    client = await pool.connect();
    await client.query("BEGIN");
    const templateResult = await client.query("SELECT * FROM dc_document_templates WHERE id=$1 FOR UPDATE", [templateId]);
    if (!templateResult.rowCount) throw httpError(404, "Template tidak ditemukan.");
    const template = templateResult.rows[0];
    const preset = PRESETS[template.template_key];
    if (!preset) throw httpError(409, "Template tidak didukung.");
    const versionResult = await client.query("SELECT COALESCE(MAX(version_number), 0)::int + 1 AS next_version FROM dc_document_template_versions WHERE document_template_id=$1", [templateId]);
    const versionNumber = Number(versionResult.rows[0].next_version);
    const versionId = `DCTPLVER-${crypto.randomUUID()}`;
    const storageKey = buildTemplateStorageKey(templateId, versionNumber);
    finalPath = buildTemplateFilePath(templateId, versionNumber);
    await client.query(
      `
      INSERT INTO dc_document_template_versions (
        id, document_template_id, version_number, storage_key, original_filename,
        mime_type, file_size, checksum_sha256, page_width, page_height,
        layout_config, content_config, created_by_user_id
      )
      VALUES ($1,$2,$3,$4,$5,'application/pdf',$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12)
      `,
      [
        versionId, templateId, versionNumber, storageKey, originalFilename,
        buffer.length, checksum, PAGE_WIDTH, PAGE_HEIGHT,
        JSON.stringify(preset.layout), JSON.stringify(CONTENT_CONFIG), operatorUserId
      ]
    );
    await insertAudit(client, { authUser: { id: operatorUserId }, ip, event: "document_template_version_uploaded", detail: { templateId, versionId, versionNumber } });
    await fs.mkdir(getTemplateDirectory(templateId), { recursive: true });
    await fs.rename(stagingPath, finalPath);
    moved = true;
    await client.query("COMMIT");
    committed = true;
    return await detailTemplate(templateId);
  } catch (error) {
    if (client && !committed) await client.query("ROLLBACK").catch(() => {});
    if (!committed && moved && finalPath) await fs.unlink(finalPath).catch(() => {});
    await fs.unlink(stagingPath).catch(() => {});
    throw error;
  } finally {
    if (client) client.release();
  }
}

async function activateTemplateVersion({ id, body, authUser, ip }) {
  const templateId = requireSafeId(id, "id");
  const payload = requirePlainObject(body);
  rejectUnexpectedFields(payload, new Set(["versionId"]));
  const versionId = requireSafeId(payload.versionId, "versionId");
  const operatorUserId = requireSafeId(authUser?.id, "userId");
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const template = await client.query("SELECT * FROM dc_document_templates WHERE id=$1 FOR UPDATE", [templateId]);
    if (!template.rowCount) throw httpError(404, "Template tidak ditemukan.");
    const version = await client.query("SELECT * FROM dc_document_template_versions WHERE id=$1 AND document_template_id=$2", [versionId, templateId]);
    if (!version.rowCount) throw httpError(404, "Versi template tidak ditemukan.");
    await client.query("UPDATE dc_document_templates SET active_version_id=$2, status='active', updated_at=NOW() WHERE id=$1", [templateId, versionId]);
    await insertAudit(client, { authUser: { id: operatorUserId }, ip, event: "document_template_version_activated", detail: { templateId, versionId, versionNumber: version.rows[0].version_number } });
    await client.query("COMMIT");
    return await detailTemplate(templateId);
  } catch (error) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    if (client) client.release();
  }
}

function topY(y, fontSize) {
  return PAGE_HEIGHT - y - fontSize;
}

function drawCenteredText(page, text, box, font, fontSize, color = rgb(0, 0, 0)) {
  const value = String(text || "");
  const width = font.widthOfTextAtSize(value, fontSize);
  page.drawText(value, {
    x: box.x + Math.max(0, (box.width - width) / 2),
    y: topY(box.y, fontSize),
    size: fontSize,
    font,
    color
  });
}

function drawLeftText(page, text, box, font, fontSize, color = rgb(0, 0, 0)) {
  page.drawText(String(text || ""), {
    x: box.x,
    y: topY(box.y, fontSize),
    size: fontSize,
    font,
    color
  });
}

function measureSegments(segments, fonts, size) {
  return segments.reduce((sum, segment) => sum + fonts[segment.bold ? "bold" : "regular"].widthOfTextAtSize(segment.text, size), 0);
}

function wrapRichSegments(segments, fonts, size, maxWidth) {
  const words = [];
  for (const segment of segments) {
    const parts = String(segment.text || "").split(/(\s+)/).filter(Boolean);
    for (const part of parts) words.push({ text: part, bold: segment.bold });
  }
  const lines = [];
  let current = [];
  for (const word of words) {
    const candidate = [...current, word];
    if (current.length && measureSegments(candidate, fonts, size) > maxWidth) {
      lines.push(current);
      current = [word.text.trim() ? word : { ...word, text: word.text.trimStart() }];
    } else {
      current = candidate;
    }
  }
  if (current.length) lines.push(current);
  return lines.map((line) => {
    const trimmed = [...line];
    while (trimmed.length && !trimmed[0].text.trim()) trimmed.shift();
    while (trimmed.length && !trimmed[trimmed.length - 1].text.trim()) trimmed.pop();
    return trimmed;
  }).filter((line) => line.length);
}

function resolveCertificateRole(role, activityType, projectTitle) {
  const normalized = String(role || "").trim();
  const inferred = inferRoleFromProjectTitle(projectTitle);
  if (
    !normalized ||
    ["alumni", "anggota", "anggota riset", "peserta magang", "mahasiswa", "peserta"].includes(normalized.toLowerCase())
  ) {
    if (inferred) {
      return inferred;
    }
    return activityType === "Riset" ? "Peneliti" : "Web Developer";
  }
  if (normalized.toLowerCase() === "web developer" && inferred && inferred.toLowerCase() !== "web developer") {
    return inferred;
  }
  return normalized;
}

function buildParagraphSegments(data) {
  const projectTitle = data.projectTitle || "proyek/kegiatan";
  const role = resolveCertificateRole(data.projectRole, data.activityType, projectTitle);
  if (data.activityType === "Riset") {
    return [
      { text: "Telah berpartisipasi aktif dalam proyek ", bold: false },
      { text: CONTENT_CONFIG.organizationLabel, bold: true },
      { text: " yang berjudul \"", bold: false },
      { text: projectTitle, bold: true },
      { text: "\", di posisi ", bold: false },
      { text: role, bold: true },
      { text: `, selama periode ${data.periodLabel}.`, bold: false }
    ];
  }
  return [
    { text: "Telah melaksanakan kegiatan magang di ", bold: false },
    { text: CONTENT_CONFIG.organizationLabel, bold: true },
    { text: " sebagai bagian dari proyek \"", bold: false },
    { text: projectTitle, bold: true },
    { text: "\", dengan posisi ", bold: false },
    { text: role, bold: true },
    { text: `, selama periode ${data.periodLabel}.`, bold: false }
  ];
}

function formatDateId(value) {
  return formatIndonesianDate(value, { fallbackToRaw: true });
}

function resolveParagraphLineHeight(paragraph, fontSize, lineCount) {
  if (lineCount <= 4 && fontSize >= 14) {
    return paragraph.lineHeight;
  }
  const proportional = Math.round(paragraph.lineHeight * (fontSize / paragraph.fontSize));
  return Math.max(Math.ceil(fontSize * 1.35), Math.min(paragraph.lineHeight, proportional));
}

function paragraphFits(lines, fonts, size, paragraph) {
  return lines.length <= paragraph.maxLines &&
    lines.every((line) => measureSegments(line, fonts, size) <= paragraph.width);
}

function layoutCertificateParagraph(data, paragraph, fonts) {
  const minFontSize = Number(paragraph.minFontSize || 11);
  let fontSize = paragraph.fontSize;
  let lines = wrapRichSegments(buildParagraphSegments(data), fonts, fontSize, paragraph.width);

  while (!paragraphFits(lines, fonts, fontSize, paragraph) && fontSize > minFontSize) {
    fontSize = Math.max(minFontSize, fontSize - 0.5);
    lines = wrapRichSegments(buildParagraphSegments(data), fonts, fontSize, paragraph.width);
  }

  // If even at minFontSize the full title overflows maxLines, shorten ONLY projectTitle
  // rather than slicing wrapped lines (which previously dropped the period/dates at the end).
  if (!paragraphFits(lines, fonts, fontSize, paragraph)) {
    const rawTitle = String(data.projectTitle || "proyek/kegiatan").trim() || "proyek/kegiatan";
    const words = rawTitle.split(/\s+/).filter(Boolean);
    let fittedLines = null;

    for (let wordCount = words.length - 1; wordCount >= 1; wordCount -= 1) {
      const candidateTitle = `${words.slice(0, wordCount).join(" ")}...`;
      const candidateLines = wrapRichSegments(
        buildParagraphSegments({ ...data, projectTitle: candidateTitle }),
        fonts,
        fontSize,
        paragraph.width
      );
      if (paragraphFits(candidateLines, fonts, fontSize, paragraph)) {
        fittedLines = candidateLines;
        break;
      }
    }

    if (!fittedLines) {
      let clippedTitle = rawTitle;
      while (clippedTitle.length > 8) {
        clippedTitle = clippedTitle.slice(0, -1).trimEnd();
        const candidateLines = wrapRichSegments(
          buildParagraphSegments({ ...data, projectTitle: `${clippedTitle}...` }),
          fonts,
          fontSize,
          paragraph.width
        );
        if (paragraphFits(candidateLines, fonts, fontSize, paragraph)) {
          fittedLines = candidateLines;
          break;
        }
      }
    }

    lines = fittedLines || lines.slice(0, paragraph.maxLines);
  }

  return {
    fontSize,
    lineHeight: resolveParagraphLineHeight(paragraph, fontSize, lines.length),
    lines
  };
}

function fitTextWithEllipsis(text, font, size, maxWidth) {
  const value = String(text || "-");
  if (font.widthOfTextAtSize(value, size) <= maxWidth) return value;
  const suffix = "...";
  let fitted = value;
  while (fitted.length && font.widthOfTextAtSize(`${fitted}${suffix}`, size) > maxWidth) fitted = fitted.slice(0, -1);
  return fitted ? `${fitted.trimEnd()}${suffix}` : suffix;
}

async function renderCertificatePdf({ backgroundBytes, templateKey, data, documentNumber = null, issuedAt = null }) {
  const preset = PRESETS[templateKey];
  if (!preset) throw httpError(409, "Template tidak didukung.");
  const pdf = await PDFDocument.load(backgroundBytes);
  const page = pdf.getPage(0);
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const fonts = { regular, bold };
  const layout = preset.layout;
  if (documentNumber) {
    drawCenteredText(page, documentNumber, layout.number, regular, layout.number.fontSize, rgb(1, 1, 1));
  }
  let name = String(data.studentName || "-").toUpperCase();
  let nameSize = layout.name.fontSize;
  while (nameSize > layout.name.minFontSize && bold.widthOfTextAtSize(name, nameSize) > layout.name.width) nameSize -= 1;
  name = fitTextWithEllipsis(name, bold, nameSize, layout.name.width);
  drawCenteredText(page, name, layout.name, bold, nameSize);

  const paragraph = layout.paragraph;
  const { fontSize: paragraphSize, lineHeight: paragraphLineHeight, lines } = layoutCertificateParagraph(data, paragraph, fonts);
  lines.forEach((line, index) => {
    let x = paragraph.x;
    const y = topY(paragraph.y + index * paragraphLineHeight, paragraphSize);
    for (const segment of line) {
      const font = segment.bold ? bold : regular;
      page.drawText(segment.text, { x, y, size: paragraphSize, font, color: rgb(0, 0, 0) });
      x += font.widthOfTextAtSize(segment.text, paragraphSize);
    }
  });

  if (issuedAt) {
    drawLeftText(page, formatDateId(issuedAt), layout.date, bold, layout.date.fontSize);
  }
  return Buffer.from(await pdf.save({ useObjectStreams: false }));
}

async function loadTemplateVersionForPreview(templateId, versionId = null) {
  const params = [templateId];
  const versionPredicate = versionId ? "AND v.id = $2" : "";
  const joinClause = versionId
    ? "JOIN dc_document_template_versions v ON v.document_template_id = t.id"
    : "LEFT JOIN dc_document_template_versions v ON v.id = t.active_version_id";
  if (versionId) params.push(versionId);
  const result = await pool.query(
    `
    SELECT t.*, v.id AS version_id, v.version_number, v.storage_key, v.mime_type, v.file_size,
           CASE WHEN v.id IS NULL THEN 'builtin' ELSE 'uploaded' END AS template_source
    FROM dc_document_templates t
    ${joinClause}
    WHERE t.id = $1 ${versionPredicate}
    LIMIT 1
    `,
    params
  );
  if (!result.rowCount) throw httpError(404, "Versi template tidak ditemukan.");
  const row = result.rows[0];
  if (!row.version_id) {
    const builtin = await readBuiltinTemplateBackground(row.template_key);
    row.background_bytes = builtin.buffer;
    row.version_id = null;
    row.version_number = null;
    row.original_filename = builtin.fileName;
  }
  return row;
}

async function previewTemplate({ id, body }) {
  const templateId = requireSafeId(id, "id");
  let versionId = null;
  if (body && Object.keys(body).length) {
    const payload = requirePlainObject(body);
    rejectUnexpectedFields(payload, new Set(["versionId"]));
    versionId = payload.versionId ? requireSafeId(payload.versionId, "versionId") : null;
  }
  const version = await loadTemplateVersionForPreview(templateId, versionId);
  const opened = await openTemplateBackground(version);
  try {
    return await renderCertificatePdf({
      backgroundBytes: opened.bytes,
      templateKey: version.template_key,
      data: {
        studentName: "Nama Mahasiswa",
        activityType: version.activity_type,
        periodLabel: "1 Januari 2026 sampai 30 Juni 2026",
        projectTitle: "Judul Proyek Contoh",
        projectRole: "Web Developer"
      },
      documentNumber: "13.001/STASRG/I/2026",
      issuedAt: new Date("2026-01-15T00:00:00Z")
    });
  } finally {
    await opened.close();
  }
}

async function loadActiveTemplateForCertificate(client, { definitionId, activityType, outcome }) {
  const templateKey = activityType === "Magang" ? "certificate_completed_internship" : "certificate_completed_research";
  const result = await client.query(
    `
    SELECT t.*, v.id AS version_id, v.version_number, v.storage_key, v.mime_type, v.file_size,
           CASE WHEN v.id IS NULL THEN 'builtin' ELSE 'uploaded' END AS template_source
    FROM dc_document_templates t
    LEFT JOIN dc_document_template_versions v ON v.id = t.active_version_id
    WHERE t.document_definition_id = $1
      AND t.template_key = $2
      AND t.activity_type = $3
      AND t.activity_outcome = $4
    LIMIT 1
    `,
    [definitionId, templateKey, activityType, outcome]
  );
  if (!result.rowCount) throw httpError(409, "Template sertifikat belum tersedia.");
  const row = result.rows[0];
  if (!row.version_id) {
    const builtin = await readBuiltinTemplateBackground(row.template_key);
    row.background_bytes = builtin.buffer;
    row.original_filename = builtin.fileName;
  }
  return row;
}

function periodLabel(period) {
  if (!period) return "-";
  const start = formatDateId(period.startDate || period.joinedAt);
  const end = formatDateId(period.endDate || period.completedAt);
  if (start && end) {
    if (start === end) {
      return start;
    }
    return `${start} sampai ${end}`;
  }
  if (start) return `sejak ${start}`;
  if (end) return `sampai ${end}`;
  return "-";
}

function certificateActivityType(caseRow, projectRow) {
  if (caseRow.activity_type !== "Magang") return caseRow.activity_type;
  return Number(projectRow.display_order || 0) === 0 ? "Magang" : "Riset";
}

function buildCertificateData(caseRow, projectRow) {
  const activityType = certificateActivityType(caseRow, projectRow);
  const rawRole = projectRow.project_snapshot?.role || projectRow.project_snapshot?.position;
  const projectTitle = projectRow.project_snapshot?.title || projectRow.project_snapshot?.name || projectRow.legacy_project_id;
  const project = projectRow.project_snapshot || {};
  const casePeriod = caseRow.period_snapshot || {};
  const effectivePeriod = {
    ...casePeriod,
    startDate: project.joinedAt || casePeriod.startDate || null,
    endDate: project.completedAt || casePeriod.endDate || null,
    description: project.shortTitle || project.title || casePeriod.description || null
  };
  return {
    studentName: caseRow.student_snapshot?.name || caseRow.legacy_student_id,
    activityType,
    periodLabel: periodLabel(effectivePeriod),
    projectTitle,
    projectRole: resolveCertificateRole(rawRole, activityType, projectTitle)
  };
}

function signerSnapshot() {
  return {
    position: CONTENT_CONFIG.signerPosition,
    name: CONTENT_CONFIG.signerName,
    employeeNumber: CONTENT_CONFIG.signerEmployeeNumber
  };
}

async function generateCertificateDraft({ id, authUser, ip }) {
  const caseProjectId = requireSafeId(id, "id");
  const operatorUserId = requireSafeId(authUser?.id, "userId");
  const documentId = `DCDOC-${crypto.randomUUID()}`;
  const versionId = `DCVER-${crypto.randomUUID()}`;
  const stagingPath = buildStagingFilePath(`${crypto.randomUUID()}.pdf`);
  const finalPath = buildVersionFilePath(documentId, 1);
  const storageKey = buildVersionStorageKey(documentId, 1);
  let client;
  let moved = false;
  let committed = false;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const projectResult = await client.query(
      `
      SELECT cp.*, c.legacy_student_id, c.student_key, c.student_snapshot, c.activity_type,
             c.period_key, c.period_snapshot, c.outcome, c.case_status,
             (
               SELECT BTRIM(rm.peran)
               FROM students s
               JOIN research_memberships rm
                 ON rm.user_id = s.user_id
                AND (rm.project_id = cp.legacy_project_id OR cp.legacy_project_id IS NULL)
                AND LOWER(COALESCE(rm.member_type, 'mahasiswa')) = 'mahasiswa'
               WHERE s.id = c.legacy_student_id
               ORDER BY CASE WHEN rm.project_id = cp.legacy_project_id THEN 0 ELSE 1 END, rm.id ASC
               LIMIT 1
             ) AS datamahasiswa_peran,
             (
               SELECT BTRIM(rd.name)
               FROM students s
               JOIN research_memberships rm
                 ON rm.user_id = s.user_id
                AND (rm.project_id = cp.legacy_project_id OR cp.legacy_project_id IS NULL)
                AND LOWER(COALESCE(rm.member_type, 'mahasiswa')) = 'mahasiswa'
               LEFT JOIN research_divisions rd ON rd.id = rm.division_id
               WHERE s.id = c.legacy_student_id
               ORDER BY CASE WHEN rm.project_id = cp.legacy_project_id THEN 0 ELSE 1 END, rm.id ASC
               LIMIT 1
             ) AS datamahasiswa_division,
             (
               SELECT COALESCE(rp.title, rp_primary.title)
               FROM students s
               LEFT JOIN research_projects rp ON rp.id = cp.legacy_project_id
               LEFT JOIN LATERAL (
                 SELECT rp_f.title
                 FROM research_memberships rm_f
                 JOIN research_projects rp_f ON rp_f.id = rm_f.project_id
                 WHERE rm_f.user_id = s.user_id
                   AND LOWER(COALESCE(rm_f.member_type, 'mahasiswa')) = 'mahasiswa'
                 ORDER BY rm_f.id ASC
                 LIMIT 1
               ) rp_primary ON TRUE
               WHERE s.id = c.legacy_student_id
               LIMIT 1
             ) AS resolved_project_title,
             (
               SELECT BTRIM(gsp.position_label)
               FROM graduation_submission_projects gsp
               WHERE gsp.student_id = c.legacy_student_id
                 AND gsp.project_id = cp.legacy_project_id
                 AND LOWER(BTRIM(COALESCE(gsp.position_label, ''))) NOT IN (${SQL_GENERIC_ROLES_LIST})
               LIMIT 1
             ) AS graduation_position_label,
             (
               SELECT ${buildResolvedProjectRoleSql({
                 studentIdExpr: "s.id",
                 userIdExpr: "s.user_id",
                 projectIdExpr: "cp.legacy_project_id"
               })}
               FROM students s
               WHERE s.id = c.legacy_student_id
               LIMIT 1
             ) AS rm_peran,
             (
               SELECT TO_CHAR(COALESCE(rm.bergabung, s.bergabung), 'YYYY-MM-DD')
               FROM students s
               LEFT JOIN research_memberships rm
                 ON rm.user_id = s.user_id
                AND (rm.project_id = cp.legacy_project_id OR cp.legacy_project_id IS NULL)
                AND LOWER(COALESCE(rm.member_type, 'mahasiswa')) = 'mahasiswa'
               WHERE s.id = c.legacy_student_id
               ORDER BY CASE WHEN rm.project_id = cp.legacy_project_id THEN 0 ELSE 1 END, rm.id ASC NULLS LAST
               LIMIT 1
             ) AS resolved_joined_at,
             (
               SELECT TO_CHAR(rm.selesai, 'YYYY-MM-DD')
               FROM students s
               JOIN research_memberships rm
                 ON rm.user_id = s.user_id
                AND (rm.project_id = cp.legacy_project_id OR cp.legacy_project_id IS NULL)
                AND LOWER(COALESCE(rm.member_type, 'mahasiswa')) = 'mahasiswa'
               WHERE s.id = c.legacy_student_id
               ORDER BY CASE WHEN rm.project_id = cp.legacy_project_id THEN 0 ELSE 1 END, rm.id ASC
               LIMIT 1
             ) AS resolved_completed_at
      FROM dc_final_activity_case_projects cp
      JOIN dc_final_activity_cases c ON c.id = cp.final_activity_case_id
      WHERE cp.id=$1
      FOR UPDATE
      `,
      [caseProjectId]
    );
    if (!projectResult.rowCount) throw httpError(404, "Project case tidak ditemukan.");
    const row = projectResult.rows[0];

    if (row.certificate_document_id) {
      const existingDoc = await client.query(
        "SELECT id, status FROM dc_official_documents WHERE id = $1 FOR UPDATE",
        [row.certificate_document_id]
      );
      if (existingDoc.rowCount && existingDoc.rows[0].status === "draft") {
        await client.query("DELETE FROM dc_official_document_students WHERE document_id = $1", [row.certificate_document_id]);
        await client.query("DELETE FROM dc_document_versions WHERE document_id = $1", [row.certificate_document_id]);
        await client.query("DELETE FROM dc_official_documents WHERE id = $1", [row.certificate_document_id]);
        await client.query("UPDATE dc_final_activity_case_projects SET certificate_document_id = NULL, certificate_status = 'pending' WHERE id = $1", [caseProjectId]);
        row.certificate_document_id = null;
        row.certificate_status = "pending";
      } else if (!existingDoc.rowCount || existingDoc.rows[0].status === "dicabut") {
        await client.query("UPDATE dc_official_documents SET generation_key = NULL WHERE id = $1", [row.certificate_document_id]);
        await client.query("UPDATE dc_final_activity_case_projects SET certificate_document_id = NULL, certificate_status = 'pending' WHERE id = $1", [caseProjectId]);
        row.certificate_document_id = null;
        row.certificate_status = "pending";
      }
    }

    if (row.case_status === "revoked") {
      await client.query("UPDATE dc_final_activity_cases SET case_status = 'pending' WHERE id = $1", [row.final_activity_case_id]);
      row.case_status = "pending";
    }

    const certGenKey = `CERT:${row.activity_type}:${row.student_key}:${row.project_key}:${row.final_activity_case_id}:${row.outcome}`;
    // Clean up any existing draft or release generation_key from previous runs
    await client.query(
      `DELETE FROM dc_official_document_students WHERE document_id IN (SELECT id FROM dc_official_documents WHERE generation_key = $1 AND status = 'draft')`,
      [certGenKey]
    );
    await client.query(
      `DELETE FROM dc_document_versions WHERE document_id IN (SELECT id FROM dc_official_documents WHERE generation_key = $1 AND status = 'draft')`,
      [certGenKey]
    );
    await client.query(
      `DELETE FROM dc_official_documents WHERE generation_key = $1 AND status = 'draft'`,
      [certGenKey]
    );
    await client.query(
      `UPDATE dc_official_documents SET generation_key = NULL WHERE generation_key = $1`,
      [certGenKey]
    );

    if (row.outcome !== "completed" || !["Magang", "Riset"].includes(row.activity_type) || row.certificate_required !== true || row.certificate_status !== "pending" || row.certificate_document_id || row.case_status === "revoked") {
      throw httpError(409, "Sertifikat tidak dapat dibuatkan draft generator.");
    }
    const resolvedTitle = row.resolved_project_title || "";
    const projectTitle = resolvedTitle || row.project_snapshot?.title || row.project_snapshot?.shortTitle || "";
    const dmDiv = typeof row.datamahasiswa_division === "string" ? row.datamahasiswa_division.trim() : "";
    const inferredRole = inferRoleFromProjectTitle(projectTitle, dmDiv);
    const dmRole = typeof row.datamahasiswa_peran === "string" ? row.datamahasiswa_peran.trim() : "";
    let snapshotRole = typeof row.project_snapshot?.role === "string" ? row.project_snapshot.role.trim() : "";

    let resolvedRole = null;
    if (dmRole && !isGenericOrAlumniRole(dmRole)) {
      if (dmRole.toLowerCase() === "web developer" && inferredRole && inferredRole.toLowerCase() !== "web developer") {
        resolvedRole = inferredRole;
      } else {
        resolvedRole = dmRole;
      }
    } else if (dmDiv && !isGenericOrAlumniRole(dmDiv)) {
      resolvedRole = dmDiv;
    } else if (row.graduation_position_label && !isGenericOrAlumniRole(row.graduation_position_label)) {
      resolvedRole = row.graduation_position_label;
    } else if (row.rm_peran && !isGenericOrAlumniRole(row.rm_peran)) {
      resolvedRole = row.rm_peran;
    } else if (snapshotRole && !isGenericOrAlumniRole(snapshotRole)) {
      if (snapshotRole.toLowerCase() === "web developer" && inferredRole && inferredRole.toLowerCase() !== "web developer") {
        resolvedRole = inferredRole;
      } else {
        resolvedRole = snapshotRole;
      }
    } else if (inferredRole) {
      resolvedRole = inferredRole;
    } else {
      resolvedRole = row.activity_type === "Riset" ? "Peneliti" : "Web Developer";
    }

    const resolvedJoinedAt = row.resolved_joined_at || "";
    const resolvedCompletedAt = row.resolved_completed_at || "";
    const shouldUpdateRole = Boolean(resolvedRole) && row.project_snapshot?.role !== resolvedRole;
    const shouldUpdateTitle = Boolean(resolvedTitle) && row.project_snapshot?.title !== resolvedTitle;
    const shouldUpdateJoined = Boolean(resolvedJoinedAt) && row.project_snapshot?.joinedAt !== resolvedJoinedAt;
    const shouldUpdateCompleted = Boolean(resolvedCompletedAt) && row.project_snapshot?.completedAt !== resolvedCompletedAt;
    const shouldUpdateDates = shouldUpdateJoined || shouldUpdateCompleted;
    if (shouldUpdateRole || shouldUpdateTitle || shouldUpdateDates) {
      row.project_snapshot = {
        ...(row.project_snapshot || {}),
        ...(shouldUpdateRole ? { role: resolvedRole } : {}),
        ...(shouldUpdateTitle ? { title: resolvedTitle } : {}),
        ...(shouldUpdateJoined ? { joinedAt: resolvedJoinedAt } : {}),
        ...(shouldUpdateCompleted ? { completedAt: resolvedCompletedAt } : {})
      };
      await client.query(
        "UPDATE dc_final_activity_case_projects SET project_snapshot=$2::jsonb, updated_at=NOW() WHERE id=$1",
        [row.id, JSON.stringify(row.project_snapshot)]
      );
    }
    const generatedActivityType = certificateActivityType(row, row);
    const certificateData = buildCertificateData(row, row);
    const template = await loadActiveTemplateForCertificate(client, { definitionId: row.certificate_document_definition_id, activityType: generatedActivityType, outcome: row.outcome });
    const opened = await openTemplateBackground(template);
    let pdfBuffer;
    try {
      pdfBuffer = await renderCertificatePdf({ backgroundBytes: opened.bytes, templateKey: template.template_key, data: certificateData });
    } finally {
      await opened.close();
    }
    const versionSnapshot = {
      generator: "certificate_template_v1",
      certificateLayoutVersion: CERTIFICATE_LAYOUT_VERSION,
      template: {
        id: template.id,
        key: template.template_key,
        source: template.template_source || "uploaded",
        versionId: template.version_id || null,
        versionNumber: template.version_number == null ? null : Number(template.version_number),
        fileName: template.original_filename || null
      },
      student: row.student_snapshot,
      period: row.period_snapshot,
      project: row.project_snapshot,
      certificateData
    };
    const documentSnapshot = {
      generator: "certificate_template_v1",
      definitionId: row.certificate_document_definition_id,
      activityType: generatedActivityType,
      caseActivityType: row.activity_type,
      activityOutcome: row.outcome,
      caseId: row.final_activity_case_id,
      caseProjectId
    };
    await fs.mkdir(STAGING_ROOT, { recursive: true });
    await fs.writeFile(stagingPath, pdfBuffer, { flag: "wx" });
    await client.query(
      `
      INSERT INTO dc_official_documents (
        id, document_definition_id, source_request_id, generation_key,
        document_number, title, status, generated_from, activity_outcome,
        snapshot_data, current_version_number
      )
      VALUES ($1,$2,NULL,$3,NULL,$4,'draft','alumni_sync',$5,$6::jsonb,1)
      `,
      [
        documentId,
        row.certificate_document_definition_id,
        `CERT:${row.activity_type}:${row.student_key}:${row.project_key}:${row.final_activity_case_id}:${row.outcome}`,
        `Sertifikat - ${row.student_snapshot?.name || row.legacy_student_id}`,
        row.outcome,
        JSON.stringify(documentSnapshot)
      ]
    );
    await client.query(
      `
      INSERT INTO dc_document_versions (
        id, document_id, version_number, storage_key, original_filename,
        download_filename, mime_type, file_size, checksum_sha256,
        signer_snapshot, snapshot_data, version_reason, template_version_id
      )
      VALUES ($1,$2,1,$3,$4,$5,'application/pdf',$6,$7,$8::jsonb,$9::jsonb,'initial_issue',$10)
      `,
      [
        versionId, documentId, storageKey, `${documentId}-draft.pdf`, `${documentId}-v1.pdf`,
        pdfBuffer.length, crypto.createHash("sha256").update(pdfBuffer).digest("hex"),
        JSON.stringify(signerSnapshot()), JSON.stringify(versionSnapshot), template.version_id || null
      ]
    );
    await client.query(
      `
      INSERT INTO dc_official_document_students (
        id, document_id, student_key, legacy_student_id, legacy_project_id,
        legacy_period_key, project_key, name_snapshot, nim_snapshot,
        prodi_snapshot, university_snapshot, project_name_snapshot,
        period_snapshot, participant_role, display_order
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,0)
      `,
      [
        `DCPART-${crypto.randomUUID()}`, documentId, row.student_key || buildStudentKey(row.legacy_student_id),
        row.legacy_student_id, row.legacy_project_id, row.period_key, row.project_key,
        row.student_snapshot?.name || row.legacy_student_id || "Mahasiswa",
        row.student_snapshot?.nim || "-",
        row.student_snapshot?.prodi || "-",
        row.student_snapshot?.university || CONTENT_CONFIG.universityName || "-",
        row.project_snapshot?.title || row.project_snapshot?.name || row.legacy_project_id || "Project belum diisi",
        row.period_snapshot,
        resolvedRole
      ]
    );
    await client.query("UPDATE dc_final_activity_case_projects SET certificate_document_id=$2, certificate_status='draft_created', updated_at=NOW() WHERE id=$1", [caseProjectId, documentId]);
    await insertAudit(client, {
      authUser: { id: operatorUserId },
      ip,
      event: "final_activity_certificate_generated_draft",
      target: "document_center_final_activity",
      detail: {
        caseProjectId,
        caseId: row.final_activity_case_id,
        documentId,
        templateSource: template.template_source || "uploaded",
        templateVersionId: template.version_id || null
      }
    });
    await fs.mkdir(getVersionDirectory(documentId), { recursive: true });
    await fs.rename(stagingPath, finalPath);
    moved = true;
    await client.query("COMMIT");
    committed = true;
    return { document: { id: documentId, status: "draft", currentVersionNumber: 1, canDownload: false }, caseProjectId };
  } catch (error) {
    if (client && !committed) await client.query("ROLLBACK").catch(() => {});
    if (!committed && moved) await fs.unlink(finalPath).catch(() => {});
    await fs.unlink(stagingPath).catch(() => {});
    throw error;
  } finally {
    if (client) client.release();
  }
}

async function renderPublishedCertificateVersion({ client, document, documentNumber, issuedAt }) {
  const snapshot = document.version_snapshot_data || {};
  let template;
  if (document.template_version_id) {
    const templateResult = await client.query(
      `
      SELECT t.template_key, v.id AS version_id, v.storage_key, v.mime_type, v.file_size, 'uploaded' AS template_source
      FROM dc_document_template_versions v
      JOIN dc_document_templates t ON t.id = v.document_template_id
      WHERE v.id=$1
      LIMIT 1
      `,
      [document.template_version_id]
    );
    if (templateResult.rowCount) {
      template = templateResult.rows[0];
    } else {
      const certificateData = snapshot.certificateData || {};
      const fallbackTemplateKey = snapshot.template?.key || (certificateData.activityType === "Magang"
        ? "certificate_completed_internship"
        : "certificate_completed_research");
      const builtin = await readBuiltinTemplateBackground(fallbackTemplateKey);
      template = {
        template_key: fallbackTemplateKey,
        version_id: null,
        template_source: "builtin",
        background_bytes: builtin.buffer
      };
    }
  } else if (snapshot.template?.source === "builtin" && snapshot.template?.key) {
    const builtin = await readBuiltinTemplateBackground(snapshot.template.key);
    template = {
      template_key: snapshot.template.key,
      version_id: null,
      template_source: "builtin",
      background_bytes: builtin.buffer
    };
  } else {
    const certificateData = snapshot.certificateData || {};
    const fallbackTemplateKey = certificateData.activityType === "Magang"
      ? "certificate_completed_internship"
      : "certificate_completed_research";
    const builtin = await readBuiltinTemplateBackground(fallbackTemplateKey);
    template = {
      template_key: fallbackTemplateKey,
      version_id: null,
      template_source: "builtin",
      background_bytes: builtin.buffer
    };
  }
  const opened = await openTemplateBackground(template);
  try {
    const rawCertData = snapshot.certificateData || {};
    const effectiveActivityType = rawCertData.activityType || (template.activity_type || "Riset");
    const certProjectTitle = snapshot.project?.title || rawCertData.projectTitle || "";
    const candidateRole = snapshot.project?.role || rawCertData.projectRole;
    const certPeriod = {
      startDate: snapshot.project?.joinedAt || snapshot.period?.startDate || rawCertData.period?.startDate,
      endDate: snapshot.project?.completedAt || snapshot.period?.endDate || rawCertData.period?.endDate
    };
    const effectivePeriodLabel = (snapshot.project?.joinedAt || snapshot.project?.completedAt)
      ? periodLabel(certPeriod)
      : (rawCertData.periodLabel || periodLabel(snapshot.period));
    const certData = {
      ...rawCertData,
      activityType: effectiveActivityType,
      projectTitle: certProjectTitle,
      periodLabel: effectivePeriodLabel,
      projectRole: resolveCertificateRole(candidateRole, effectiveActivityType, certProjectTitle)
    };
    const pdfBuffer = await renderCertificatePdf({
      backgroundBytes: opened.bytes,
      templateKey: template.template_key,
      data: certData,
      documentNumber,
      issuedAt
    });
    return {
      pdfBuffer,
      templateVersionId: template.version_id || null,
      signer: signerSnapshot(),
      snapshotData: {
        ...snapshot,
        certificateLayoutVersion: CERTIFICATE_LAYOUT_VERSION,
        certificateData: certData,
        publishedDocumentNumber: documentNumber,
        publishedAt: issuedAt
      }
    };
  } finally {
    await opened.close();
  }
}

module.exports = {
  CERTIFICATE_LAYOUT_VERSION,
  PRESETS,
  listTemplates,
  detailTemplate,
  uploadTemplateVersion,
  activateTemplateVersion,
  previewTemplate,
  generateCertificateDraft,
  buildCertificateData,
  buildParagraphSegments,
  formatDateId,
  periodLabel,
  layoutCertificateParagraph,
  renderCertificatePdf,
  resolveCertificateRole,
  renderPublishedCertificateVersion
};
