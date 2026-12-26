const fs = require("fs/promises");
const path = require("path");
const { PDFDocument, StandardFonts, rgb } = require("pdf-lib");
const { clampCertNamePosY, sanitizeText } = require("./eventPortalHelpers");
const { assertSafeOutboundUrl, isPrivateOrLoopbackHostname } = require("./ssrfGuard");

const A4_LANDSCAPE_WIDTH = 841.89;
const A4_LANDSCAPE_HEIGHT = 595.28;
const MAX_FONT_SIZE = 30;
const MIN_FONT_SIZE = 16;
const MAX_NAME_WIDTH_RATIO = 0.72;
const MAX_TEMPLATE_BYTES = 10 * 1024 * 1024;
const EVENT_UPLOADS_DIR = path.join(__dirname, "../public/uploads/events");

function isPrivateOrLoopbackHost(hostname) {
  const host = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) {
    return true;
  }
  const m172 = host.match(/^172\.(\d+)\./);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  if (/^(fc|fd|fe80)/i.test(host)) return true;
  return false;
}

function detectTemplateKind(buffer, hint = "") {
  if (!buffer || buffer.length < 4) return null;
  // PNG signature: 89 50 4E 47
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return "png";
  }
  // JPEG signature: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "jpg";
  }
  // PDF signature: %PDF-
  if (buffer.slice(0, 5).toString("latin1") === "%PDF-") {
    return "pdf";
  }
  const lower = String(hint || "").toLowerCase();
  if (lower.includes("png")) return "png";
  if (lower.includes("jpg") || lower.includes("jpeg")) return "jpg";
  if (lower.includes("pdf")) return "pdf";
  return null;
}

async function loadTemplateAsset(certTemplateUrl) {
  if (!certTemplateUrl) return null;
  const raw = String(certTemplateUrl).trim();
  if (!raw) return null;

  // Check if local upload path (either relative /uploads/events/... or full URL ending in /uploads/events/...)
  let localFileName = null;
  if (raw.startsWith("/uploads/events/")) {
    localFileName = path.basename(raw);
  } else {
    try {
      const parsed = new URL(raw);
      if (parsed.pathname && parsed.pathname.startsWith("/uploads/events/")) {
        localFileName = path.basename(parsed.pathname);
      }
    } catch {
      // ignore invalid URL
    }
  }

  if (localFileName && !localFileName.includes("..")) {
    const diskPath = path.join(EVENT_UPLOADS_DIR, localFileName);
    try {
      const buffer = await fs.readFile(diskPath);
      if (buffer.length > 0 && buffer.length <= MAX_TEMPLATE_BYTES) {
        const kind = detectTemplateKind(buffer, localFileName);
        if (kind) return { buffer, kind };
      }
    } catch {
      // Fall through to remote fetch if URL is remote
    }
  }

  // Remote HTTPS/HTTP fetch with DNS-aware SSRF guard and redirect blocking
  let parsedUrl;
  try {
    parsedUrl = await assertSafeOutboundUrl(raw, {
      allowedProtocols: ["https:", "http:"]
    });
  } catch {
    return null;
  }

  if (isPrivateOrLoopbackHostname(parsedUrl.hostname)) {
    return null;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const response = await fetch(parsedUrl.toString(), {
      method: "GET",
      redirect: "error",
      signal: controller.signal
    });
    clearTimeout(timer);

    if (!response.ok) return null;
    const contentLength = Number(response.headers.get("content-length") || 0);
    if (contentLength > MAX_TEMPLATE_BYTES) return null;

    const arrayBuf = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);
    if (buffer.length === 0 || buffer.length > MAX_TEMPLATE_BYTES) return null;

    const kind = detectTemplateKind(buffer, response.headers.get("content-type") || parsedUrl.pathname);
    if (!kind) return null;

    return { buffer, kind };
  } catch {
    return null;
  }
}

