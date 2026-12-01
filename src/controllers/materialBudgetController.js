const { Op } = require("sequelize");
const {
  MaterialBudget,
  JobRate,
  Product,
  Unit,
  LocalPurchaseOrder,
  LPOItem,
  Payment,
  Project,
  Activity,
  Technician,
} = require("../models/index");
const { successResponse, errorResponse } = require("../utils/response");

// Asilimia ambayo alert ya tahadhari inaanza (75% ya budget imetumika)
const WARNING_PCT = 75;

const round2 = (n) => Math.round((+n || 0) * 100) / 100;
const num = (v) => parseFloat(v || 0) || 0;

const PRODUCT_INCLUDE = {
  model: Product,
  as: "product",
  attributes: ["id", "name", "code", "unitPrice"],
  include: [{ model: Unit, as: "uom", attributes: ["id", "name", "abbreviation"] }],
};

function levelFor(pct) {
  if (pct > 100) return "exceeded";
  if (pct >= WARNING_PCT) return "warning";
  return "ok";
}

/**
 * Matumizi ya material kwa project: jumla ya LPO items (zisizo cancelled),
 * zikiwa zimepangwa kwa productId. `excludeLpoId` hutumika wakati wa ku-edit LPO
 * ili LPO yenyewe isihesabiwe mara mbili.
 */
async function usageByProduct(projectId, excludeLpoId) {
  const lpoWhere = { projectId, status: { [Op.ne]: "cancelled" } };
  if (excludeLpoId) lpoWhere.id = { [Op.ne]: excludeLpoId };

  const lpos = await LocalPurchaseOrder.findAll({
    where: lpoWhere,
    attributes: ["id", "lpoNo", "date", "status"],
    include: [{ model: LPOItem, as: "items", attributes: ["productId", "description", "unit", "quantity", "unitPrice", "amount"] }],
  });

  const used = {}; // productId -> { qty, amount }
  const unbudgeted = []; // items bila productId
  for (const lpo of lpos) {
    for (const it of lpo.items || []) {
      const amount = it.amount != null ? num(it.amount) : num(it.quantity) * num(it.unitPrice);
      if (!it.productId) {
        unbudgeted.push({ lpoNo: lpo.lpoNo, description: it.description, quantity: num(it.quantity), amount });
        continue;
      }
      const u = (used[it.productId] = used[it.productId] || { qty: 0, amount: 0 });
      u.qty += num(it.quantity);
      u.amount += amount;
    }
  }
  return { used, unbudgeted };
}

function buildLine(b, u) {
  const budgetQty = num(b.quantity);
  const unitPrice = num(b.unitPrice);
  const budgetAmount = budgetQty * unitPrice;
  const usedQty = u?.qty || 0;
  const usedAmount = u?.amount || 0;
  const pct = budgetAmount > 0 ? (usedAmount / budgetAmount) * 100 : usedAmount > 0 ? 999 : 0;
  const qtyPct = budgetQty > 0 ? (usedQty / budgetQty) * 100 : usedQty > 0 ? 999 : 0;
  const worst = Math.max(pct, qtyPct);
  return {
    id: b.id,
    productId: b.productId,
    product: b.product,
    unit: b.unit || b.product?.uom?.name || "",
    notes: b.notes,
    quantity: round2(budgetQty),
    unitPrice: round2(unitPrice),
    budgetAmount: round2(budgetAmount),
    usedQty: round2(usedQty),
    usedAmount: round2(usedAmount),
    balanceQty: round2(budgetQty - usedQty),
    balanceAmount: round2(budgetAmount - usedAmount),
    pct: round2(pct),
    qtyPct: round2(qtyPct),
    level: levelFor(worst),
  };
}

// ══════════════════════════════════════════════════════════════
// MATERIAL BUDGET
// ══════════════════════════════════════════════════════════════

