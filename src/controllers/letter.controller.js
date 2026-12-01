const fs = require("fs");
const { htmlToPdf } = require("../utils/htmlToPdf");
const { signLetterViewToken, withViewTokens } = require("../utils/letterViewToken");
const { workflowContext, applyRelevance, withActions, allowedActions } = require("../utils/workflow");
const path = require("path");
const PDFDocument = require("pdfkit");
const { LETTERS_DIR, DOCUMENTS_DIR, MEDIA_DIR, UPLOADS_ROOT, ATTACHMENTS_DIR } = require("../config/uploadPaths");
const { Attachment } = require("../models/attachment.model");
const { OfficialLetter, LetterComment } = require("../models/letter.model");
const { Document } = require("../models/document.model");
const { User, Stakeholder, Project } = require("../models/index");
const { sequelize } = require("../config/database");
const { sendLetterEmail } = require("../utils/mailer");
const {
  successResponse,
  errorResponse,
  paginatedResponse,
  getPagination,
} = require("../utils/response");
const { audit } = require("../utils/audit");
const { notifyUsersWithPermission, createNotification } = require("../utils/notify");
const { resolveUserPermissions } = require("../utils/permissionResolver");
const { isDelegatedLetter } = require("../utils/workflow");
const { Op } = require("sequelize");

// The Letters PDF/preview letterhead used to be 100% hardcoded to a fake
// company ("UNITED" / "United Construction Group" / a Dar es Salaam
// address that isn't this company's) — completely disconnected from the
// real, DB-driven branding (website_settings) used everywhere else in the
// app (Contact page, Website Content admin). Cached briefly since this
// runs on every preview/download and rarely changes.
let brandingCache = null;
let brandingCacheAt = 0;

// PDFKit ships 14 standard base fonts with no embedding needed — Times and
// Helvetica cover the two professional-letter looks admins actually ask
// for. The HTML preview uses the matching CSS stack so preview and PDF
// always render with the SAME typeface, not two different defaults.
const FONT_PRESETS = {
  serif: {
    css: "'Times New Roman', Times, serif",
    pdfRegular: "Times-Roman",
    pdfBold: "Times-Bold",
    pdfItalic: "Times-Italic",
    pdfBoldItalic: "Times-BoldItalic",
  },
  sans: {
    css: "Helvetica, Arial, sans-serif",
    pdfRegular: "Helvetica",
    pdfBold: "Helvetica-Bold",
    pdfItalic: "Helvetica-Oblique",
    pdfBoldItalic: "Helvetica-BoldOblique",
  },
};

// Every visual knob for the letter (identity, accent color, font, sign-off
// phrase, footer, watermark) is one website_settings dict, managed from the
// admin's dedicated Letter Template page (Letters > Letter Template) so an
// entirely different client's letters can look completely different
// without touching code. Watermark defaults to OFF until an admin turns it
// on, so existing letters render unchanged until configured.
function buildLetterheadDict(dict) {
  // No company details are hardcoded — everything comes from website_settings
  const name = dict.site_title || dict.about_company_name || "Company";
  const fontKey = dict.letter_font_family === "sans" ? "sans" : "serif";
  const accentColor = dict.letter_accent_color || "#1a56db";
  return {
    name,
    logo: dict.site_logo || null,
    address: dict.contact_address || "",
    phone: dict.contact_phone || "",
    email: dict.contact_email || "",
    accentColor,
    fontFamily: fontKey,
    fontCss: FONT_PRESETS[fontKey].css,
    pdfFont: FONT_PRESETS[fontKey],
    signOffText: dict.letter_signoff_text || "Yours faithfully,",
    footerText: dict.letter_footer_text || `${name} — Official Document`,
    watermarkEnabled: dict.letter_watermark_enabled === "true",
    watermarkType: dict.letter_watermark_type === "image" ? "image" : "text",
    watermarkText: dict.letter_watermark_text || name,
    watermarkImage: dict.letter_watermark_image || null,
    watermarkImageSize: parseInt(dict.letter_watermark_image_size, 10) || 80,
    watermarkColor: dict.letter_watermark_color || "#1a56db",
    watermarkOpacity: Math.min(1, Math.max(0, parseFloat(dict.letter_watermark_opacity)) || 0.08),
    watermarkRotation: Number.isFinite(parseFloat(dict.letter_watermark_rotation)) ? parseFloat(dict.letter_watermark_rotation) : -45,
    watermarkFontSize: parseInt(dict.letter_watermark_font_size, 10) || 60,
    // Repeat = a tiled pattern of small watermarks covering the whole
    // page (like a security paper print); off = one single centred mark
    // (the original behaviour — stays the default so nothing changes
    // until an admin opts in).
    watermarkRepeat: dict.letter_watermark_repeat === "true",

    // Decorative page border (a coloured frame around the whole page,
    // like a formal quotation/certificate layout). Off by default.
    borderEnabled: dict.letter_border_enabled === "true",
    borderColor: dict.letter_border_color || accentColor,
    borderWidth: Math.max(0.5, parseFloat(dict.letter_border_width) || 2),

    // Footer style: "simple" (one centred line — original behaviour) or
    // "detailed" (a 3-column business-card style strip: phone / TIN+VAT+
    // email+website / address, with a coloured bar under it).
    footerStyle: dict.letter_footer_style === "detailed" ? "detailed" : "simple",
    tinNumber: dict.letter_tin_number || "",
    vatNumber: dict.letter_vat_number || "",
    websiteUrl: dict.letter_website_url || "",

    // Optional company stamp/seal image shown next to the signature —
    // separate from the watermark (that covers the whole page; this is a
    // small mark right by the sign-off, like a rubber stamp).
    stampEnabled: dict.letter_stamp_enabled === "true",
    stampImage: dict.letter_stamp_image || null,
    stampSize: parseInt(dict.letter_stamp_size, 10) || 90,
  };
}

async function getCompanyBranding() {
  if (brandingCache && Date.now() - brandingCacheAt < 60000) return brandingCache;
  try {
    const [rows] = await sequelize.query("SELECT `key`, `value` FROM website_settings");
    const dict = {};
    for (const row of rows) dict[row.key] = row.value;
    brandingCache = buildLetterheadDict(dict);
    brandingCacheAt = Date.now();
  } catch (e) {
    brandingCache = buildLetterheadDict({});
  }
  return brandingCache;
}

// Stamps the DB-configured footer line (+ page number) and, if enabled, a
// faint rotated watermark on every page of the PDFKit document generated so
// far. Requires `new PDFDocument({..., bufferPages: true})` — call this once,
// right before doc.end(), after all letter content has been written (page
// count isn't known until then). Only touches PDFKit's own pages (the
// letter body + any embedded raster attachment pages); PDF attachments
// merged afterwards via pdf-lib are untouched.
function applyLetterheadFooterAndWatermark(doc, branding) {
  const range = doc.bufferedPageRange();

  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);

    if (branding.watermarkEnabled) {
      drawPdfWatermark(doc, branding);
    }
    drawPdfPageBorder(doc, branding);
    drawPdfFooter(doc, branding, i - range.start + 1, range.count);
  }
}

// A decorative frame around the whole page, like a formal quotation /
// certificate layout. Off by default — purely cosmetic, never affects
// content flow since it's drawn well inside PDFKit's own margins.
function drawPdfPageBorder(doc, branding) {
  if (!branding.borderEnabled) return;
  const inset = 14;
  doc.save();
  doc.lineWidth(branding.borderWidth).strokeColor(branding.borderColor);
  doc.rect(inset, inset, doc.page.width - inset * 2, doc.page.height - inset * 2).stroke();
  doc.restore();
}

// "simple" = one centred line (the original, still the default).
// "detailed" = a 3-column business-strip footer (phone / TIN+VAT+email+
// website / address) with a coloured bar under it, matching a formal
// quotation-letter layout.
function drawPdfFooter(doc, branding, pageNumber, totalPages) {
  const pageWidth = doc.page.width;
  const pageHeight = doc.page.height;
  const marginX = doc.page.margins.left;
  const realBottomMargin = doc.page.margins.bottom;

  // The footer is drawn INSIDE the bottom margin band by design — but
  // PDFKit auto-inserts a whole new page the moment any .text() call
  // lands past page.maxY() (== page.height - margins.bottom), even with
  // explicit x/y coordinates. Zeroing the bottom margin for the duration
  // of this draw raises maxY() to the full page height so the footer no
  // longer looks like an overflow, and it's restored immediately after so
  // normal body-content pagination for the NEXT page is unaffected.
  doc.page.margins.bottom = 0;
  try {
    if (branding.footerStyle === "detailed") {
      const barHeight = 5;
      doc.save();
      doc.rect(0, pageHeight - barHeight, pageWidth, barHeight).fill(branding.accentColor);
      doc.restore();

      const footerTop = pageHeight - realBottomMargin + 6;
      doc.moveTo(marginX, footerTop - 8).lineTo(pageWidth - marginX, footerTop - 8)
        .strokeColor("#e5e7eb").lineWidth(0.75).stroke();

      const colWidth = (pageWidth - marginX * 2) / 3;
      doc.fillOpacity(1);

      // Column 1 — phone
      doc.font(branding.pdfFont.pdfBold).fontSize(7).fillColor(branding.accentColor)
        .text("Tel: ", marginX, footerTop, { continued: true, width: colWidth - 4, lineBreak: false })
        .font(branding.pdfFont.pdfRegular).fillColor("#374151")
        .text(branding.phone || "", { lineBreak: false });

      // Column 2 — TIN/VAT, email, website
      let y2 = footerTop;
      doc.font(branding.pdfFont.pdfRegular).fontSize(7).fillColor("#374151");
      const idParts = [branding.tinNumber ? `TIN: ${branding.tinNumber}` : "", branding.vatNumber ? `VAT: ${branding.vatNumber}` : ""].filter(Boolean);
      if (idParts.length) {
        doc.text(idParts.join("   "), marginX + colWidth, y2, { width: colWidth - 4 });
        y2 = doc.y;
      }
      if (branding.email) {
        doc.text(branding.email, marginX + colWidth, y2, { width: colWidth - 4 });
        y2 = doc.y;
      }
      if (branding.websiteUrl) {
        doc.text(branding.websiteUrl, marginX + colWidth, y2, { width: colWidth - 4 });
      }

      // Column 3 — address
      doc.font(branding.pdfFont.pdfRegular).fontSize(7).fillColor("#374151")
        .text(branding.address || "", marginX + colWidth * 2, footerTop, { width: colWidth - 4, align: "right" });

      doc.fontSize(6.5).fillColor("#9ca3af")
        .text(`Page ${pageNumber} of ${totalPages}`, marginX, pageHeight - barHeight - 9, { width: pageWidth - marginX * 2, align: "center" });
      return;
    }

    if (!branding.footerText) return;
    const footerY = pageHeight - realBottomMargin + 12;
    doc.fillOpacity(1).fillColor("#9ca3af").font(branding.pdfFont.pdfRegular).fontSize(7.5);
    doc.text(branding.footerText, marginX, footerY, { width: pageWidth - marginX * 2 - 70, align: "left" });
    doc.text(`Page ${pageNumber} of ${totalPages}`, pageWidth - marginX - 70, footerY, {
      width: 70,
      align: "right",
    });
  } finally {
    doc.page.margins.bottom = realBottomMargin;
  }
}

function escapeXml(str) {
  return String(str).replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" }[c]));
}

