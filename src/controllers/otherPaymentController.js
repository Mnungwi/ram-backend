const { Op } = require("sequelize");
const { sequelize, OtherPayment, Activity, User, Project } = require("../models/index");
const { OTHER_PAYMENT_CATEGORIES } = require("../models/finance.model");
const { successResponse, errorResponse } = require("../utils/response");
const { audit } = require("../utils/audit");

// ============================================================================
// OTHER PAYMENTS — malipo mengine ya project (vibali, ada, umeme/maji, consultant,
// pango, bima, bank charges, posho...). Yanalipwa kutoka akaunti ya project na
// kurekodiwa moja kwa moja kama yamelipwa. Yanahesabiwa kwenye matumizi ya project.
// ============================================================================

const MAX_AMOUNT = 999999999999.99;
const INCLUDE = [
  { model: Activity, as: "activity", attributes: ["id", "name"] },
  { model: User, as: "createdBy", attributes: ["id", "firstName", "lastName"] },
];
const str = (v, n) => (v === undefined || v === null ? null : String(v).trim().slice(0, n) || null);

async function nextVoucherNo(projectId, t) {
  const rows = await OtherPayment.findAll({ where: { projectId }, attributes: ["voucherNo"], transaction: t, lock: t ? t.LOCK.UPDATE : undefined });
  const max = rows.reduce((m, r) => Math.max(m, parseInt(String(r.voucherNo).replace(/\D+/g, ""), 10) || 0), 0);
  return `OP-${String(max + 1).padStart(3, "0")}`;
}

/** Thibitisha data (create/update). Inarudisha { error } au { data } */
async function validate(body, projectId, existing) {
  const d = {};
  const has = (k) => body[k] !== undefined;
  if (!existing || has("payee")) {
    d.payee = str(body.payee, 200);
    if (!d.payee) return { error: "Who was paid? Enter the payee" };
  }
  if (!existing || has("category")) {
    d.category = str(body.category, 100);
    if (!d.category) return { error: "Choose a category" };
  }
  if (!existing || has("description")) {
    d.description = str(body.description, 500);
    if (!d.description) return { error: "Describe what the payment was for" };
  }
  if (!existing || has("amount")) {
    const a = parseFloat(body.amount);
    if (!(a > 0)) return { error: "Enter a valid amount" };
    if (a > MAX_AMOUNT) return { error: "Amount is unrealistically large" };
    d.amount = Math.round(a * 100) / 100;
  }
  if (!existing || has("date")) {
    if (!body.date || isNaN(new Date(body.date).getTime())) return { error: "Enter the payment date" };
    d.date = String(body.date).slice(0, 10);
  }
  if (has("activityId")) {
    if (body.activityId) {
      const act = await Activity.findOne({ where: { id: body.activityId, projectId }, attributes: ["id"] });
      if (!act) return { error: "Budget line (activity) not found in this project" };
    }
    d.activityId = body.activityId || null;
  }
  if (has("payeeContact")) d.payeeContact = str(body.payeeContact, 100);
  if (has("method")) d.method = str(body.method, 50);
  if (has("reference")) d.reference = str(body.reference, 100);
  if (has("notes")) d.notes = body.notes ? String(body.notes).slice(0, 10000) : null;
  return { data: d };
}

// GET /projects/:projectId/finance/other-payments?from=&to=&category=&search=
exports.list = async (req, res, next) => {
  try {
    const { projectId } = req.params;
    const { from, to, category, search } = req.query;
    const where = { projectId };
    if (from || to) {
      where.date = {};
      if (from) where.date[Op.gte] = from;
      if (to) where.date[Op.lte] = to;
    }
    if (category) where.category = category;
    if (search) {
      const q = `%${String(search).trim().slice(0, 100)}%`;
      where[Op.or] = [{ payee: { [Op.like]: q } }, { description: { [Op.like]: q } }, { reference: { [Op.like]: q } }, { voucherNo: { [Op.like]: q } }];
    }
    const otherPayments = await OtherPayment.findAll({ where, include: INCLUDE, order: [["date", "DESC"], ["createdAt", "DESC"]] });
    const total = otherPayments.reduce((s, p) => s + parseFloat(p.amount || 0), 0);
    const byCategory = {};
    for (const p of otherPayments) byCategory[p.category] = (byCategory[p.category] || 0) + parseFloat(p.amount || 0);
    return successResponse(res, {
      otherPayments,
      summary: {
        count: otherPayments.length,
        total: +total.toFixed(2),
        byCategory: Object.entries(byCategory).map(([category, amount]) => ({ category, amount: +amount.toFixed(2) })).sort((a, b) => b.amount - a.amount),
      },
    });
  } catch (err) {
    next(err);
  }
};