// GET /projects/:projectId/finance/material-budget
exports.getMaterialBudget = async (req, res, next) => {
  try {
    const { projectId } = req.params;
    const budgets = await MaterialBudget.findAll({
      where: { projectId },
      include: [PRODUCT_INCLUDE],
      order: [["createdAt", "ASC"]],
    });
    const { used, unbudgeted } = await usageByProduct(projectId);

    const items = budgets.map((b) => buildLine(b, used[b.productId]));

    // Material zilizonunuliwa (LPO) lakini hazipo kwenye budget
    const budgetedIds = new Set(budgets.map((b) => b.productId));
    const extraIds = Object.keys(used).filter((id) => !budgetedIds.has(id));
    const extraProducts = extraIds.length
      ? await Product.findAll({ where: { id: extraIds }, attributes: ["id", "name", "code"] })
      : [];
    const outOfBudget = [
      ...extraProducts.map((p) => ({
        productId: p.id,
        name: p.name,
        code: p.code,
        quantity: round2(used[p.id].qty),
        amount: round2(used[p.id].amount),
      })),
      ...unbudgeted.map((u) => ({ productId: null, name: u.description, code: u.lpoNo, quantity: round2(u.quantity), amount: round2(u.amount) })),
    ];

    const totalBudget = items.reduce((s, i) => s + i.budgetAmount, 0);
    const totalUsed = items.reduce((s, i) => s + i.usedAmount, 0);
    const pct = totalBudget > 0 ? (totalUsed / totalBudget) * 100 : 0;

    return successResponse(res, {
      items,
      outOfBudget,
      summary: {
        totalBudget: round2(totalBudget),
        totalUsed: round2(totalUsed),
        balance: round2(totalBudget - totalUsed),
        outOfBudgetAmount: round2(outOfBudget.reduce((s, o) => s + o.amount, 0)),
        pct: round2(pct),
        level: levelFor(pct),
        warningPct: WARNING_PCT,
        warningCount: items.filter((i) => i.level === "warning").length,
        exceededCount: items.filter((i) => i.level === "exceeded").length,
      },
    });
  } catch (err) {
    next(err);
  }
};

// POST /projects/:projectId/finance/material-budget  (ongeza au sasisha kwa productId)
exports.upsertMaterialBudget = async (req, res, next) => {
  try {
    const { projectId } = req.params;
    const { productId, quantity, unitPrice, unit, notes } = req.body;
    if (!productId) return errorResponse(res, "Material (product) is required", 400);
    if (quantity === undefined || num(quantity) <= 0) return errorResponse(res, "A valid quantity is required", 400);
    if (unitPrice === undefined || num(unitPrice) < 0) return errorResponse(res, "A valid unit price is required", 400);

    const product = await Product.findByPk(productId, { include: [{ model: Unit, as: "uom" }] });
    if (!product) return errorResponse(res, "Product not found", 404);

    const data = {
      projectId,
      productId,
      quantity: num(quantity),
      unitPrice: num(unitPrice),
      unit: unit || product.uom?.name || product.purchaseUnit || null,
      notes: notes || null,
    };

    let row = await MaterialBudget.findOne({ where: { projectId, productId } });
    const created = !row;
    if (row) await row.update(data);
    else row = await MaterialBudget.create({ ...data, createdById: req.userId });

    const full = await MaterialBudget.findByPk(row.id, { include: [PRODUCT_INCLUDE] });
    return successResponse(res, { item: full }, created ? "Material added to budget" : "Material budget updated", created ? 201 : 200);
  } catch (err) {
    next(err);
  }
};

// PUT /projects/:projectId/finance/material-budget/:itemId
exports.updateMaterialBudget = async (req, res, next) => {
  try {
    const { projectId, itemId } = req.params;
    const row = await MaterialBudget.findOne({ where: { id: itemId, projectId } });
    if (!row) return errorResponse(res, "Budget line not found", 404);

    const { productId, quantity, unitPrice, unit, notes } = req.body;
    if (productId && productId !== row.productId) {
      const dup = await MaterialBudget.findOne({ where: { projectId, productId } });
      if (dup) return errorResponse(res, "This material is already in the budget", 400);
    }
    await row.update({
      productId: productId ?? row.productId,
      quantity: quantity !== undefined ? num(quantity) : row.quantity,
      unitPrice: unitPrice !== undefined ? num(unitPrice) : row.unitPrice,
      unit: unit ?? row.unit,
      notes: notes ?? row.notes,
    });
    const full = await MaterialBudget.findByPk(row.id, { include: [PRODUCT_INCLUDE] });
    return successResponse(res, { item: full }, "Material budget updated");
  } catch (err) {
    next(err);
  }
};

// DELETE /projects/:projectId/finance/material-budget/:itemId
exports.deleteMaterialBudget = async (req, res, next) => {
  try {
    const { projectId, itemId } = req.params;
    const row = await MaterialBudget.findOne({ where: { id: itemId, projectId } });
    if (!row) return errorResponse(res, "Budget line not found", 404);
    await row.destroy();
    return successResponse(res, null, "Removed from material budget");
  } catch (err) {
    next(err);
  }
};