// Builds the watermark overlay for the HTML preview — one absolutely
// positioned layer, rotated as a whole so a repeated pattern rotates
// together (like a security-paper print) instead of each copy needing its
// own rotation math. Text mode encodes the word once as a tiny inline SVG
// and lets the CSS background-repeat tile it; image mode tiles the actual
// picture. "Single" mode (the default) just centres one instance — same
// visual as before this feature existed.
function buildWatermarkHtml(branding) {
  if (!branding.watermarkEnabled) return "";
  const isImage = branding.watermarkType === "image" && branding.watermarkImage;
  if (!isImage && !branding.watermarkText) return "";

  const rotate = `rotate(${branding.watermarkRotation}deg)`;

  if (isImage) {
    const size = branding.watermarkImageSize;
    if (branding.watermarkRepeat) {
      return `<div style="position:absolute; inset:-75%; transform:${rotate}; opacity:${branding.watermarkOpacity}; pointer-events:none; z-index:0; background-image:url('${branding.watermarkImage}'); background-repeat:repeat; background-size:${size * 2}px ${size * 2}px;"></div>`;
    }
    return `<div style="position:absolute; inset:0; display:flex; align-items:center; justify-content:center; pointer-events:none; overflow:hidden; z-index:0;">
              <img src="${branding.watermarkImage}" style="width:${size}px; height:auto; transform:${rotate}; opacity:${branding.watermarkOpacity};" />
            </div>`;
  }

  const fontSize = branding.watermarkFontSize;
  if (branding.watermarkRepeat) {
    const tileW = Math.max(220, branding.watermarkText.length * fontSize * 0.62) + fontSize * 2;
    const tileH = fontSize * 3;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${tileW}" height="${tileH}"><text x="${tileW / 2}" y="${tileH / 2 + fontSize * 0.35}" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-weight="800" font-size="${fontSize}" fill="${branding.watermarkColor}">${escapeXml(branding.watermarkText)}</text></svg>`;
    const dataUri = `data:image/svg+xml,${encodeURIComponent(svg)}`;
    return `<div style="position:absolute; inset:-75%; transform:${rotate}; opacity:${branding.watermarkOpacity}; pointer-events:none; z-index:0; background-image:url('${dataUri}'); background-repeat:repeat; background-size:${tileW}px ${tileH}px;"></div>`;
  }

  return `<div style="position:absolute; inset:0; display:flex; align-items:center; justify-content:center; pointer-events:none; overflow:hidden; z-index:0;">
            <span style="transform:${rotate}; font-size:${fontSize}px; font-weight:800; color:${branding.watermarkColor}; opacity:${branding.watermarkOpacity}; white-space:nowrap; font-family:Helvetica, Arial, sans-serif;">${branding.watermarkText}</span>
          </div>`;
}

// "simple" = one centred line (default, unchanged from before this
// feature). "detailed" = a 3-column business-strip footer (phone / TIN+
// VAT+email+website / address) with a coloured bar under it, matching a
// formal quotation-letter layout.
function buildFooterHtml(branding) {
  if (branding.footerStyle === "detailed") {
    const idParts = [
      branding.tinNumber ? `TIN: ${branding.tinNumber}` : "",
      branding.vatNumber ? `VAT: ${branding.vatNumber}` : "",
    ].filter(Boolean).join(" &nbsp; ");
    return `
      <div style="margin-top:35px; padding-top:10px; border-top:1px solid #e5e7eb; position:relative; z-index:1;">
        <div style="display:flex; justify-content:space-between; gap:16px; font-size:9.5px; color:#374151;">
          <div style="flex:1;"><strong style="color:${branding.accentColor};">Tel:</strong> ${branding.phone || ""}</div>
          <div style="flex:1; text-align:center;">
            ${idParts ? `<div>${idParts}</div>` : ""}
            ${branding.email ? `<div>${branding.email}</div>` : ""}
            ${branding.websiteUrl ? `<div>${branding.websiteUrl}</div>` : ""}
          </div>
          <div style="flex:1; text-align:right;">${branding.address || ""}</div>
        </div>
      </div>
      <div style="height:5px; background:${branding.accentColor}; margin:10px -40px -40px -40px; position:relative; z-index:1;"></div>
    `;
  }
  if (!branding.footerText) return "";
  return `<div style="margin-top:35px; padding-top:10px; border-top:1px solid #e5e7eb; font-size:10px; color:#9ca3af; text-align:center; position:relative; z-index:1;">${branding.footerText}</div>`;
}

const PDF_MERGEABLE = [".pdf", ".jpg", ".jpeg", ".png"];

/**
 * Files merged into the downloaded letter PDF, in order:
 *   1. the letter's own attachments
 *   2. the dispatched copies (signed/stamped copy, courier slip,
 *      acknowledgement — generic attachments, entityType "letter_dispatch")
 * Only PDF / JPG / PNG can be merged; anything else is returned in `other`.
 */
async function letterPdfFiles(letter, attachmentsList) {
  const files = [], other = [];
  for (const att of attachmentsList || []) {
    const filePath = att.filePath || att.fileName;
    const name = att.fileName || att.title || filePath;
    const ext = path.extname(att.fileName || filePath || "").toLowerCase();
    const fullPath = resolveAttachmentPath(filePath);
    if (fullPath && PDF_MERGEABLE.includes(ext)) files.push({ ext, fullPath, name });
    else other.push(name);
  }
  const dispatched = await Attachment.findAll({
    where: { entityType: "letter_dispatch", entityId: letter.id },
    order: [["createdAt", "ASC"]],
  }).catch(() => []);
  for (const a of dispatched) {
    const ext = path.extname(a.fileName || a.storedName || "").toLowerCase();
    const fullPath = path.join(ATTACHMENTS_DIR, path.basename(a.storedName));
    if (PDF_MERGEABLE.includes(ext) && fs.existsSync(fullPath)) files.push({ ext, fullPath, name: a.fileName });
    else other.push(a.fileName);
  }
  return { files, other };
}

/**
 * Append files (from letterPdfFiles) after the letter pages, directly — no
 * cover or separator pages:
 *   • PDF       → all its pages, as they are
 *   • JPG / PNG → one A4 page each, image fitted & centred
 * A broken/encrypted file is skipped instead of failing the download.
 */
async function appendFilesToPdf(letterPdf, files) {
  if (!files.length) return letterPdf;
  // @cantoo/pdf-lib (pdf-lib fork) can DECRYPT: many PDFs are "protected"
  // (owner password, no open password). Plain pdf-lib copies their still-
  // encrypted content → the merged pages came out blank.
  const { PDFDocument: PDFLibDoc } = require("@cantoo/pdf-lib");
  const merged = await PDFLibDoc.load(letterPdf);
  const A4 = [595.28, 841.89], MARGIN = 36;
  for (const f of files) {
    try {
      const bytes = fs.readFileSync(f.fullPath);
      if (f.ext === ".pdf") {
        const src = await PDFLibDoc.load(bytes, { password: "" });
        if (src.isEncrypted) throw new Error("PDF needs a password to open");
        (await merged.copyPages(src, src.getPageIndices())).forEach((pg) => merged.addPage(pg));
      } else {
        const img = f.ext === ".png" ? await merged.embedPng(bytes) : await merged.embedJpg(bytes);
        const page = merged.addPage(A4);
        const { width, height } = img.scaleToFit(A4[0] - 2 * MARGIN, A4[1] - 2 * MARGIN);
        page.drawImage(img, { x: (A4[0] - width) / 2, y: (A4[1] - height) / 2, width, height });
      }
    } catch (err) {
      console.error(`Letter PDF: attachment ${f.name} skipped —`, err.message);
    }
  }
  return Buffer.from(await merged.save());
}

function resolveAttachmentPath(filePath) {
  if (!filePath) return null;
  let fullPath = path.join(LETTERS_DIR, filePath);
  if (fs.existsSync(fullPath)) return fullPath;
  fullPath = path.join(DOCUMENTS_DIR, filePath);
  if (fs.existsSync(fullPath)) return fullPath;
  fullPath = path.join(MEDIA_DIR, filePath);
  if (fs.existsSync(fullPath)) return fullPath;
  fullPath = path.join(UPLOADS_ROOT, filePath);
  if (fs.existsSync(fullPath)) return fullPath;
  return null;
}