// GET /finance/other-payment-categories — orodha ya msingi + zilizowahi kutumika
exports.categories = async (req, res, next) => {
  try {
    const used = await OtherPayment.findAll({ attributes: [[sequelize.fn("DISTINCT", sequelize.col("category")), "category"]], raw: true });
    const all = [...new Set([...OTHER_PAYMENT_CATEGORIES, ...used.map((u) => u.category).filter(Boolean)])];
    // "Other" ibaki mwisho
    const sorted = all.filter((c) => c !== "Other").concat(all.includes("Other") ? ["Other"] : []);
    return successResponse(res, { categories: sorted });
  } catch (err) {
    next(err);
  }
};

// POST /projects/:projectId/finance/other-payments
exports.create = async (req, res, next) => {
  try {
    const { projectId } = req.params;
    const project = await Project.findByPk(projectId, { attributes: ["id"] });
    if (!project) return errorResponse(res, "Project not found", 404);
    const v = await validate(req.body || {}, projectId, null);
    if (v.error) return errorResponse(res, v.error, 400);

    const row = await sequelize.transaction(async (t) =>
      OtherPayment.create({ ...v.data, projectId, voucherNo: await nextVoucherNo(projectId, t), createdById: req.userId }, { transaction: t }),
    );
    await audit({ userId: req.userId, action: "create", resource: "other_payment", resourceId: row.id, newValues: { amount: row.amount, payee: row.payee }, req, projectId });
    const full = await OtherPayment.findByPk(row.id, { include: INCLUDE });
    return successResponse(res, { otherPayment: full }, `${row.voucherNo} recorded`, 201);
  } catch (err) {
    next(err);
  }
};

// PUT /projects/:projectId/finance/other-payments/:id
exports.update = async (req, res, next) => {
  try {
    const { projectId, id } = req.params;
    const row = await OtherPayment.findOne({ where: { id, projectId } });
    if (!row) return errorResponse(res, "Payment not found", 404);
    const v = await validate(req.body || {}, projectId, row);
    if (v.error) return errorResponse(res, v.error, 400);
    const before = { amount: row.amount, payee: row.payee, date: row.date };
    await row.update(v.data);
    await audit({ userId: req.userId, action: "update", resource: "other_payment", resourceId: row.id, oldValues: before, newValues: v.data, req, projectId });
    const full = await OtherPayment.findByPk(row.id, { include: INCLUDE });
    return successResponse(res, { otherPayment: full }, `${row.voucherNo} updated`);
  } catch (err) {
    next(err);
  }
};

// DELETE /projects/:projectId/finance/other-payments/:id
exports.remove = async (req, res, next) => {
  try {
    const { projectId, id } = req.params;
    const row = await OtherPayment.findOne({ where: { id, projectId } });
    if (!row) return errorResponse(res, "Payment not found", 404);
    await row.destroy(); // hook ya attachments inafuta viambatisho vyake
    await audit({ userId: req.userId, action: "delete", resource: "other_payment", resourceId: id, oldValues: { voucherNo: row.voucherNo, amount: row.amount, payee: row.payee }, req, projectId });
    return successResponse(res, null, `${row.voucherNo} deleted`);
  } catch (err) {
    next(err);
  }
};

/** Jumla ya other payments (kwa hesabu za matumizi). where: { projectId, activityId?, date? ... } */
exports.sumOther = async (where) => parseFloat((await OtherPayment.sum("amount", { where })) || 0);