/**
 * POST /projects/:projectId/finance/material-budget/check
 * body: { items: [{ productId, description, quantity, unitPrice }], excludeLpoId?, source? }
 * Inarudisha hali ya kila material baada ya requisition/LPO hii: ok | warning | exceeded | unbudgeted
 */
exports.checkMaterialBudget = async (req, res, next) => {
  try {
    const { projectId } = req.params;
    const { items = [], excludeLpoId } = req.body || {};

    const budgets = await MaterialBudget.findAll({ where: { projectId }, include: [PRODUCT_INCLUDE] });
    const hasBudget = budgets.length > 0;
    const budgetMap = Object.fromEntries(budgets.map((b) => [b.productId, b]));
    const { used } = await usageByProduct(projectId, excludeLpoId);

    // Unganisha items za product moja
    const proposed = {};
    for (const it of items) {
      if (!it?.productId) continue;
      const p = (proposed[it.productId] = proposed[it.productId] || { qty: 0, amount: 0, description: it.description });
      const qty = num(it.quantity);
      p.qty += qty;
      p.amount += qty * num(it.unitPrice);
    }

    const productIds = Object.keys(proposed);
    const products = productIds.length
      ? await Product.findAll({ where: { id: productIds }, attributes: ["id", "name", "code"] })
      : [];
    const productMap = Object.fromEntries(products.map((p) => [p.id, p]));

    const results = productIds.map((pid) => {
      const p = proposed[pid];
      const b = budgetMap[pid];
      const name = productMap[pid]?.name || p.description || "Material";
      if (!b) {
        return {
          productId: pid,
          name,
          level: "unbudgeted",
          proposedQty: round2(p.qty),
          proposedAmount: round2(p.amount),
        };
      }
      const u = used[pid] || { qty: 0, amount: 0 };
      const budgetQty = num(b.quantity);
      const budgetAmount = budgetQty * num(b.unitPrice);
      const afterQty = u.qty + p.qty;
      const afterAmount = u.amount + p.amount;
      const pct = budgetAmount > 0 ? (afterAmount / budgetAmount) * 100 : 999;
      const qtyPct = budgetQty > 0 ? (afterQty / budgetQty) * 100 : 999;
      return {
        productId: pid,
        name,
        unit: b.unit || b.product?.uom?.name || "",
        level: levelFor(Math.max(pct, qtyPct)),
        budgetQty: round2(budgetQty),
        budgetAmount: round2(budgetAmount),
        usedQty: round2(u.qty),
        usedAmount: round2(u.amount),
        proposedQty: round2(p.qty),
        proposedAmount: round2(p.amount),
        afterQty: round2(afterQty),
        afterAmount: round2(afterAmount),
        balanceQty: round2(budgetQty - afterQty),
        balanceAmount: round2(budgetAmount - afterAmount),
        pct: round2(pct),
        qtyPct: round2(qtyPct),
      };
    });

    const rank = { ok: 0, unbudgeted: 1, warning: 2, exceeded: 3 };
    const overall = results.reduce((w, r) => (rank[r.level] > rank[w] ? r.level : w), "ok");

    return successResponse(res, { hasBudget, warningPct: WARNING_PCT, overall, results });
  } catch (err) {
    next(err);
  }
};

// ══════════════════════════════════════════════════════════════
// JOB RATES (global)
// ══════════════════════════════════════════════════════════════

const UOM_INCLUDE = { model: Unit, as: "uom", attributes: ["id", "name", "abbreviation"] };

exports.listJobRates = async (req, res, next) => {
  try {
    const where = {};
    if (req.query.active === "true") where.isActive = true;
    const jobRates = await JobRate.findAll({ where, include: [UOM_INCLUDE], order: [["title", "ASC"]] });
    return successResponse(res, { jobRates });
  } catch (err) {
    next(err);
  }
};

async function resolveUnit(unitId, unit) {
  if (unitId) {
    const u = await Unit.findByPk(unitId);
    if (!u) return { error: "Unit of measure not found" };
    return { unitId: u.id, unit: u.name };
  }
  if (unit && String(unit).trim()) return { unitId: null, unit: String(unit).trim() };
  return { error: "Unit of measure is required" };
}