// Media-library pickers (logo, watermark image, ...) save the field as a
// FULL absolute URL (SERVER_ORIGIN + "/uploads/media/xxx.jpg"), not a bare
// relative path — strip the origin before handing it to
// resolveAttachmentPath(), which looks the file up by its relative path
// under uploads/. Also copes with an already-relative value.
function resolveMediaFilePath(urlOrPath) {
  if (!urlOrPath) return null;
  const relative = String(urlOrPath).replace(/^https?:\/\/[^/]+/i, "");
  return resolveAttachmentPath(relative.replace(/^\//, ""));
}

// PDFKit counterpart of buildWatermarkHtml() — same text/image × single/
// repeat logic, drawn on the CURRENT page. Rotates the whole coordinate
// system once around the page centre, then either draws one instance
// there (single) or a grid of instances across an oversized virtual
// canvas so rotated corners still stay covered (repeat).
function drawPdfWatermark(doc, branding) {
  const isImage = branding.watermarkType === "image" && branding.watermarkImage;
  if (!isImage && !branding.watermarkText) return;

  let imagePath = null;
  if (isImage) {
    imagePath = resolveMediaFilePath(branding.watermarkImage);
    if (!imagePath) return; // file missing on disk — skip rather than throw
  }

  const pageWidth = doc.page.width;
  const pageHeight = doc.page.height;

  doc.save();
  doc.opacity(branding.watermarkOpacity);
  doc.rotate(branding.watermarkRotation, { origin: [pageWidth / 2, pageHeight / 2] });

  const drawOne = (cx, cy) => {
    if (isImage) {
      const size = branding.watermarkImageSize;
      try {
        doc.image(imagePath, cx - size / 2, cy - size / 2, { width: size });
      } catch (e) {
        // corrupt/unsupported image — skip silently, text/rest of page is unaffected
      }
    } else {
      doc.font(branding.pdfFont.pdfBold).fontSize(branding.watermarkFontSize).fillColor(branding.watermarkColor);
      const w = doc.widthOfString(branding.watermarkText);
      doc.text(branding.watermarkText, cx - w / 2, cy - branding.watermarkFontSize / 2, { lineBreak: false });
    }
  };

  if (branding.watermarkRepeat) {
    const unit = isImage ? branding.watermarkImageSize : branding.watermarkFontSize;
    const step = unit * 2.4;
    for (let y = -pageHeight * 0.5; y < pageHeight * 1.5; y += step) {
      for (let x = -pageWidth * 0.5; x < pageWidth * 1.5; x += step) {
        drawOne(x, y);
      }
    }
  } else {
    drawOne(pageWidth / 2, pageHeight / 2);
  }

  doc.restore();
}


async function processLetterAttachments(reqFiles, reqFile, bodyAttachments, projectId, userId) {
  const finalAttachments = [];
  const seen = new Set();

  // 1. Process uploaded physical file(s) -> save each to Document Library (project_documents_v2)
  const filesToProcess = [];
  if (Array.isArray(reqFiles) && reqFiles.length > 0) {
    filesToProcess.push(...reqFiles);
  } else if (reqFile) {
    filesToProcess.push(reqFile);
  }

  for (const f of filesToProcess) {
    const srcPath = f.path;
    const targetPath = path.join(DOCUMENTS_DIR, f.filename);
    if (fs.existsSync(srcPath) && !fs.existsSync(targetPath)) {
      try { fs.copyFileSync(srcPath, targetPath); } catch (e) {}
    }

    const newDoc = await Document.create({
      projectId: projectId || null,
      category: "Correspondence",
      title: f.originalname,
      fileName: f.originalname,
      filePath: f.filename,
      fileSize: f.size,
      mimeType: f.mimetype,
      uploadedById: userId || null,
      status: "Completed",
      version: "1.0",
    });

    const entry = {
      documentId: newDoc.id,
      fileName: newDoc.fileName,
      filePath: newDoc.filePath,
      title: newDoc.title,
    };
    seen.add(newDoc.id);
    if (f.filename) seen.add(f.filename);
    finalAttachments.push(entry);
  }

  // 2. Process attachments passed in body (e.g. selected from gallery modal)
  let rawList = [];
  if (bodyAttachments) {
    try {
      rawList = typeof bodyAttachments === "string" ? JSON.parse(bodyAttachments) : bodyAttachments;
    } catch (e) {
      rawList = [];
    }
  }
  if (!Array.isArray(rawList)) rawList = [];

  const uploadedOriginalNames = filesToProcess.map(f => f.originalname);

  for (const item of rawList) {
    let docId = null;
    let fileName = null;
    let filePath = null;
    let title = null;

    if (typeof item === "string") {
      docId = item;
    } else if (item && typeof item === "object") {
      docId = item.documentId || item.id;
      fileName = item.fileName || item.title;
      filePath = item.filePath;
      title = item.title || item.fileName;
    }

    // Skip placeholder item if this item has no documentId and matches an uploaded file's original name
    if (!docId && (uploadedOriginalNames.includes(fileName) || uploadedOriginalNames.includes(filePath))) {
      continue;
    }

    if (docId && seen.has(docId)) continue;
    if (filePath && seen.has(filePath)) continue;

    if (docId) {
      const dbDoc = await Document.findByPk(docId);
      if (dbDoc) {
        fileName = dbDoc.fileName;
        filePath = dbDoc.filePath;
        title = dbDoc.title;
        docId = dbDoc.id;
      }
    } else if (filePath) {
      let dbDoc = await Document.findOne({ where: { filePath } });
      if (!dbDoc) {
        dbDoc = await Document.create({
          projectId: projectId || null,
          category: "Correspondence",
          title: fileName || filePath,
          fileName: fileName || filePath,
          filePath: filePath,
          uploadedById: userId || null,
          status: "Completed",
          version: "1.0",
        });
      }
      docId = dbDoc.id;
      fileName = dbDoc.fileName;
      filePath = dbDoc.filePath;
      title = dbDoc.title;
    }

    const key = docId || filePath || fileName;
    if (key && !seen.has(key)) {
      seen.add(key);
      if (docId) seen.add(docId);
      if (filePath) seen.add(filePath);
      finalAttachments.push({
        documentId: docId || null,
        fileName: fileName || "",
        filePath: filePath || "",
        title: title || fileName || "",
      });
    }
  }

  return finalAttachments;
}

const USER_INCLUDES = [
  { model: User, as: "createdBy", attributes: ["id", "firstName", "lastName"] },
  { model: User, as: "approvedBy", attributes: ["id", "firstName", "lastName", "signatureImage"] },
  { model: User, as: "sentBy", attributes: ["id", "firstName", "lastName"] },
  { model: User, as: "sender", attributes: ["id", "firstName", "lastName", "email", "jobTitle", "department", "signatureImage"] },
  { model: Stakeholder, as: "recipient", attributes: ["id", "name", "organization", "jobTitle", "email", "phone"] },
  { model: Project, as: "project", attributes: ["id", "name", "projectCode"] },
  { model: User, as: "forwardedTo", attributes: ["id", "firstName", "lastName", "email"] },
  { model: User, as: "forwardedBy", attributes: ["id", "firstName", "lastName"] },
];

// Extra includes only needed on the single-letter detail view (list views skip these for speed)
const DETAIL_INCLUDES = [
  ...USER_INCLUDES,
  {
    model: LetterComment,
    as: "comments",
    include: [{ model: User, as: "user", attributes: ["id", "firstName", "lastName"] }],
    separate: true,
    order: [["createdAt", "ASC"]],
  },
];

const generateLetterNo = async (projectId) => {
  if (projectId) {
    const project = await Project.findByPk(projectId);
    const prefix = project && project.projectCode ? project.projectCode : "PRJ";
    const count = await OfficialLetter.count({ where: { projectId } });
    const sequence = String(count + 1).padStart(3, "0");
    return `${prefix}/LTR/${sequence}`;
  } else {
    const year = new Date().getFullYear();
    const count = await OfficialLetter.count({ where: { projectId: null } });
    return `LTR-${year}-${String(count + 1).padStart(4, "0")}`;
  }
};

// GET /api/letters/next-reference?projectId=xxx
// Read-only preview of the reference number generateLetterNo() would hand
// out next — for someone about to draft a letter OUTSIDE the system (e.g.
// in Word) who needs to know which number is safe to write on it by hand.
// It's advisory only: if another letter gets created in the meantime, this
// exact number gets consumed first — the actual duplicate-proofing happens
// in createLetter's uniqueness check below when that letter is registered.
exports.peekNextLetterNo = async (req, res, next) => {
  try {
    const projectId = req.query.projectId || null;
    const letterNo = await generateLetterNo(projectId);
    return successResponse(res, { letterNo }, "Next reference number");
  } catch (err) {
    next(err);
  }
};

// ══════════════════════════════════════════════════════════════
// LIST / CRUD
// ══════════════════════════════════════════════════════════════

// GET /api/letters  (jumla, si za project moja)
// GET /api/projects/:projectId/letters
exports.listLetters = async (req, res, next) => {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const { status, type, priority, search, projectId: queryProjectId, clientId } = req.query;
    const { projectId } = req.params;

    const where = {};
    
    const targetProjectId = projectId || queryProjectId;
    if (targetProjectId) {
      where.projectId = targetProjectId;
    } else if (clientId) {
      const projects = await Project.findAll({ where: { clientId }, attributes: ["id"] });
      const projectIds = projects.map(p => p.id);
      where.projectId = { [Op.in]: projectIds };
    }

    if (status) {
      const statusMap = {
        draft: "Draft",
        pending_approval: "Pending Approval",
        approved: "Approved",
        sent: "Sent",
        archived: "Archived"
      };
      where.status = statusMap[status.toLowerCase()] || status;
    }

    if (type) where.type = type;
    if (priority) where.priority = priority;

    if (search) {
      where[Op.or] = [
        { subject: { [Op.like]: `%${search}%` } },
        { recipientName: { [Op.like]: `%${search}%` } },
        { letterNo: { [Op.like]: `%${search}%` } },
      ];
    }

    // only letters I wrote, signed, sent, was forwarded / commented on, or that
    // wait for my step; finished (Sent/Archived) letters for letter:view holders
    const ctx = await workflowContext(req, targetProjectId || null);
    applyRelevance(where, "letter", ctx);
    const { count, rows } = await OfficialLetter.findAndCountAll({
      where,
      include: USER_INCLUDES,
      order: [["createdAt", "DESC"]],
      limit,
      offset,
    });

    return paginatedResponse(res, withViewTokens(await withActions("letter", rows, ctx), req.userId), count, page, limit);
  } catch (err) {
    next(err);
  }
};

const formatLetterResponse = async (letter) => {
  if (!letter) return null;
  const letterData = letter.toJSON();
  let attachments = letterData.attachments || [];
  if (typeof attachments === "string") {
    try { attachments = JSON.parse(attachments); } catch(e) { attachments = []; }
  }
  if (!Array.isArray(attachments)) attachments = [];

  if (letterData.attachmentFileName || letterData.attachmentFilePath) {
    const legacyItem = {
      fileName: letterData.attachmentFileName,
      filePath: letterData.attachmentFilePath || letterData.attachmentFileName,
      title: letterData.attachmentFileName,
    };
    const exists = attachments.some(a => 
      (a.filePath && (a.filePath === legacyItem.filePath || a.filePath === legacyItem.fileName)) ||
      (a.fileName && (a.fileName === legacyItem.fileName || a.fileName === legacyItem.filePath)) ||
      (a.title && (a.title === legacyItem.fileName || a.title === legacyItem.filePath))
    );
    if (!exists && (legacyItem.fileName || legacyItem.filePath)) {
      attachments.unshift(legacyItem);
    }
  }

  const uniqueAttachments = [];
  const seenKeys = new Set();
  for (const att of attachments) {
    const docId = att.documentId || att.id;
    const name = att.fileName || att.title;
    const path = att.filePath;

    const key = docId || path || name;
    const nameKey = name ? name.trim().toLowerCase() : null;

    if (key && !seenKeys.has(key) && (!nameKey || !seenKeys.has(nameKey))) {
      seenKeys.add(key);
      if (nameKey) seenKeys.add(nameKey);
      if (docId) seenKeys.add(docId);
      if (path) seenKeys.add(path);
      uniqueAttachments.push(att);
    }
  }

  letterData.attachments = uniqueAttachments;
  
  let ccRecipients = [];
  let rawCc = letter.ccList || [];
  if (typeof rawCc === "string") {
    try {
      rawCc = JSON.parse(rawCc);
    } catch (e) {
      rawCc = [];
    }
  }
  if (!Array.isArray(rawCc)) rawCc = [];

  if (rawCc.length) {
    const ids = [];
    const manual = [];
    rawCc.forEach(item => {
      if (typeof item === "string") ids.push(item);
      else if (item && typeof item === "object") {
        if (item.id) ids.push(item.id);
        else manual.push(item);
      }
    });
    if (ids.length) {
      const dbStakeholders = await Stakeholder.findAll({ where: { id: ids } });
      ccRecipients = [
        ...dbStakeholders.map(s => ({
          id: s.id,
          name: s.name,
          title: s.jobTitle,
          email: s.email,
          organization: s.organization
        })),
        ...manual
      ];
    } else {
      ccRecipients = manual;
    }
  }
  letterData.ccRecipients = ccRecipients;

  // Names for follow-up / dispatch actors
  const ids = [letterData.actionTakenById, letterData.dispatchRecordedById].filter(Boolean);
  if (ids.length) {
    const users = await User.findAll({ where: { id: ids }, attributes: ["id", "firstName", "lastName"] });
    const nameOf = (id) => {
      const u = users.find((x) => x.id === id);
      return u ? `${u.firstName || ""} ${u.lastName || ""}`.trim() : null;
    };
    letterData.actionTakenByName = nameOf(letterData.actionTakenById);
    letterData.dispatchRecordedByName = nameOf(letterData.dispatchRecordedById);
  }
  // Days past the due date while follow-up is still pending (for badges)
  if (letterData.followUpStatus === "pending" && letterData.dueDate) {
    const days = Math.floor((Date.now() - new Date(letterData.dueDate + "T23:59:59").getTime()) / 86400000) + 1;
    letterData.overdueDays = days > 0 ? days : 0;
  }
  return letterData;
};

/**
 * Keeps the follow-up fields consistent when priority / due date change:
 * only urgent letters have a due date; a new due date restarts the alerts.
 */
function applyFollowUpRules(letter, updateData) {
  const priority = updateData.priority || letter.priority;
  if (priority !== "urgent") {
    updateData.dueDate = null;
    if (letter.followUpStatus === "pending") updateData.followUpStatus = "none";
    return;
  }
  if (updateData.dueDate === "" || updateData.dueDate === "null") updateData.dueDate = null;
  const due = updateData.dueDate !== undefined ? updateData.dueDate : letter.dueDate;
  if (!due) {
    if (letter.followUpStatus === "pending") updateData.followUpStatus = "none";
    return;
  }
  if (updateData.dueDate !== undefined && updateData.dueDate !== letter.dueDate) {
    updateData.followUpAlertedAt = null; // new deadline → alert again when it passes
  }
  if (letter.followUpStatus !== "done") updateData.followUpStatus = "pending";
}

// PUT /api/letters/:letterId/follow-up  { dueDate }  — set / extend the due date (any status, incl. Sent)
exports.setFollowUp = async (req, res, next) => {
  try {
    const letter = await OfficialLetter.findByPk(req.params.letterId);
    if (!letter) return errorResponse(res, "Letter not found", 404);
    const dueDate = req.body.dueDate || null;
    const updateData = { dueDate };
    if (dueDate && letter.priority !== "urgent") updateData.priority = "urgent";
    applyFollowUpRules(letter, updateData);
    await letter.update(updateData);
    await LetterComment.create({
      letterId: letter.id,
      userId: req.userId,
      type: "note",
      comment: dueDate ? `Follow-up due date set to ${dueDate}.` : "Follow-up due date removed.",
    });
    const full = await OfficialLetter.findByPk(letter.id, { include: USER_INCLUDES });
    return successResponse(res, { letter: await formatLetterResponse(full) }, "Follow-up updated");
  } catch (err) {
    next(err);
  }
};

// POST /api/letters/:letterId/action-taken  { note }  — stops the follow-up alerts
exports.markActionTaken = async (req, res, next) => {
  try {
    const letter = await OfficialLetter.findByPk(req.params.letterId);
    if (!letter) return errorResponse(res, "Letter not found", 404);
    const note = String(req.body.note || "").trim();
    if (!note) return errorResponse(res, "Describe the action taken (e.g. IPC paid on …, reply received …)", 400);
    await letter.update({ followUpStatus: "done", actionTakenAt: new Date(), actionTakenById: req.userId, actionNote: note });
    await LetterComment.create({ letterId: letter.id, userId: req.userId, type: "note", comment: `Action taken: ${note}` });
    await require("../services/letterFollowUp").closeFollowUpEvent(letter, req.userId, note);
    const full = await OfficialLetter.findByPk(letter.id, { include: USER_INCLUDES });
    return successResponse(res, { letter: await formatLetterResponse(full) }, "Action recorded — follow-up closed");
  } catch (err) {
    next(err);
  }
};

// POST /api/letters/:letterId/reopen-follow-up — action turned out not to be enough
exports.reopenFollowUp = async (req, res, next) => {
  try {
    const letter = await OfficialLetter.findByPk(req.params.letterId);
    if (!letter) return errorResponse(res, "Letter not found", 404);
    if (!letter.dueDate) return errorResponse(res, "Set a due date first", 400);
    await letter.update({ followUpStatus: "pending", actionTakenAt: null, actionTakenById: null, actionNote: null, followUpAlertedAt: null });
    await LetterComment.create({ letterId: letter.id, userId: req.userId, type: "note", comment: `Follow-up reopened${req.body.reason ? `: ${req.body.reason}` : ""}.` });
    const full = await OfficialLetter.findByPk(letter.id, { include: USER_INCLUDES });
    return successResponse(res, { letter: await formatLetterResponse(full) }, "Follow-up reopened");
  } catch (err) {
    next(err);
  }
};

// PUT /api/letters/:letterId/dispatch  { dispatchedAt, dispatchMethod, dispatchReceivedBy, dispatchNote }
// Recorded after the letter has left the office; the dispatched copy is uploaded as
// an attachment (entityType "letter_dispatch").
exports.recordDispatch = async (req, res, next) => {
  try {
    const letter = await OfficialLetter.findByPk(req.params.letterId);
    if (!letter) return errorResponse(res, "Letter not found", 404);
    const { dispatchedAt, dispatchMethod, dispatchReceivedBy, dispatchNote } = req.body || {};
    await letter.update({
      dispatchedAt: dispatchedAt || null,
      dispatchMethod: dispatchMethod || null,
      dispatchReceivedBy: dispatchReceivedBy || null,
      dispatchNote: dispatchNote || null,
      dispatchRecordedById: req.userId,
    });
    if (dispatchedAt) {
      await LetterComment.create({
        letterId: letter.id,
        userId: req.userId,
        type: "note",
        comment: `Dispatched ${dispatchedAt}${dispatchMethod ? ` by ${dispatchMethod}` : ""}${dispatchReceivedBy ? `, received by ${dispatchReceivedBy}` : ""}.`,
      });
    }
    const full = await OfficialLetter.findByPk(letter.id, { include: USER_INCLUDES });
    return successResponse(res, { letter: await formatLetterResponse(full) }, "Dispatch details saved");
  } catch (err) {
    next(err);
  }
};

// GET /api/letters/:letterId
exports.getLetter = async (req, res, next) => {
  try {
    const letter = await OfficialLetter.findByPk(req.params.letterId, { include: DETAIL_INCLUDES });
    if (!letter) return errorResponse(res, "Letter not found", 404);
    const letterData = await formatLetterResponse(letter);
    const ctx = req.workflowCtx || (await workflowContext(req, letter.projectId));
    letterData.myActions = allowedActions("letter", letter, ctx);
    letterData.viewToken = signLetterViewToken(req.userId, letter.id); // for the preview <iframe> / attachment links
    return successResponse(res, { letter: letterData });
  } catch (err) {
    next(err);
  }
};

// POST /api/letters  or /api/projects/:projectId/letters  (multipart/form-data, field "attachment" hiari)
exports.createLetter = async (req, res, next) => {
  try {
    const { projectId: queryProjectId } = req.params;
    const {
      projectId: bodyProjectId,
      subject, subTitle, body, type, letterDate, priority,
      senderId, senderName: bSenderName, senderPosition: bSenderPosition, senderOrganization: bSenderOrganization, senderEmail: bSenderEmail,
      recipientId, recipientName: bRecipientName, recipientPosition: bRecipientPosition, recipientOrganization: bRecipientOrganization, recipientEmail: bRecipientEmail,
      fromName, fromTitle, fromOrg, fromEmail,
      toName, toTitle, toOrg, toEmail,
      ccList: bodyCcList, ccRecipients,
    } = req.body;
    // The Compose form's FormData always sends this under "ccRecipients"
    // (see letter-form.component.ts onSave()) — reading only "ccList" here
    // silently dropped every CC recipient added while composing a NEW
    // letter (they'd still show correctly after an edit/update, since
    // updateLetter already reads "ccRecipients").
    const ccList = ccRecipients ?? bodyCcList;

    const projectId = queryProjectId || bodyProjectId || null;
    const senderName = bSenderName || fromName;
    const senderPosition = bSenderPosition || fromTitle;
    const senderOrganization = bSenderOrganization || fromOrg;
    const senderEmail = bSenderEmail || fromEmail;

    const recipientName = bRecipientName || toName;
    const recipientPosition = bRecipientPosition || toTitle;
    const recipientOrganization = bRecipientOrganization || toOrg;
    const recipientEmail = bRecipientEmail || toEmail;

    if (!subject) return errorResponse(res, "Subject is required", 400);
    // Body is normally required — UNLESS this letter was already written
    // outside the system (e.g. in Word) and is being registered here with
    // its file as the attachment; the frontend marks that case by sending
    // `writtenExternally=true`, and requires an attachment itself in that
    // case (checked below) so there's always real content backing the record.
    const writtenExternally = req.body.writtenExternally === "true" || req.body.writtenExternally === true;
    if (!body && !writtenExternally) return errorResponse(res, "Body is required", 400);
    if (!recipientId && !recipientName) return errorResponse(res, "Recipient name or ID is required", 400);

    // ccList inaweza kuja kama JSON string (multipart/form-data haitumii JSON moja kwa moja)
    let parsedCc = [];
    if (ccList) {
      try {
        parsedCc = typeof ccList === "string" ? JSON.parse(ccList) : ccList;
      } catch (e) {
        parsedCc = [];
      }
    }

    const attachmentsList = await processLetterAttachments(req.files, req.file, req.body.attachments, projectId, req.userId);

    if (writtenExternally && attachmentsList.length === 0) {
      return errorResponse(res, "Please attach the letter file — it was marked as written outside the system", 400);
    }

    // A manually-supplied reference number (an incoming letter's own
    // number, or one already handwritten/typed on a letter drafted outside
    // the system) is honored as-is, as long as it isn't already in use —
    // this is the actual duplicate guard (see peekNextLetterNo above for
    // the advisory "what number should I use" preview). Only when nothing
    // was supplied do we fall back to the auto-generated sequence.
    let letterNo = req.body.letterNo || req.body.referenceNo;
    if (letterNo) {
      const duplicate = await OfficialLetter.findOne({ where: { letterNo } });
      if (duplicate) {
        return errorResponse(res, `Reference number "${letterNo}" is already used by another letter`, 409);
      }
    } else {
      letterNo = await generateLetterNo(projectId);
    }

    // Urgent letters carry a due date for follow-up
    const isUrgent = (priority || "normal") === "urgent";
    const dueDate = isUrgent && req.body.dueDate ? req.body.dueDate : null;

    const letter = await OfficialLetter.create({
      projectId: projectId || null,
      type: type || "outgoing",
      letterDate: letterDate || new Date(),
      priority: priority || "normal",
      dueDate,
      followUpStatus: dueDate ? "pending" : "none",
      senderId: senderId || req.userId || null,
      recipientId: recipientId || null,
      letterNo,
      subject,
      subTitle: subTitle || null,
      body,
      senderName, senderPosition, senderOrganization, senderEmail,
      recipientName, recipientPosition, recipientOrganization, recipientEmail,
      ccList: parsedCc,
      attachmentFileName: attachmentsList.length ? attachmentsList[0].fileName : null,
      attachmentFilePath: attachmentsList.length ? attachmentsList[0].filePath : null,
      attachments: attachmentsList,
      status: "Draft",
      createdById: req.userId,
    });

    const full = await OfficialLetter.findByPk(letter.id, { include: USER_INCLUDES });
    const letterData = await formatLetterResponse(full);

    // A letter written outside the system (e.g. in Word) and uploaded here
    // as a hard copy still has to be registered, printed and filed by the
    // secretary — notify everyone who can dispatch letters (letter:send) so
    // they can open it, download it and print it. Best-effort: never blocks
    // the create.
    if (writtenExternally) {
      notifyUsersWithPermission(
        "letter:send",
        {
          type: "letter_uploaded",
          title: "Hard-copy letter uploaded",
          message: `"${subject}" (${letterNo}) was written outside the system and needs to be registered and printed.`,
          link: `/letters/${letter.id}`,
          entityType: "letter",
          entityId: letter.id,
          createdById: req.userId,
        },
        { excludeUserId: req.userId },
      ).catch(() => {});
    }

    return successResponse(res, { letter: letterData }, "Letter created", 201);
  } catch (err) {
    if (req.file) fs.unlink(req.file.path, () => {});
    next(err);
  }
};

// PUT /api/letters/:letterId  (metadata pekee — JSON body, si faili)
exports.updateLetter = async (req, res, next) => {
  try {
    const letter = await OfficialLetter.findByPk(req.params.letterId);
    if (!letter) return errorResponse(res, "Letter not found", 404);
    if (["Sent", "Archived"].includes(letter.status))
      return errorResponse(res, "Cannot edit a letter that has already been sent/archived", 400);

    // Editing a letter that was already Approved or forwarded for
    // signature changes its content — any existing signature/approval no
    // longer validly applies to the new text, so it goes back to Draft and
    // has to be re-approved/re-signed rather than silently keeping a
    // signature that was actually given for different wording (e.g. after
    // a reviewer's comment asks for a change).
    const wasSignedOrPending = ["Approved", "Pending Signature"].includes(letter.status);

    const updateData = { ...req.body };
    if (wasSignedOrPending) {
      updateData.status = "Draft";
      updateData.approvedById = null;
      updateData.approvedAt = null;
      updateData.forwardedToId = null;
      updateData.forwardedById = null;
      updateData.forwardedAt = null;
    }
    if (req.body.fromName) updateData.senderName = req.body.fromName;
    if (req.body.fromTitle) updateData.senderPosition = req.body.fromTitle;
    if (req.body.fromOrg) updateData.senderOrganization = req.body.fromOrg;
    if (req.body.fromEmail) updateData.senderEmail = req.body.fromEmail;

    if (req.body.toName) updateData.recipientName = req.body.toName;
    if (req.body.toTitle) updateData.recipientPosition = req.body.toTitle;
    if (req.body.toOrg) updateData.recipientOrganization = req.body.toOrg;
    if (req.body.toEmail) updateData.recipientEmail = req.body.toEmail;

    // The sidebar Compose form sends CC under "ccRecipients"; the
    // project-tab Letters compose form (tabs/letters/letters.component.ts)
    // sends it under "ccList" instead — accept either key so editing a
    // letter from either screen actually saves its CC list.
    const rawUpdateCc = req.body.ccRecipients ?? req.body.ccList;
    if (rawUpdateCc) {
      try {
        updateData.ccList = typeof rawUpdateCc === "string" ? JSON.parse(rawUpdateCc) : rawUpdateCc;
      } catch (e) {}
    }

    if (req.body.attachments || req.files || req.file) {
      const attachmentsList = await processLetterAttachments(req.files, req.file, req.body.attachments, letter.projectId, req.userId);
      updateData.attachments = attachmentsList;
      if (attachmentsList.length > 0) {
        updateData.attachmentFileName = attachmentsList[0].fileName;
        updateData.attachmentFilePath = attachmentsList[0].filePath;
      } else {
        updateData.attachmentFileName = null;
        updateData.attachmentFilePath = null;
      }
    }

    applyFollowUpRules(letter, updateData);

    await letter.update(updateData);
    const full = await OfficialLetter.findByPk(letter.id, { include: USER_INCLUDES });
    const letterData = await formatLetterResponse(full);
    return successResponse(res, { letter: letterData }, "Letter updated");
  } catch (err) {
    next(err);
  }
};

// POST /api/letters/:letterId/attachment  (badilisha/ongeza attachment, multipart/form-data)
exports.updateAttachment = async (req, res, next) => {
  try {
    const letter = await OfficialLetter.findByPk(req.params.letterId);
    if (!letter) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return errorResponse(res, "Letter not found", 404);
    }
    if (letter.status === "Sent") {
      if (req.file) fs.unlink(req.file.path, () => {});
      return errorResponse(res, "Cannot edit a letter that has already been sent", 400);
    }
    if (!req.file && !req.files) return errorResponse(res, "File is required", 400);

    const attachmentsList = await processLetterAttachments(req.files, req.file, req.body.attachments || letter.attachments, letter.projectId, req.userId);

    await letter.update({
      attachments: attachmentsList,
      attachmentFileName: attachmentsList.length ? attachmentsList[0].fileName : req.file?.originalname,
      attachmentFilePath: attachmentsList.length ? attachmentsList[0].filePath : req.file?.filename,
    });

    const full = await OfficialLetter.findByPk(letter.id, { include: USER_INCLUDES });
    const letterData = await formatLetterResponse(full);
    return successResponse(res, { letter: letterData }, "Attachment updated");
  } catch (err) {
    if (req.file) fs.unlink(req.file.path, () => {});
    next(err);
  }
};

