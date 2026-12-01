const fs = require("fs");
const path = require("path");
const { Op } = require("sequelize");
const {
  Attachment,
  User,
  PaymentCertificate,
  IPCReceipt,
  Invoice,
  InvoicePayment,
  Expense,
  Payment,
  LocalPurchaseOrder,
  Requisition,
  SiteFundDisbursement,
  OtherPayment,
  Event,
  EventLog,
  EventAttachmentRef,
} = require("../models/index");
const { OfficialLetter } = require("../models/letter.model");
const { ATTACHMENTS_DIR } = require("../config/uploadPaths");
const { resolveUserPermissions } = require("../utils/permissionResolver");
const { successResponse, errorResponse } = require("../utils/response");

// ============================================================================
// ATTACHMENTS — faili kwenye rekodi yoyote (entityType + entityId).
// Kila aina: model yake, ruhusa ya kuona/kubadilisha, na jinsi ya kupata projectId
// (ruhusa zinakaguliwa ndani ya project husika).
// ============================================================================
const ENTITIES = {
  ipc: { label: "IPC", model: PaymentCertificate, view: "finance:view", edit: "finance:create" },
  ipc_receipt: {
    label: "IPC receipt",
    model: IPCReceipt,
    view: "finance:view",
    edit: "finance:create",
    project: async (row) => (await PaymentCertificate.findByPk(row.ipcId, { attributes: ["projectId"] }))?.projectId,
  },
  invoice: { label: "Supplier invoice", model: Invoice, view: "invoice:view", edit: "invoice:create" },
  invoice_payment: {
    label: "Invoice payment",
    model: InvoicePayment,
    view: "invoice:view",
    edit: "payment:create",
    project: async (row) => (await Invoice.findByPk(row.invoiceId, { attributes: ["projectId"] }))?.projectId,
  },
  expense: { label: "Expense", model: Expense, view: "expense:view", edit: "expense:create" },
  payment: { label: "Technician payment", model: Payment, view: "payment:view", edit: "payment:create" },
  lpo: { label: "LPO", model: LocalPurchaseOrder, view: "lpo:view", edit: "lpo:update" },
  requisition: { label: "Requisition", model: Requisition, view: "requisition:view", edit: "requisition:update" },
  site_fund: { label: "Site fund disbursement", model: SiteFundDisbursement, view: "finance:view", edit: "finance:create" },
  other_payment: { label: "Other payment", model: OtherPayment, view: "payment:view", edit: "payment:create" },
  // Dispatched copy of a letter (signed/stamped copy, courier slip, acknowledgement) — added after sending
  letter_dispatch: { label: "Dispatched letter", model: OfficialLetter, view: "letter:view", edit: "letter:update" },
  // Events: ruhusa zinatokana na ushiriki kwenye event (utils/eventAccess), sio permission moja
  event: {
    label: "Event",
    model: Event,
    check: async (userId, row, kind) => {
      const ea = require("../utils/eventAccess");
      return kind === "view" ? ea.canViewEvent(userId, row) : ea.canManageEvent(userId, row);
    },
  },
  event_log: {
    label: "Event activity",
    model: EventLog,
    project: async (row) => (await Event.findByPk(row.eventId, { attributes: ["projectId"] }))?.projectId,
    check: async (userId, row, kind) => {
      const ea = require("../utils/eventAccess");
      const ev = await Event.findByPk(row.eventId);
      if (!ev) return false;
      if (kind === "view") return ea.canViewEvent(userId, ev);
      return row.userId === userId || ea.canManageEvent(userId, ev); // mwandishi wa entry au msimamizi
    },
  },
};
exports.ENTITY_TYPES = Object.keys(ENTITIES);
exports.ENTITY_LABELS = Object.fromEntries(Object.entries(ENTITIES).map(([k, v]) => [k, v.label]));