exports.createJobRate = async (req, res, next) => {
  try {
    const { title, code, category, unitId, unit, unitPrice, description, isActive } = req.body;
    if (!title || !String(title).trim()) return errorResponse(res, "Title is required", 400);
    if (unitPrice === undefined || num(unitPrice) <= 0) return errorResponse(res, "A valid unit price is required", 400);
    const u = await resolveUnit(unitId, unit);
    if (u.error) return errorResponse(res, u.error, 400);

    const jobRate = await JobRate.create({
      title: String(title).trim(),
      code: code || null,
      category: category || null,
      unitId: u.unitId,
      unit: u.unit,
      unitPrice: num(unitPrice),
      description: description || null,
      isActive: isActive !== undefined ? !!isActive : true,
    });
    const full = await JobRate.findByPk(jobRate.id, { include: [UOM_INCLUDE] });
    return successResponse(res, { jobRate: full }, "Job rate created", 201);
  } catch (err) {
    next(err);
  }
};

exports.updateJobRate = async (req, res, next) => {
  try {
    const jobRate = await JobRate.findByPk(req.params.jobRateId);
    if (!jobRate) return errorResponse(res, "Job rate not found", 404);
    const { title, code, category, unitId, unit, unitPrice, description, isActive } = req.body;

    let unitData = {};
    if (unitId !== undefined || unit !== undefined) {
      const u = await resolveUnit(unitId, unit ?? jobRate.unit);
      if (u.error) return errorResponse(res, u.error, 400);
      unitData = { unitId: u.unitId, unit: u.unit };
    }
    if (unitPrice !== undefined && num(unitPrice) <= 0) return errorResponse(res, "A valid unit price is required", 400);

    await jobRate.update({
      title: title !== undefined ? String(title).trim() : jobRate.title,
      code: code ?? jobRate.code,
      category: category ?? jobRate.category,
      unitPrice: unitPrice !== undefined ? num(unitPrice) : jobRate.unitPrice,
      description: description ?? jobRate.description,
      isActive: isActive !== undefined ? !!isActive : jobRate.isActive,
      ...unitData,
    });
    const full = await JobRate.findByPk(jobRate.id, { include: [UOM_INCLUDE] });
    return successResponse(res, { jobRate: full }, "Job rate updated");
  } catch (err) {
    next(err);
  }
};

exports.deleteJobRate = async (req, res, next) => {
  try {
    const jobRate = await JobRate.findByPk(req.params.jobRateId);
    if (!jobRate) return errorResponse(res, "Job rate not found", 404);
    const inUse = await Payment.count({ where: { jobRateId: jobRate.id } });
    if (inUse > 0) {
      return errorResponse(res, `This job is used by ${inUse} payment(s). Deactivate it instead of deleting.`, 400);
    }
    await jobRate.destroy();
    return successResponse(res, null, "Job rate deleted");
  } catch (err) {
    next(err);
  }
};

// ══════════════════════════════════════════════════════════════
// PAYMENT HISTORY YA FUNDI (projects zote)
// GET /technicians/:technicianId/payments?projectId=
// ══════════════════════════════════════════════════════════════
exports.getTechnicianPayments = async (req, res, next) => {
  try {
    const { technicianId } = req.params;
    const technician = await Technician.findByPk(technicianId, { attributes: ["id", "name", "phone"] });
    if (!technician) return errorResponse(res, "Technician not found", 404);

    const where = { paidToId: technicianId };
    if (req.query.projectId) where.projectId = req.query.projectId;

    const payments = await Payment.findAll({
      where,
      include: [
        { model: Project, as: "project", attributes: ["id", "name", "projectCode"] },
        { model: Activity, as: "activity", attributes: ["id", "name"] },
        { model: JobRate, as: "jobRate", attributes: ["id", "title", "unit"] },
      ],
      order: [["date", "DESC"], ["createdAt", "DESC"]],
    });

    const total = payments.reduce((s, p) => s + num(p.amount), 0);
    const paid = payments.filter((p) => p.status === "Paid").reduce((s, p) => s + num(p.amount), 0);

    return successResponse(res, {
      technician,
      payments,
      summary: {
        count: payments.length,
        total: round2(total),
        paid: round2(paid),
        outstanding: round2(total - paid),
      },
    });
  } catch (err) {
    next(err);
  }
};