// DELETE /api/letters/:letterId
exports.deleteLetter = async (req, res, next) => {
  try {
    const letter = await OfficialLetter.findByPk(req.params.letterId);
    if (!letter) return errorResponse(res, "Letter not found", 404);
    if (letter.status === "Sent")
      return errorResponse(res, "Cannot delete a letter that has already been sent", 400);

    if (letter.attachmentFilePath) {
      const filePath = path.join(LETTERS_DIR, letter.attachmentFilePath);
      if (fs.existsSync(filePath)) fs.unlink(filePath, () => {});
    }

    await letter.destroy();
    return successResponse(res, null, "Letter deleted");
  } catch (err) {
    next(err);
  }
};

// ══════════════════════════════════════════════════════════════
// WORKFLOW
// ══════════════════════════════════════════════════════════════

// POST /api/letters/:letterId/submit
exports.submitLetter = async (req, res, next) => {
  try {
    const letter = await OfficialLetter.findByPk(req.params.letterId);
    if (!letter) return errorResponse(res, "Letter not found", 404);
    if (letter.status !== "Draft") return errorResponse(res, "Only draft letters can be submitted", 400);

    await letter.update({ status: "Pending Approval" });

    // tell whoever must sign it (the named sender for a letter written on his
    // behalf, otherwise everyone who can sign letters) — best-effort
    notifySigners(letter, {
      type: "letter_pending_approval",
      title: "Letter waiting for approval",
      message: `"${letter.subject}" (${letter.letterNo || "no ref"}) was submitted and is waiting for a signature.`,
    }, req.userId).catch(() => {});

    return successResponse(res, { letter }, "Letter submitted for approval");
  } catch (err) {
    next(err);
  }
};