function drawFallbackCertificateBackground(page, { title, ticketCode, boldFont, regularFont }) {
  const { width, height } = page.getSize();

  page.drawRectangle({
    x: 0,
    y: 0,
    width,
    height,
    color: rgb(0.99, 0.99, 0.98)
  });

  // Outer & inner decorative borders
  page.drawRectangle({
    x: 24,
    y: 24,
    width: width - 48,
    height: height - 48,
    borderColor: rgb(0.11, 0.24, 0.45),
    borderWidth: 3
  });
  page.drawRectangle({
    x: 34,
    y: 34,
    width: width - 68,
    height: height - 68,
    borderColor: rgb(0.75, 0.62, 0.32),
    borderWidth: 1
  });

  const headerText = "E-CERTIFICATE OF PARTICIPATION";
  const headerWidth = boldFont.widthOfTextAtSize(headerText, 22);
  page.drawText(headerText, {
    x: (width - headerWidth) / 2,
    y: height - 105,
    size: 22,
    font: boldFont,
    color: rgb(0.11, 0.24, 0.45)
  });

  const orgText = "STAS-RG Research Group";
  const orgWidth = regularFont.widthOfTextAtSize(orgText, 13);
  page.drawText(orgText, {
    x: (width - orgWidth) / 2,
    y: height - 130,
    size: 13,
    font: regularFont,
    color: rgb(0.35, 0.4, 0.48)
  });

  const subtitle = "Diberikan dengan bangga kepada:";
  const subWidth = regularFont.widthOfTextAtSize(subtitle, 13);
  page.drawText(subtitle, {
    x: (width - subWidth) / 2,
    y: height * 0.66,
    size: 13,
    font: regularFont,
    color: rgb(0.3, 0.3, 0.3)
  });

  if (title) {
    const cleanTitle = sanitizeText(title).slice(0, 95);
    let titleSize = 15;
    while (titleSize > 10 && regularFont.widthOfTextAtSize(cleanTitle, titleSize) > width * 0.78) {
      titleSize -= 1;
    }
    const titleWidth = regularFont.widthOfTextAtSize(cleanTitle, titleSize);
    page.drawText(cleanTitle, {
      x: (width - titleWidth) / 2,
      y: height * 0.34,
      size: titleSize,
      font: regularFont,
      color: rgb(0.18, 0.22, 0.28)
    });
  }

  if (ticketCode) {
    const codeLabel = `Kode Verifikasi: ${sanitizeText(ticketCode)}`;
    const codeWidth = regularFont.widthOfTextAtSize(codeLabel, 10);
    page.drawText(codeLabel, {
      x: (width - codeWidth) / 2,
      y: 52,
      size: 10,
      font: regularFont,
      color: rgb(0.45, 0.48, 0.52)
    });
  }
}

async function renderEventCertificatePdf({
  participantName,
  certTemplateUrl = null,
  certNamePosY = 0.54,
  eventTitle = "",
  ticketCode = ""
}) {
  const pdfDoc = await PDFDocument.create();
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const regularFont = await pdfDoc.embedFont(StandardFonts.Helvetica);

  const page = pdfDoc.addPage([A4_LANDSCAPE_WIDTH, A4_LANDSCAPE_HEIGHT]);
  const { width: pageWidth, height: pageHeight } = page.getSize();

  const template = await loadTemplateAsset(certTemplateUrl);
  let templateRendered = false;

  if (template) {
    try {
      if (template.kind === "png") {
        const img = await pdfDoc.embedPng(template.buffer);
        page.drawImage(img, { x: 0, y: 0, width: pageWidth, height: pageHeight });
        templateRendered = true;
      } else if (template.kind === "jpg") {
        const img = await pdfDoc.embedJpg(template.buffer);
        page.drawImage(img, { x: 0, y: 0, width: pageWidth, height: pageHeight });
        templateRendered = true;
      } else if (template.kind === "pdf") {
        const srcDoc = await PDFDocument.load(template.buffer);
        if (srcDoc.getPageCount() >= 1) {
          const [embeddedPage] = await pdfDoc.embedPdf(srcDoc, [0]);
          page.drawPage(embeddedPage, { x: 0, y: 0, width: pageWidth, height: pageHeight });
          templateRendered = true;
        }
      }
    } catch {
      templateRendered = false;
    }
  }

  if (!templateRendered) {
    drawFallbackCertificateBackground(page, {
      title: eventTitle,
      ticketCode,
      boldFont,
      regularFont
    });
  }

  // Sanitize to WinAnsi-safe text for StandardFonts
  const safeName = (sanitizeText(participantName) || "Peserta STAS-RG")
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, " ")
    .replace(/\s+/g, " ")
    .trim() || "Peserta STAS-RG";

  const maxNameWidth = pageWidth * MAX_NAME_WIDTH_RATIO;
  let fontSize = MAX_FONT_SIZE;
  while (fontSize > MIN_FONT_SIZE && boldFont.widthOfTextAtSize(safeName, fontSize) > maxNameWidth) {
    fontSize -= 1;
  }

  const textWidth = boldFont.widthOfTextAtSize(safeName, fontSize);
  const clampedPosY = clampCertNamePosY(certNamePosY, 0.54);
  const x = Math.max(24, (pageWidth - textWidth) / 2);
  const y = pageHeight * clampedPosY;

  page.drawText(safeName, {
    x,
    y,
    size: fontSize,
    font: boldFont,
    color: rgb(0.1, 0.14, 0.22)
  });

  const pdfBytes = await pdfDoc.save();
  return Buffer.from(pdfBytes);
}

module.exports = {
  A4_LANDSCAPE_WIDTH,
  A4_LANDSCAPE_HEIGHT,
  renderEventCertificatePdf
};