// Rekodi ikifutwa (mf. invoice/expense), futa pia attachments zake na files kwenye disk
for (const [entityType, cfg] of Object.entries(ENTITIES)) {
  cfg.model.addHook("afterDestroy", `attachments_cleanup_${entityType}`, async (row) => {
    try {
      const list = await Attachment.findAll({ where: { entityType, entityId: row.id } });
      if (!list.length) return;
      await Attachment.destroy({ where: { entityType, entityId: row.id } });
      for (const a of list) fs.promises.unlink(path.join(ATTACHMENTS_DIR, path.basename(a.storedName))).catch(() => {});
    } catch (e) {
      console.error(`attachments cleanup (${entityType}) failed:`, e.message);
    }
  });
}

const removeFiles = (files = []) => {
  for (const f of files) fs.promises.unlink(f.path).catch(() => {});
};

/** Pata rekodi + projectId, na hakikisha mtumiaji ana ruhusa `kind` (view/edit). */
async function resolveEntity(req, entityType, entityId, kind) {
  const cfg = ENTITIES[entityType];
  if (!cfg) return { error: `Unknown attachment type "${entityType}"`, status: 400 };
  if (!entityId) return { error: "entityId is required", status: 400 };
  const row = await cfg.model.findByPk(entityId);
  if (!row) return { error: `${cfg.label} not found`, status: 404 };
  const projectId = cfg.project ? await cfg.project(row) : row.projectId;
  if (cfg.check) {
    if (!(await cfg.check(req.userId, row, kind))) return { error: "Access denied", status: 403 };
    return { cfg, row, projectId };
  }
  const perms = await resolveUserPermissions(req.userId, projectId || null);
  const need = cfg[kind];
  if (!perms.has(need)) return { error: `Access denied. Missing permission: ${need}`, status: 403 };
  return { cfg, row, projectId };
}

/**
 * Je, mtumiaji anaweza kuona attachment hii? Ndiyo kama ana ruhusa kwenye rekodi
 * yake ya asili, AU kama imerejelewa kwenye event anayoweza kuiona (kushirikishwa).
 */
async function canViewAttachment(req, att) {
  const r = await resolveEntity(req, att.entityType, att.entityId, "view");
  if (!r.error) return true;
  const refs = await EventAttachmentRef.findAll({ where: { attachmentId: att.id }, attributes: ["eventId"] });
  if (!refs.length) return false;
  const ea = require("../utils/eventAccess");
  const perms = ea.permCache(req.userId);
  for (const eventId of [...new Set(refs.map((x) => x.eventId))]) {
    const ev = await Event.findByPk(eventId);
    if (ev && (await ea.canViewEvent(req.userId, ev, perms))) return true;
  }
  return false;
}
exports.canViewAttachment = canViewAttachment;

const INCLUDE_UPLOADER = { model: User, as: "uploadedBy", attributes: ["id", "firstName", "lastName"] };

// GET /attachments?entityType=&entityId=
exports.list = async (req, res, next) => {
  try {
    const { entityType, entityId } = req.query;
    const r = await resolveEntity(req, entityType, entityId, "view");
    if (r.error) return errorResponse(res, r.error, r.status);
    const attachments = await Attachment.findAll({
      where: { entityType, entityId },
      include: [INCLUDE_UPLOADER],
      order: [["createdAt", "ASC"]],
    });
    return successResponse(res, { attachments });
  } catch (err) {
    next(err);
  }
};