// POST /api/letters/:letterId/approve  (alias: /sign — signs the letter directly, either
// by the original creator/authorized signer, or by whoever it was forwarded to)
exports.approveLetter = async (req, res, next) => {
  try {
    const letter = await OfficialLetter.findByPk(req.params.letterId);
    if (!letter) return errorResponse(res, "Letter not found", 404);
    if (!["Pending Approval", "Pending Signature"].includes(letter.status))
      return errorResponse(res, "Only letters pending approval or signature can be signed", 400);

    const { note } = req.body;
    const oldValues = { status: letter.status };

    await letter.update({
      status: "Approved",
      approvedById: req.userId,
      approvedAt: new Date(),
    });

    if (note && note.trim()) {
      await LetterComment.create({ letterId: letter.id, userId: req.userId, type: "sign", comment: note.trim() });
    }

    // the writer learns his letter is signed and can now be sent
    if (letter.createdById && letter.createdById !== req.userId) {
      const signer = await User.findByPk(req.userId, { attributes: ["firstName", "lastName"] });
      createNotification({
        userId: letter.createdById,
        type: "letter_signed",
        title: "Your letter was signed",
        message: `"${letter.subject}" (${letter.letterNo || "no ref"}) was signed by ${signer ? `${signer.firstName} ${signer.lastName}` : "an approver"}${note && note.trim() ? ` — "${note.trim()}"` : ""}.`,
        link: `/letters/${letter.id}`,
        entityType: "letter",
        entityId: letter.id,
        createdById: req.userId,
      }).catch(() => {});
    }

    await audit({
      userId: req.userId,
      action: "sign",
      resource: "letter",
      resourceId: letter.id,
      oldValues,
      newValues: { status: "Approved" },
      req,
      projectId: letter.projectId,
    });

    return successResponse(res, { letter }, "Letter signed successfully");
  } catch (err) {
    next(err);
  }
};

// Can this user sign this letter? (letter:approve in the letter's project scope;
// admins always — the permission resolver grants them every workflow permission)
async function canSignLetter(userId, letter) {
  // written "Signing As" someone → only that person may sign it
  if (isDelegatedLetter(letter)) return String(letter.senderId) === String(userId);
  const perms = await resolveUserPermissions(userId, letter.projectId || null);
  return perms.has("letter:approve");
}

/** In-app notification to every active user who can sign this letter (except `excludeUserId`) */
async function notifySigners(letter, payload, excludeUserId) {
  const users = await User.findAll({ where: { isActive: true }, attributes: ["id"] });
  for (const u of users) {
    if (u.id === excludeUserId) continue;
    if (await canSignLetter(u.id, letter)) {
      await createNotification({ ...payload, userId: u.id, link: `/letters/${letter.id}`, entityType: "letter", entityId: letter.id, createdById: excludeUserId });
    }
  }
}

// GET /api/letters/:letterId/signers — the people this letter can be forwarded to:
// active users allowed to sign it (not the current user)
exports.listSigners = async (req, res, next) => {
  try {
    const letter = req.workflowDoc || (await OfficialLetter.findByPk(req.params.letterId));
    if (!letter) return errorResponse(res, "Letter not found", 404);
    const users = await User.findAll({
      where: { isActive: true },
      attributes: ["id", "firstName", "lastName", "jobTitle", "email"],
      order: [["firstName", "ASC"], ["lastName", "ASC"]],
    });
    const signers = [];
    const hidden = await require("../utils/systemAdmin").hiddenUserIds(req.userId);
    for (const u of users) {
      if (u.id === req.userId || hidden.includes(u.id)) continue;
      if (await canSignLetter(u.id, letter)) signers.push(u);
    }
    return successResponse(res, { signers });
  } catch (err) {
    next(err);
  }
};

// POST /api/letters/:letterId/forward  — hand the letter to another user to review & sign
// body: { userId, note }
exports.forwardLetter = async (req, res, next) => {
  try {
    const letter = await OfficialLetter.findByPk(req.params.letterId);
    if (!letter) return errorResponse(res, "Letter not found", 404);
    if (!["Draft", "Pending Approval", "Pending Signature"].includes(letter.status))
      return errorResponse(res, "This letter can no longer be forwarded for signature", 400);

    const { userId, note } = req.body;
    if (!userId) return errorResponse(res, "Please choose who to forward this letter to", 400);

    const signer = await User.findByPk(userId);
    if (!signer || !signer.isActive) return errorResponse(res, "Selected user was not found", 404);
    if (signer.id === req.userId) return errorResponse(res, "Choose someone else — you cannot forward a letter to yourself", 400);
    // forwarding to someone without the right to sign would leave the letter stuck
    if (!(await canSignLetter(signer.id, letter)))
      return errorResponse(res, `${signer.firstName} ${signer.lastName} is not allowed to sign letters — choose someone with signing rights`, 400);

    await letter.update({
      status: "Pending Signature",
      forwardedToId: userId,
      forwardedById: req.userId,
      forwardedAt: new Date(),
    });

    await LetterComment.create({
      letterId: letter.id,
      userId: req.userId,
      type: "forward",
      comment: (note && note.trim()) || `Forwarded to ${signer.firstName} ${signer.lastName} for review & signature.`,
    });

    await audit({
      userId: req.userId,
      action: "forward",
      resource: "letter",
      resourceId: letter.id,
      newValues: { forwardedToId: userId, status: "Pending Signature" },
      req,
      projectId: letter.projectId,
    });

    const forwarder = await User.findByPk(req.userId, { attributes: ["firstName", "lastName"] });
    createNotification({
      userId: signer.id,
      type: "letter_forwarded",
      title: "Letter waiting for your signature",
      message: `${forwarder ? `${forwarder.firstName} ${forwarder.lastName}` : "Someone"} forwarded "${letter.subject}" (${letter.letterNo || "no ref"}) to you for signature${note && note.trim() ? ` — "${note.trim()}"` : ""}.`,
      link: `/letters/${letter.id}`,
      entityType: "letter",
      entityId: letter.id,
      createdById: req.userId,
    }).catch(() => {});

    return successResponse(res, { letter }, `Letter forwarded to ${signer.firstName} ${signer.lastName} for signature`);
  } catch (err) {
    next(err);
  }
};