// ══════════════════════════════════════════════════════════════
// MATERIAL TRANSACTIONS — full movement of one material in a project
// GET /projects/:projectId/finance/material-budget/product/:productId/transactions
//
// requested  — requisition lines (who requested / reviewed / approved, site)
// ordered    — LPO lines (who prepared / approved, supplier, price)
// in         — store receipts (who received, from which LPO / supplier)
// out        — store issues (who issued it, WHO IT WAS GIVEN TO = requester, site)
// ══════════════════════════════════════════════════════════════
exports.getMaterialTransactions = async (req, res, next) => {
  try {
    const { projectId, productId } = req.params;
    const { Requisition, RequisitionItem, Supplier, User } = require("../models/index");
    const { ProjectStoreItem, StoreTransaction } = require("../models/store.model");

    const product = await Product.findByPk(productId, {
      attributes: ["id", "name", "code", "unitPrice"],
      include: [{ model: Unit, as: "uom", attributes: ["id", "name", "abbreviation"] }],
    });
    if (!product) return errorResponse(res, "Material not found", 404);

    // Lines without a productId are matched by name (older records)
    const sameProduct = { [Op.or]: [{ productId }, { productId: null, description: product.name }] };

    const budget = await MaterialBudget.findOne({ where: { projectId, productId }, include: [PRODUCT_INCLUDE] });
    const { used } = await usageByProduct(projectId);
    const line = budget ? buildLine(budget, used[productId]) : null;

    const [rns, lpos, txs, storeItem] = await Promise.all([
      Requisition.findAll({
        where: { projectId },
        include: [{ model: RequisitionItem, as: "items", where: sameProduct, required: true }],
        order: [["date", "ASC"]],
      }),
      LocalPurchaseOrder.findAll({
        where: { projectId },
        include: [
          { model: LPOItem, as: "items", where: sameProduct, required: true },
          { model: Supplier, as: "supplier", attributes: ["id", "name", "phone"] },
        ],
        order: [["date", "ASC"]],
      }),
      StoreTransaction.findAll({ where: { projectId, ...sameProduct }, order: [["createdAt", "ASC"]] }),
      ProjectStoreItem.findOne({ where: { projectId, ...sameProduct } }),
    ]);

    // People
    const ids = new Set();
    rns.forEach((r) => [r.requestedById, r.reviewedById, r.approvedById, r.issuedById].forEach((x) => x && ids.add(x)));
    lpos.forEach((l) => [l.preparedById, l.approvedById].forEach((x) => x && ids.add(x)));
    txs.forEach((t) => t.performedById && ids.add(t.performedById));
    const users = ids.size
      ? await User.findAll({ where: { id: [...ids] }, attributes: ["id", "firstName", "lastName", "jobTitle"] })
      : [];
    const person = (id) => {
      const u = users.find((x) => x.id === id);
      return u ? { id: u.id, name: `${u.firstName || ""} ${u.lastName || ""}`.trim(), jobTitle: u.jobTitle || null } : null;
    };

    const rnById = Object.fromEntries(rns.map((r) => [r.id, r]));
    const lpoById = Object.fromEntries(lpos.map((l) => [l.id, l]));
    const priced = ["sent", "partial", "received", "invoiced", "paid"];
    const events = [];

    for (const r of rns) {
      for (const it of r.items) {
        events.push({
          kind: "requested",
          date: r.date || r.createdAt,
          at: r.submittedAt || r.createdAt,
          ref: r.requisitionNo,
          refId: r.id,
          status: r.status,
          qty: round2(it.quantityOrdered),
          issuedQty: round2(it.quantityIssued),
          unit: it.unit,
          site: r.siteLocation || null,
          designation: r.designation || null,
          requestedBy: person(r.requestedById),
          reviewedBy: person(r.reviewedById),
          approvedBy: person(r.approvedById),
          issuedBy: person(r.issuedById),
          note: r.status === "rejected" ? r.rejectionReason : null,
        });
      }
    }

    for (const l of lpos) {
      for (const it of l.items) {
        const hasPrice = priced.includes(l.status) || num(it.unitPrice) > 0;
        events.push({
          kind: "ordered",
          date: l.date || l.createdAt,
          at: l.createdAt,
          ref: l.lpoNo,
          refId: l.id,
          status: l.status,
          qty: round2(it.quantity),
          receivedQty: round2(it.quantityReceived),
          unit: it.unit,
          unitPrice: hasPrice ? round2(it.unitPrice) : null,
          amount: hasPrice ? round2(it.amount) : null,
          supplier: l.supplier ? { id: l.supplier.id, name: l.supplier.name, phone: l.supplier.phone } : null,
          preparedBy: person(l.preparedById),
          approvedBy: person(l.approvedById),
          requisitionNo: l.requisitionId && rnById[l.requisitionId] ? rnById[l.requisitionId].requisitionNo : null,
        });
      }
    }

    const IN_LABEL = {
      lpo_receive: "Received from supplier",
      direct_receive: "Received from supplier",
      transfer_in: "Transferred in (central store)",
      return_to_store: "Returned from site",
      adjustment_in: "Stock adjustment (+)",
    };
    const OUT_LABEL = {
      rn_issue: "Issued to site",
      worker_issue: "Issued to worker",
      transfer_out: "Transferred out",
      return_to_central: "Returned to central store",
      adjustment_out: "Stock adjustment (−)",
    };
    for (const t of txs) {
      if (t.storeType !== "project") continue; // central-store legs belong to the central store ledger
      const rn = t.referenceType === "requisition" ? rnById[t.referenceId] : null;
      const lpo = t.referenceType === "lpo" ? lpoById[t.referenceId] : null;
      const base = {
        at: t.createdAt,
        date: t.createdAt,
        // a worker issue stores the worker's name as reference — shown as "given to" instead
        ref: t.referenceType === "technician" ? null : t.referenceNo || null,
        refId: t.referenceId || null,
        refType: t.referenceType || null,
        unit: t.unit,
        balanceAfter: round2(t.balanceAfter),
        unitCost: t.unitCost != null ? round2(t.unitCost) : null,
        notes: t.notes || null,
        transactionType: t.transactionType,
      };
      if (num(t.quantityIn) > 0) {
        events.push({
          ...base,
          kind: "in",
          label: t.transactionType === "rn_issue" ? "Transferred in (central store)" : IN_LABEL[t.transactionType] || "Stock in",
          qty: round2(t.quantityIn),
          receivedBy: person(t.performedById),
          supplier: lpo?.supplier ? { id: lpo.supplier.id, name: lpo.supplier.name } : null,
          // a central → issue pair stores in & out on one row; show the balance before the issue
          balanceAfter: num(t.quantityOut) > 0 ? round2(num(t.balanceAfter) + num(t.quantityOut)) : base.balanceAfter,
        });
      }
      if (num(t.quantityOut) > 0) {
        events.push({
          ...base,
          kind: "out",
          label: OUT_LABEL[t.transactionType] || "Stock out",
          qty: round2(t.quantityOut),
          issuedBy: person(t.performedById),
          // goods go to the requester (requisition) or straight to a worker
          givenTo: rn
            ? person(rn.requestedById)
            : t.referenceType === "technician"
              ? { id: t.referenceId, name: t.referenceNo, jobTitle: "Technician / worker" }
              : null,
          designation: rn?.designation || null,
          site: rn?.siteLocation || null,
        });
      }
    }

    const ORDER = { requested: 0, ordered: 1, in: 2, out: 3 };
    events.sort((a, b) => new Date(a.date) - new Date(b.date) || ORDER[a.kind] - ORDER[b.kind] || new Date(a.at) - new Date(b.at));

    const sum = (kind, f = "qty", pred = () => true) => round2(events.filter((e) => e.kind === kind && pred(e)).reduce((s, e) => s + num(e[f]), 0));
    const totals = {
      requested: sum("requested", "qty", (e) => !["rejected", "cancelled"].includes(e.status)),
      ordered: sum("ordered", "qty", (e) => e.status !== "cancelled"),
      orderedAmount: sum("ordered", "amount", (e) => e.status !== "cancelled"),
      received: sum("in"),
      issued: sum("out"),
      inStore: storeItem ? round2(storeItem.quantity) : round2(sum("in") - sum("out")),
      requisitions: new Set(events.filter((e) => e.kind === "requested").map((e) => e.refId)).size,
      lpos: new Set(events.filter((e) => e.kind === "ordered").map((e) => e.refId)).size,
    };

    return successResponse(res, {
      product: { id: product.id, name: product.name, code: product.code, unit: line?.unit || product.uom?.name || "" },
      budget: line,
      totals,
      events,
    });
  } catch (err) {
    next(err);
  }
};