// GET /attachments/counts?entityType=&projectId=&ids=a,b,c → { counts: { id: n } }
exports.counts = async (req, res, next) => {
  try {
    const { entityType, projectId } = req.query;
    const cfg = ENTITIES[entityType];
    if (!cfg) return errorResponse(res, `Unknown attachment type "${entityType}"`, 400);
    if (cfg.check) return successResponse(res, { counts: {} });
    const perms = await resolveUserPermissions(req.userId, projectId || null);
    if (!perms.has(cfg.view)) return successResponse(res, { counts: {} });
    const ids = String(req.query.ids || "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 1000);
    if (!ids.length) return successResponse(res, { counts: {} });
    const where = { entityType, entityId: { [Op.in]: ids } };
    if (projectId) where.projectId = projectId; // usionyeshe idadi za project nyingine
    const rows = await Attachment.findAll({
      where,
      attributes: ["entityId", [Attachment.sequelize.fn("COUNT", Attachment.sequelize.col("id")), "n"]],
      group: ["entityId"],
      raw: true,
    });
    return successResponse(res, { counts: Object.fromEntries(rows.map((r) => [r.entityId, +r.n])) });
  } catch (err) {
    next(err);
  }
};

// POST /attachments  (multipart: files[], entityType, entityId, description?)
exports.upload = async (req, res, next) => {
  const files = req.files || [];
  try {
    if (!files.length) return errorResponse(res, "Choose at least one file", 400);
    const { entityType, entityId, description, category } = req.body || {};
    const r = await resolveEntity(req, entityType, entityId, "edit");
    if (r.error) {
      removeFiles(files);
      return errorResponse(res, r.error, r.status);
    }
    const created = await Attachment.bulkCreate(
      files.map((f) => ({
        projectId: r.projectId || null,
        entityType,
        entityId,
        fileName: f.originalname.slice(0, 255),
        storedName: f.filename,
        mimeType: f.mimetype,
        fileSize: f.size,
        description: description ? String(description).slice(0, 255) : null,
        category: category ? String(category).slice(0, 80) : null,
        uploadedById: req.userId,
      })),
    );
    const attachments = await Attachment.findAll({
      where: { id: created.map((c) => c.id) },
      include: [INCLUDE_UPLOADER],
    });
    return successResponse(res, { attachments }, `${files.length} file(s) attached`, 201);
  } catch (err) {
    removeFiles(files);
    next(err);
  }
};

// GET /attachments/:id/download?inline=true&token=
exports.download = async (req, res, next) => {
  try {
    const att = await Attachment.findByPk(req.params.id);
    if (!att) return errorResponse(res, "Attachment not found", 404);
    if (!(await canViewAttachment(req, att))) {
      const r = await resolveEntity(req, att.entityType, att.entityId, "view");
      return errorResponse(res, r.error || "Access denied", r.status || 403);
    }

    const filePath = path.join(ATTACHMENTS_DIR, path.basename(att.storedName));
    if (!fs.existsSync(filePath)) return errorResponse(res, "File is missing on the server", 404);

    const inline = req.query.inline === "true" || req.query.inline === "1";
    res.setHeader("Content-Type", att.mimeType || "application/octet-stream");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Disposition",
      `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(att.fileName)}`,
    );
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    next(err);
  }
};

// PATCH /attachments/:id  — badilisha jina linaloonyeshwa, category au maelezo
exports.update = async (req, res, next) => {
  try {
    const att = await Attachment.findByPk(req.params.id);
    if (!att) return errorResponse(res, "Attachment not found", 404);
    const r = await resolveEntity(req, att.entityType, att.entityId, "edit");
    if (r.error) return errorResponse(res, r.error, r.status);

    const { fileName, description, category } = req.body || {};
    const patch = {};
    if (fileName !== undefined) {
      let name = String(fileName).replace(/[\\/:*?"<>|]+/g, " ").trim().slice(0, 255);
      if (!name) return errorResponse(res, "File name cannot be empty", 400);
      // hifadhi extension ya asili ili download ifunguke vizuri
      const ext = path.extname(att.fileName);
      if (ext && !name.toLowerCase().endsWith(ext.toLowerCase())) name = `${name}${ext}`;
      patch.fileName = name;
    }
    if (description !== undefined) patch.description = description ? String(description).slice(0, 255) : null;
    if (category !== undefined) patch.category = category ? String(category).slice(0, 80) : null;
    await att.update(patch);
    const full = await Attachment.findByPk(att.id, { include: [INCLUDE_UPLOADER] });
    return successResponse(res, { attachment: full }, "Attachment updated");
  } catch (err) {
    next(err);
  }
};

// DELETE /attachments/:id
exports.remove = async (req, res, next) => {
  try {
    const att = await Attachment.findByPk(req.params.id);
    if (!att) return errorResponse(res, "Attachment not found", 404);
    const r = await resolveEntity(req, att.entityType, att.entityId, "edit");
    if (r.error) return errorResponse(res, r.error, r.status);
    await att.destroy();
    fs.promises.unlink(path.join(ATTACHMENTS_DIR, path.basename(att.storedName))).catch(() => {});
    return successResponse(res, null, "Attachment removed");
  } catch (err) {
    next(err);
  }
};