// POST /api/letters/:letterId/comments — add a standalone note (discussion, not tied to sign/forward)
exports.addLetterComment = async (req, res, next) => {
  try {
    const letter = await OfficialLetter.findByPk(req.params.letterId);
    if (!letter) return errorResponse(res, "Letter not found", 404);

    const { comment } = req.body;
    if (!comment || !comment.trim()) return errorResponse(res, "Comment text is required", 400);

    const created = await LetterComment.create({
      letterId: letter.id,
      userId: req.userId,
      type: "note",
      comment: comment.trim(),
    });
    const withUser = await LetterComment.findByPk(created.id, {
      include: [{ model: User, as: "user", attributes: ["id", "firstName", "lastName"] }],
    });

    return successResponse(res, { comment: withUser }, "Note added");
  } catch (err) {
    next(err);
  }
};

// POST /api/letters/:letterId/send
// Inatuma email HALISI kwa recipient + CC
exports.sendLetter = async (req, res, next) => {
  try {
    const letter = await OfficialLetter.findByPk(req.params.letterId, { include: USER_INCLUDES });
    if (!letter) return errorResponse(res, "Letter not found", 404);
    if (letter.status !== "Approved")
      return errorResponse(res, "Letter must be approved before sending", 400);

    const recipientEmail = letter.recipient ? letter.recipient.email : letter.recipientEmail;
    if (!recipientEmail)
      return errorResponse(res, "Recipient email is required to send", 400);

    let ccEmails = [];
    if (letter.ccList && letter.ccList.length) {
      if (typeof letter.ccList[0] === "string" || (typeof letter.ccList[0] === "object" && !letter.ccList[0].email)) {
        const stakeholders = await Stakeholder.findAll({
          where: { id: letter.ccList }
        });
        ccEmails = stakeholders.map((s) => s.email).filter(Boolean);
      } else {
        ccEmails = letter.ccList.map((c) => c.email).filter(Boolean);
      }
    }

    const html = await buildLetterHtml(letter);

    const letterData = await formatLetterResponse(letter);
    const attachments = [];
    const seenPaths = new Set();

    if (Array.isArray(letterData.attachments)) {
      for (const att of letterData.attachments) {
        const filePath = att.filePath || att.fileName;
        if (!filePath) continue;
        const fullPath = resolveAttachmentPath(filePath);
        if (fullPath && !seenPaths.has(fullPath)) {
          seenPaths.add(fullPath);
          attachments.push({
            filename: att.fileName || att.title || path.basename(fullPath),
            path: fullPath,
          });
        }
      }
    }

    try {
      const info = await sendLetterEmail({
        to: recipientEmail,
        cc: ccEmails,
        subject: `${letter.letterNo}: ${letter.subject}`,
        html,
        attachments,
      });

      await letter.update({
        status: "Sent",
        sentById: req.userId,
        sentAt: new Date(),
        emailMessageId: info.messageId,
        emailError: null,
      });

      return successResponse(
        res,
        { letter: letterData },
        `Letter sent to ${recipientEmail}${ccEmails.length ? ` (cc: ${ccEmails.join(", ")})` : ""}`,
      );
    } catch (emailErr) {
      await letter.update({ emailError: emailErr.message });
      return errorResponse(res, `Failed to send email: ${emailErr.message}`, 500);
    }
  } catch (err) {
    next(err);
  }
};

// POST /api/letters/:letterId/archive
exports.archiveLetter = async (req, res, next) => {
  try {
    const letter = await OfficialLetter.findByPk(req.params.letterId);
    if (!letter) return errorResponse(res, "Letter not found", 404);
    await letter.update({ status: "Archived" });
    return successResponse(res, { letter }, "Letter archived");
  } catch (err) {
    next(err);
  }
};

// GET /api/letters/inbox
// "Inbox" = barua zisizo Draft (zinazohitaji hatua/uangalizi wa mtumiaji: pending
// approval, approved zisizotumwa, au zilizotumwa hivi karibuni)
exports.getInboxLetters = async (req, res, next) => {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const { projectId } = req.params;

    const where = { status: { [Op.ne]: "Draft" } };
    if (projectId) where.projectId = projectId;

    const ctx = await workflowContext(req, projectId || null);
    applyRelevance(where, "letter", ctx);
    const { count, rows } = await OfficialLetter.findAndCountAll({
      where,
      include: USER_INCLUDES,
      order: [["createdAt", "DESC"]],
      limit,
      offset,
    });

    return paginatedResponse(res, withViewTokens(await withActions("letter", rows, ctx), req.userId), count, page, limit);
  } catch (err) {
    next(err);
  }
};

// GET /api/letters/stats  or  /api/projects/:projectId/letters/stats
exports.getLetterStats = async (req, res, next) => {
  try {
    const { projectId } = req.params;
    const where = {};
    if (projectId) where.projectId = projectId;

    applyRelevance(where, "letter", await workflowContext(req, projectId || null));
    const letters = await OfficialLetter.findAll({ where, attributes: ["status", "type"] });

    const stats = {
      total: letters.length,
      draft: letters.filter((l) => l.status === "Draft").length,
      pendingApproval: letters.filter((l) => l.status === "Pending Approval").length,
      approved: letters.filter((l) => l.status === "Approved").length,
      sent: letters.filter((l) => l.status === "Sent").length,
      archived: letters.filter((l) => l.status === "Archived").length,
      incoming: letters.filter((l) => l.type === "incoming").length,
    };

    return successResponse(res, { stats });
  } catch (err) {
    next(err);
  }
};

// Helper: HTML ya barua (inatumika kwa preview na msingi wa email)
const stripHtml = (html) => {
  if (!html) return "";
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<p>/gi, "")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"');
};

// A sender's stored signature image only renders once it's actually
// THEIRS to show — either they wrote the letter themselves (self-signed,
// no delegation happened), or someone composed it "Signing As" them and
// they've since actually approved it (Approved status + approvedBy IS the
// designated sender) — never just because a secretary picked their name.
/**
 * "Prepared on behalf of X by Y — awaiting their signature": an internal
 * note shown only while a letter written for someone else is still waiting
 * for that person. Once they sign, it is their letter — the note is gone
 * (who drafted it stays in the letter's history).
 */
function showPreparedOnBehalfNote(letter) {
  return !!(letter.createdBy && letter.senderId && letter.createdById !== letter.senderId
    && !letterApprovalIsConsistent(letter));
}

/**
 * "✓ Digitally signed by X on <date>": printed only when the letter is
 * signed but there is NO handwritten-signature image to show — the image
 * itself is the signature, so the text line would just repeat it.
 */
function showDigitalSignatureNote(letter) {
  return !!(letter.approvedById && letter.approvedBy && letterApprovalIsConsistent(letter)
    && !signatureImageToShow(letter));
}

function letterHasVisibleSignature(letter) {
  return !!signatureImageToShow(letter);
}

/**
 * The handwritten-signature image printed above the name — only once the
 * letter is actually SIGNED, and only the signer's own:
 *   • a named sender (a system user, incl. "Signing As") → that person's
 *     signature, after HE signed it (never on a draft, never by someone else)
 *   • no named sender (company / typed "From") → the signature of whoever
 *     approved it on the company's behalf
 * Returns the stored path (/uploads/…) or null.
 */
function signatureImageToShow(letter) {
  if (!letter || !letter.approvedById || !letterApprovalIsConsistent(letter)) return null;
  if (!["Approved", "Sent", "Archived"].includes(letter.status)) return null;
  if (letter.senderId) {
    return letter.approvedById === letter.senderId ? letter.sender?.signatureImage || null : null;
  }
  return letter.approvedBy?.signatureImage || null;
}

// True when whoever is recorded as having approved/signed the letter is
// actually allowed to be shown as its signer: either no delegation
// happened (senderId unset — the normal single-track submit/approve
// flow, where anyone with approve rights legitimately signs, e.g. a PM
// approving a subordinate's letter), or a delegate ("Signing As") who has
// genuinely approved it themselves. Guards against a stale/edge-case
// record where a letter was "Signing As" one person but got approved by
// someone else entirely — that combination should never be presented as
// "digitally signed", with or without an actual signature image.
function letterApprovalIsConsistent(letter) {
  if (!letter.senderId || letter.senderId === letter.createdById) return true;
  return !!(letter.status === "Approved" && letter.approvedById && letter.approvedById === letter.senderId);
}

/**
 * The letter as HTML — the single layout used by the on-screen preview AND
 * the downloaded PDF (rendered from this same HTML).
 * opts.viewToken: appended to attachment URLs (they load inside the preview
 *                 <iframe>, which carries no login header)
 * opts.forPdf:    A4 print layout (no card shadow / centring; attachments
 *                 listed by name instead of embedded viewers)
 */
async function buildLetterHtml(letter, opts = {}) {
  const branding = await getCompanyBranding();

  // Resolve Sender Details
  const senderName = letter.sender ? `${letter.sender.firstName} ${letter.sender.lastName}` : (letter.senderName || branding.name);
  const senderPosition = letter.sender ? letter.sender.jobTitle : (letter.senderPosition || "");
  const senderOrganization = letter.sender ? (letter.sender.department || branding.name) : (letter.senderOrganization || branding.name);
  const senderEmail = letter.sender ? letter.sender.email : (letter.senderEmail || branding.email);

  // Resolve Recipient Details
  const recipientName = letter.recipient ? letter.recipient.name : (letter.recipientName || "");
  const recipientPosition = letter.recipient ? letter.recipient.jobTitle : (letter.recipientPosition || "");
  const recipientOrganization = letter.recipient ? letter.recipient.organization : (letter.recipientOrganization || "");
  const recipientEmail = letter.recipient ? letter.recipient.email : (letter.recipientEmail || "");

  // Resolve CC Details
  let ccStakeholders = [];
  let rawCc = letter.ccList || [];
  if (typeof rawCc === "string") {
    try {
      rawCc = JSON.parse(rawCc);
    } catch (e) {
      rawCc = [];
    }
  }
  if (!Array.isArray(rawCc)) rawCc = [];

  if (rawCc.length) {
    const ids = [];
    const manual = [];
    rawCc.forEach(item => {
      if (typeof item === "string") {
        ids.push(item);
      } else if (item && typeof item === "object") {
        if (item.id) {
          ids.push(item.id);
        } else {
          manual.push(item);
        }
      }
    });
    if (ids.length) {
      const dbStakeholders = await Stakeholder.findAll({ where: { id: ids } });
      ccStakeholders = [...dbStakeholders, ...manual];
    } else {
      ccStakeholders = manual;
    }
  }

  const formatted = await formatLetterResponse(letter);
  const attachmentsList = formatted?.attachments || [];

  let attachmentsHtml = "";
  if (opts.forPdf) {
    // PDF/images are merged straight after the letter (appendFilesToPdf);
    // only what cannot be merged is named, so nothing silently disappears
    const notMerged = (opts.notMerged || []);
    if (notMerged.length) {
      attachmentsHtml = `
      <div style="margin-top: 14px; padding-top: 8px; border-top: 1px solid #e5e7eb; font-size: 12px; color: #4b5563;">
        <strong style="color:#111827;">Enclosures:</strong> ${notMerged.join(", ")}
      </div>`;
    }
  } else if (attachmentsList.length > 0) {
    const itemsHtml = attachmentsList.map((att, idx) => {
      const fileName = att.fileName || att.title || "Attachment";
      const ext = path.extname(fileName).toLowerCase();
      const fileUrl = `/api/letters/${letter.id}/attachment/file?index=${idx}&file=${encodeURIComponent(att.filePath || fileName)}${opts.viewToken ? `&vt=${encodeURIComponent(opts.viewToken)}` : ""}`;
      let previewTag = "";
      if ([".jpg", ".jpeg", ".png", ".gif", ".webp"].includes(ext)) {
        previewTag = `<div style="margin-top:10px;"><img src="${fileUrl}" style="max-width:100%; height:auto; border:1px solid #e5e7eb; border-radius:6px; box-shadow:0 1px 3px rgba(0,0,0,0.1);" /></div>`;
      } else if (ext === ".pdf") {
        previewTag = `<div style="margin-top:10px;"><iframe src="${fileUrl}" style="width:100%; height:600px; border:1px solid #e5e7eb; border-radius:6px; box-shadow:0 1px 3px rgba(0,0,0,0.1);"></iframe></div>`;
      }
      return `
        <div style="margin-top: 12px; padding: 10px; border: 1px solid #e5e7eb; border-radius: 6px; background: #f9fafb;">
          <strong>Attachment ${attachmentsList.length > 1 ? `#${idx + 1}` : ""}:</strong> 
          <a href="${fileUrl}" target="_blank" style="color: ${branding.accentColor}; font-weight: bold; text-decoration: underline; margin-left: 5px;">
            ${fileName} ↗
          </a>
          ${previewTag}
        </div>
      `;
    }).join("");

    attachmentsHtml = `
      <div style="margin-top: 25px; padding-top: 15px; border-top: 1px solid #e5e7eb; font-size: 13px; color: #4b5563;">
        <h4 style="margin: 0 0 10px 0; font-size: 14px; color: #111827;">Attachments (${attachmentsList.length}):</h4>
        ${itemsHtml}
      </div>
    `;
  }

  // Identity, accent color, font, sign-off phrase, footer and watermark are
  // ALL configured from one place — the admin's Letters > Letter Template
  // page (website_settings keys letter_accent_color, letter_font_family,
  // letter_signoff_text, letter_footer_text, letter_watermark_*) — so a
  // different client's letters can look completely different with zero
  // code changes. Watermark is off unless an admin has switched it on.
  const watermarkHtml = buildWatermarkHtml(branding);
  const footerHtml = buildFooterHtml(branding);
  const borderCss = branding.borderEnabled
    ? `${branding.borderWidth}px solid ${branding.borderColor}`
    : "1px solid #e5e7eb";

  return `
    <div style="position:relative; overflow:hidden; font-family: ${branding.fontCss}; ${opts.forPdf
      ? `box-sizing: border-box; min-height: 296mm; /* 1mm short of A4: rounding must never push the footer onto a blank 2nd page */ padding: 16mm 15mm 14mm; border: ${branding.borderEnabled ? borderCss : "none"}; display: flex; flex-direction: column;`
      : `max-width: 800px; margin: 0 auto; padding: 40px; border: ${borderCss}; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.1);`} background: #fff; color: #111827;">
      ${watermarkHtml}
      <div style="position:relative; z-index:1;${opts.forPdf ? " flex: 1; display: flex; flex-direction: column;" : ""}">
      <!-- LETTERHEAD — real, DB-driven company branding & format (Letters > Letter Template admin page), not a hardcoded placeholder company -->
      <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 3px solid ${branding.accentColor}; padding-bottom: 15px; margin-bottom: 25px;">
        <div style="display:flex; align-items:center; gap:12px;">
          ${branding.logo ? `<img src="${branding.logo}" style="height:40px; width:auto; object-fit:contain;" />` : ""}
          <div style="font-size: 20px; font-weight: 800; color: ${branding.accentColor}; letter-spacing: 0.5px;">${branding.name}</div>
        </div>
        <div style="text-align: right; font-size: 11px; color: #4b5563; line-height: 1.5;">
          <div>${branding.address}</div>
          <div>Tel: ${branding.phone} | Email: ${branding.email}</div>
        </div>
      </div>
      <!-- REF & DATE -->
      <div style="display: flex; justify-content: space-between; font-size: 13px; color: #4b5563; margin-bottom: 25px;">
        <div>Ref No: <strong style="color: #111827;">${letter.letterNo || 'DRAFT'}</strong></div>
        <div>Date: <strong style="color: #111827;">${new Date(letter.letterDate || letter.createdAt || Date.now()).toLocaleDateString("en-GB", { day: "2-digit", month: "long", year: "numeric" })}</strong></div>
      </div>
      <!-- TO -->
      <div style="margin-bottom: 20px; font-size: 14px;">
        <div style="font-size: 11px; color: #6b7280; text-transform: uppercase; margin-bottom: 3px;">To:</div>
        <div style="font-weight: bold; color: #111827;">${recipientName}${recipientPosition ? ", " + recipientPosition : ""}</div>
        ${recipientOrganization ? `<div>${recipientOrganization}</div>` : ""}
        ${recipientEmail ? `<div style="color:#6b7280;font-size:12px;">${recipientEmail}</div>` : ""}
      </div>
      <!-- SUBJECT -->
      <div style="margin-bottom: 25px;">
        <div style="font-size: 15px; font-weight: bold; text-decoration: underline; text-transform: uppercase; color: #111827;">
          SUBJECT: ${letter.subject}
        </div>
        ${letter.subTitle ? `<div style="font-size: 12px; font-weight: bold; color: #4b5563; margin-top: 5px; text-transform: uppercase;">${letter.subTitle}</div>` : ""}
      </div>
      <!-- BODY -->
      <div style="line-height: 1.6; font-size: 14px; margin-bottom: ${opts.forPdf ? "16px" : "40px"}; color: #111827;">${letter.body}</div>
      <!-- SIGN-OFF (+ optional company stamp/seal beside it) -->
      <div style="margin-top: ${opts.forPdf ? "16px" : "40px"}; font-size: 14px; display:flex; justify-content:space-between; align-items:flex-end; gap:20px; break-inside: avoid;">
        <div>
          <div style="margin-bottom: ${letterHasVisibleSignature(letter) ? "8px" : "35px"};">${branding.signOffText}</div>
          ${letterHasVisibleSignature(letter) ? `<div style="margin-bottom:6px;"><img src="${signatureImageToShow(letter)}" style="height:50px; object-fit:contain;" /></div>` : ""}
          <div style="font-weight: bold; text-decoration: underline; min-width: 180px; display: inline-block;">${senderName}</div>
          ${senderPosition ? `<div style="color:#4b5563;font-size:12px;">${senderPosition}</div>` : ""}
          ${senderOrganization ? `<div style="color:#4b5563;font-size:12px;">${senderOrganization}</div>` : ""}
          ${showPreparedOnBehalfNote(letter) ? `
            <div style="margin-top:6px; font-size:10px; color:#9ca3af; font-style:italic;">
              Prepared on behalf of ${senderName} by ${letter.createdBy.firstName} ${letter.createdBy.lastName} — awaiting their signature
            </div>
          ` : ""}
          ${showDigitalSignatureNote(letter) ? `
            <div style="margin-top:10px; font-size:11px; color:#059669; font-style:italic;">
              ✓ Digitally signed by ${letter.approvedBy.firstName} ${letter.approvedBy.lastName} on ${new Date(letter.approvedAt).toLocaleDateString("en-GB", { day: "2-digit", month: "long", year: "numeric" })}
            </div>
          ` : ""}
        </div>
        ${branding.stampEnabled && branding.stampImage ? `<img src="${branding.stampImage}" style="width:${branding.stampSize}px; height:auto; object-fit:contain; flex-shrink:0;" />` : ""}
      </div>
      <!-- CC -->
      ${
        ccStakeholders.length
          ? `<div style="margin-top: 30px; padding-top: 10px; border-top: 1px solid #e5e7eb; font-size: 13px; color: #4b5563;"><strong>CC:</strong><ul style="margin: 5px 0 0 0; padding-left: 20px;">${ccStakeholders.map((c) => `<li>${c.name} (${c.email})</li>`).join("")}</ul></div>`
          : ""
      }
      <!-- Attachments -->
      ${attachmentsHtml}
      ${opts.forPdf ? `<div style="margin-top: auto; padding-top: 4px;">${footerHtml}</div>` : footerHtml}
      </div>
    </div>
  `;
}

// GET /api/letters/:letterId/preview  — inarudisha HTML moja kwa moja (si JSON)
// Frontend inatumia hii kama URL ya <iframe [src]> au kufungua tab mpya
exports.previewLetter = async (req, res, next) => {
  try {
    const letter = await OfficialLetter.findByPk(req.params.letterId, { include: USER_INCLUDES });
    if (!letter) return res.status(404).send("<h3>Letter not found</h3>");

    res.set("Content-Type", "text/html");
    const viewToken = req.query.vt || signLetterViewToken(req.userId, letter.id);
    res.send(await buildLetterHtml(letter, { viewToken }));
  } catch (err) {
    next(err);
  }
};

// GET /api/letters/:letterId/download  — inarudisha PDF (Blob) ya barua
exports.downloadLetterPdf = async (req, res, next) => {
  try {
    const letter = await OfficialLetter.findByPk(req.params.letterId, { include: USER_INCLUDES });
    if (!letter) return errorResponse(res, "Letter not found", 404);

    // Same document as the preview: render the preview HTML with headless
    // Chrome. Falls back to the PDFKit drawing below when no browser exists
    // on this server.
    const { files: mergeFiles, other: notMerged } = await letterPdfFiles(letter, (await formatLetterResponse(letter))?.attachments);
    const pdfHtml = await buildLetterHtml(letter, { forPdf: true, notMerged, viewToken: signLetterViewToken(req.userId, letter.id) });
    // images (/uploads/…) are fetched by the browser on THIS server → internal address
    const origin = `http://127.0.0.1:${process.env.PORT || 3000}`;
    const pdfBuffer = await htmlToPdf(`<!DOCTYPE html><html><head><meta charset="utf-8"><base href="${origin}/">
      <style>@page { size: A4; margin: 0 } html, body { margin: 0; padding: 0; background: #fff; }
      * { -webkit-print-color-adjust: exact; print-color-adjust: exact; } img { max-width: 100%; }
      /* long lines (code pasted from an editor keeps white-space:pre inline) must wrap on A4 */
      pre, code, [style*="white-space:pre"], [style*="white-space: pre"] { white-space: pre-wrap !important; word-break: break-word; overflow-wrap: anywhere; }
      table { max-width: 100%; }</style>
      </head><body>${pdfHtml}</body></html>`, { fitOnePageSlack: 0.15 });
    if (pdfBuffer) {
      const finalPdf = await appendFilesToPdf(pdfBuffer, mergeFiles);
      // octet-stream, no Content-Disposition — same as below (IDM hijacks PDF responses on AJAX)
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Length", finalPdf.length);
      return res.end(finalPdf);
    }

    const branding = await getCompanyBranding();

    // Resolve Sender Details
    const senderName = letter.sender ? `${letter.sender.firstName} ${letter.sender.lastName}` : (letter.senderName || branding.name);
    const senderPosition = letter.sender ? letter.sender.jobTitle : (letter.senderPosition || "");
    const senderOrganization = letter.sender ? (letter.sender.department || branding.name) : (letter.senderOrganization || branding.name);
    const senderEmail = letter.sender ? letter.sender.email : (letter.senderEmail || branding.email);

    // Resolve Recipient Details
    const recipientName = letter.recipient ? letter.recipient.name : (letter.recipientName || "");
    const recipientPosition = letter.recipient ? letter.recipient.jobTitle : (letter.recipientPosition || "");
    const recipientOrganization = letter.recipient ? letter.recipient.organization : (letter.recipientOrganization || "");
    const recipientEmail = letter.recipient ? letter.recipient.email : (letter.recipientEmail || "");

    // Resolve CC Details
    let ccStakeholders = [];
    let rawCc2 = letter.ccList || [];
    if (typeof rawCc2 === "string") {
      try {
        rawCc2 = JSON.parse(rawCc2);
      } catch (e) {
        rawCc2 = [];
      }
    }
    if (!Array.isArray(rawCc2)) rawCc2 = [];

    if (rawCc2.length) {
      const ids = [];
      const manual = [];
      rawCc2.forEach(item => {
        if (typeof item === "string") {
          ids.push(item);
        } else if (item && typeof item === "object") {
          if (item.id) {
            ids.push(item.id);
          } else {
            manual.push(item);
          }
        }
      });
      if (ids.length) {
        const dbStakeholders = await Stakeholder.findAll({ where: { id: ids } });
        ccStakeholders = [...dbStakeholders, ...manual];
      } else {
        ccStakeholders = manual;
      }
    }

    // Use application/octet-stream and omit Content-Disposition to bypass IDM extension hijacking on AJAX requests
    res.setHeader("Content-Type", "application/octet-stream");

    const doc = new PDFDocument({ margin: 50, bufferPages: true });
    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", async () => {
      try {
        const letterPdfBuffer = Buffer.concat(chunks);

        const finalPdfBuffer = await appendFilesToPdf(letterPdfBuffer, mergeFiles);
        res.end(finalPdfBuffer);
      } catch (err) {
        console.error("PDF Merge Error:", err);
        res.end(Buffer.concat(chunks));
      }
    });

    // ── LETTERHEAD — real, DB-driven company branding, not a hardcoded placeholder company ──
    let logoDrawn = false;
    if (branding.logo) {
      const logoPath = resolveMediaFilePath(branding.logo);
      if (logoPath) {
        try {
          doc.image(logoPath, 50, 45, { height: 32 });
          logoDrawn = true;
        } catch (e) {
          // corrupt/unsupported image — fall back to text-only letterhead below
        }
      }
    }
    doc.fontSize(16).font(branding.pdfFont.pdfBold).fillColor(branding.accentColor)
      .text(branding.name, logoDrawn ? 90 : 50, 55, { width: logoDrawn ? 205 : 245 });

    doc.fontSize(9).font(branding.pdfFont.pdfRegular).fillColor("#4b5563")
      .text(branding.address, 300, 50, { width: 245, align: "right" })
      .text(`Tel: ${branding.phone} | ${branding.email}`, 300, doc.y, { width: 245, align: "right" });
    doc.y = 90;

    doc.moveTo(50, 118).lineTo(545, 118).strokeColor(branding.accentColor).lineWidth(3).stroke();
    doc.y = 130;

    // Ref / Date
    doc.fontSize(9).fillColor("#6b7280")
      .text(`Ref: ${letter.letterNo || "DRAFT"}`, { continued: false })
      .text(`Date: ${new Date(letter.letterDate || letter.createdAt || Date.now()).toLocaleDateString("en-GB", { day: "2-digit", month: "long", year: "numeric" })}`);
    doc.moveDown(1.5);

    // To
    doc.fillColor("#111827").fontSize(11).font(branding.pdfFont.pdfBold)
      .text(`To: ${recipientName}${recipientPosition ? ", " + recipientPosition : ""}`);
    doc.font(branding.pdfFont.pdfRegular).fontSize(10).fillColor("#374151");
    if (recipientOrganization) doc.text(recipientOrganization);
    if (recipientEmail) doc.fillColor("#6b7280").text(recipientEmail);
    doc.moveDown();

    // Subject
    doc.fillColor("#111827").fontSize(12).font(branding.pdfFont.pdfBold).text(`Subject: ${letter.subject}`);
    if (letter.subTitle) {
      doc.fontSize(10).font(branding.pdfFont.pdfBoldItalic).fillColor("#374151").text(letter.subTitle);
    }
    doc.moveDown();

    // Body (stripping HTML tags for PDF Kit)
    doc.font(branding.pdfFont.pdfRegular).fontSize(11).fillColor("#111827").text(stripHtml(letter.body), { align: "left", lineGap: 4 });
    doc.moveDown(3);

    // Sign-off phrase — the HTML preview has always shown this; PDFKit
    // never did, so the downloaded PDF and the preview disagreed. Now both
    // read the same DB-configured phrase (default "Yours faithfully,").
    doc.font(branding.pdfFont.pdfRegular).fontSize(11).fillColor("#111827").text(branding.signOffText);
    doc.moveDown(letterHasVisibleSignature(letter) ? 0.3 : 2);

    // Optional company stamp/seal, placed to the right of the sign-off
    // block — independent of the flowing cursor (doc.y untouched) so it
    // never disturbs the signature/name/title text beside it.
    if (branding.stampEnabled && branding.stampImage) {
      const stampPath = resolveMediaFilePath(branding.stampImage);
      if (stampPath) {
        try {
          const size = branding.stampSize;
          doc.image(stampPath, doc.page.width - doc.page.margins.right - size, doc.y - 10, { width: size });
        } catch (e) {
          // corrupt/unsupported image — skip silently
        }
      }
    }

    // Sender — stamp the sender's stored signature image, if they have one
    // uploaded (Profile > Digital Signature) AND it's actually theirs to
    // show yet (letterHasVisibleSignature — self-signed, or a delegate who
    // has since approved it), before their printed name.
    if (letterHasVisibleSignature(letter)) {
      const sigRelative = signatureImageToShow(letter).replace(/^\/?uploads\//, "");
      const sigPath = path.join(UPLOADS_ROOT, sigRelative);
      if (fs.existsSync(sigPath)) {
        try {
          // doc.image() with explicit x/y does NOT auto-advance PDFKit's
          // flowing cursor the way .text() does — a plain moveDown() here
          // (as before) moved by a line-height unit unrelated to the
          // image's actual height, so the printed name below could
          // overlap the bottom of the image. Advance doc.y by the image's
          // own height instead.
          const imgHeight = 40;
          const imgY = doc.y;
          doc.image(sigPath, doc.x, imgY, { height: imgHeight });
          doc.y = imgY + imgHeight + 6;
        } catch (e) {
          // corrupt/unsupported image — skip silently, the printed name still identifies the signer
        }
      }
    }
    doc.fillColor("#111827").font(branding.pdfFont.pdfBold).fontSize(11).text(senderName);
    doc.font(branding.pdfFont.pdfRegular);
    if (senderPosition) doc.fontSize(9).fillColor("#6b7280").text(senderPosition);
    if (senderOrganization) doc.fontSize(9).fillColor("#6b7280").text(senderOrganization);
    if (showPreparedOnBehalfNote(letter)) {
      doc.moveDown(0.3);
      doc.fontSize(8).font(branding.pdfFont.pdfItalic).fillColor("#9ca3af")
        .text(`Prepared on behalf of ${senderName} by ${letter.createdBy.firstName} ${letter.createdBy.lastName} — awaiting their signature`);
    }

    if (showDigitalSignatureNote(letter)) {
      const signedName = `${letter.approvedBy.firstName || ""} ${letter.approvedBy.lastName || ""}`.trim();
      doc.moveDown(0.5);
      doc.fontSize(8).font(branding.pdfFont.pdfItalic).fillColor("#059669")
        .text(`✓ Digitally signed by ${signedName} on ${new Date(letter.approvedAt).toLocaleDateString("en-GB", { day: "2-digit", month: "long", year: "numeric" })}`);
    }
    doc.moveDown();

    // CC List at the bottom
    if (ccStakeholders.length) {
      doc.fillColor("#111827").fontSize(10).font(branding.pdfFont.pdfBold).text("CC:", { continued: false });
      doc.font(branding.pdfFont.pdfRegular).fontSize(9).fillColor("#4b5563");
      ccStakeholders.forEach((c) => {
        doc.text(`- ${c.name} (${c.email})`);
      });
    }

    // Attachments are merged as pages after the letter; only what cannot
    // be merged (Word, Excel…) is named here
    if (notMerged.length) {
      doc.moveDown();
      doc.fillColor("#111827").fontSize(10).font(branding.pdfFont.pdfBold).text("Enclosures: ", { continued: true });
      doc.font(branding.pdfFont.pdfRegular).fontSize(9).fillColor("#4b5563").text(notMerged.join(", "));
    }

    applyLetterheadFooterAndWatermark(doc, branding);
    doc.end();
  } catch (err) {
    next(err);
  }
};

// GET /api/letters/:letterId/attachment/download
exports.downloadAttachment = async (req, res, next) => {
  try {
    const letter = await OfficialLetter.findByPk(req.params.letterId);
    if (!letter) return errorResponse(res, "Letter not found", 404);

    let fileName = letter.attachmentFileName;
    let targetPathName = letter.attachmentFilePath;

    const { download, index, file } = req.query;

    const formatted = await formatLetterResponse(letter);
    const attachments = formatted?.attachments || [];

    if (file) {
      const match = attachments.find(a => a.filePath === file || a.fileName === file);
      if (match) {
        fileName = match.fileName;
        targetPathName = match.filePath;
      } else {
        targetPathName = file;
      }
    } else if (index !== undefined && attachments[parseInt(index, 10)]) {
      const match = attachments[parseInt(index, 10)];
      fileName = match.fileName;
      targetPathName = match.filePath;
    }

    if (!targetPathName) return errorResponse(res, "Attachment not found", 404);

    let fullPath = path.join(LETTERS_DIR, targetPathName);
    if (!fs.existsSync(fullPath)) fullPath = path.join(DOCUMENTS_DIR, targetPathName);
    if (!fs.existsSync(fullPath)) fullPath = path.join(MEDIA_DIR, targetPathName);
    if (!fs.existsSync(fullPath)) fullPath = path.join(UPLOADS_ROOT, targetPathName);

    if (!fs.existsSync(fullPath)) return errorResponse(res, "File not found on server", 404);

    if (download === "true") {
      res.download(fullPath, fileName || path.basename(fullPath));
    } else {
      res.sendFile(fullPath);
    }
  } catch (err) {
    next(err);
  }
};
