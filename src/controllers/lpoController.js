const {
  LocalPurchaseOrder,
  LPOItem,
  LPOComment,
} = require("../models/lpo.model");
const { workflowContext, applyRelevance, withActions, isRelevant, stepEnabled } = require("../utils/workflow");
const { Requisition, RequisitionItem } = require("../models/requisition.model");
const { User, Supplier, Project, Activity } = require("../models/index");
const {
  successResponse,
  errorResponse,
  paginatedResponse,
  getPagination,
} = require("../utils/response");
const { audit } = require("../utils/audit");
const { Op } = require("sequelize");

// ── Sync tables ONCE on startup ───────────────────────────────────────────────
// let tablesReady = false;
// const ensureTables = async () => {
//   if (tablesReady) return;
//   await LocalPurchaseOrder.sync({ alter: true });
//   await LPOItem.sync({ alter: true });
//   await LPOComment.sync({ alter: true });
//   tablesReady = true;
// };
// ensureTables().catch(console.error);

// Common includes
const LPO_INCLUDES = [
  {
    model: User,
    as: "preparedBy",
    attributes: ["id", "firstName", "lastName", "jobTitle"],
  },
  {
    model: User,
    as: "approvedBy",
    attributes: ["id", "firstName", "lastName"],
  },
  {
    model: Supplier,
    as: "supplier",
    attributes: ["id", "name", "email", "phone", "address", "taxNumber"],
  },
  { model: LPOItem, as: "items", order: [["serialNo", "ASC"]] },
  {
    model: Requisition,
    as: "requisition",
    attributes: ["id", "requisitionNo", "siteLocation", "status"],
  },
  // for the printable LPO (preview / PDF / Excel)
  { model: Project, as: "project", attributes: ["id", "name", "projectCode", "location"] },
  { model: Activity, as: "activity", attributes: ["id", "name"] },
];

const generateLPONo = async () => {
  const year = new Date().getFullYear();
  const count = await LocalPurchaseOrder.count();
  return `LPO-${year}-${String(count + 1).padStart(3, "0")}`;
};

const calculateTotals = (items, taxRate = 18) => {
  const subtotal = items.reduce(
    (sum, item) => sum + parseFloat(item.amount || 0),
    0,
  );
  const tax = (subtotal * taxRate) / 100;
  return { subtotal, tax, total: subtotal + tax };
};

// Prices are NOT entered when an LPO is drafted — the supplier's prices are
// known when the LPO is sent, so they are entered at "Mark as Sent" (and can
// be corrected afterwards with PUT …/prices). Until then items are 0.
const priceOf = (v) => {
  const n = parseFloat(String(v ?? "").replace(/,/g, ""));
  return Number.isFinite(n) && n >= 0 ? n : 0;
};

// Statuses in which prices may be entered / corrected
const PRICE_EDITABLE = ["approved", "sent", "partial", "received"];

/**
 * Applies unit prices ({ [itemId]: price }) and optionally a new VAT rate,
 * recomputing item amounts and LPO totals. Returns the items.
 */
const applyPrices = async (lpo, prices = {}, taxRate) => {
  const items = await LPOItem.findAll({ where: { lpoId: lpo.id }, order: [["serialNo", "ASC"]] });
  for (const item of items) {
    if (prices[item.id] === undefined || prices[item.id] === null || prices[item.id] === "") continue;
    const unitPrice = priceOf(prices[item.id]);
    await item.update({ unitPrice, amount: parseFloat(item.quantity) * unitPrice });
  }
  const rate = taxRate === undefined || taxRate === null || taxRate === "" ? parseFloat(lpo.taxRate) : priceOf(taxRate);
  const { subtotal, tax, total } = calculateTotals(items, rate);
  await lpo.update({ taxRate: rate, subtotal, tax, total });
  return items;
};

// ── GET /api/projects/:projectId/lpos ─────────────────────────────────────
exports.listLPOs = async (req, res, next) => {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const { status, search, supplierId } = req.query;
    const where = { projectId: req.params.projectId };
    if (status) where.status = status;
    if (supplierId) where.supplierId = supplierId;
    if (search) where[Op.or] = [{ lpoNo: { [Op.like]: `%${search}%` } }];

    const ctx = await workflowContext(req, req.params.projectId);
    applyRelevance(where, "lpo", ctx);
    const { count, rows } = await LocalPurchaseOrder.findAndCountAll({
      where,
      include: [
        {
          model: User,
          as: "preparedBy",
          attributes: ["id", "firstName", "lastName"],
        },
        { model: Supplier, as: "supplier", attributes: ["id", "name"] },
        { model: LPOItem, as: "items" },
        {
          model: Requisition,
          as: "requisition",
          attributes: ["id", "requisitionNo", "siteLocation", "status"],
        },
      ],
      order: [["createdAt", "DESC"]],
      limit,
      offset,
    });
    return paginatedResponse(res, await withActions("lpo", rows, ctx), count, page, limit);
  } catch (err) {
    next(err);
  }
};

// ── GET /api/projects/:projectId/lpos/:lpoId ──────────────────────────────
exports.getLPO = async (req, res, next) => {
  try {
    const lpo = await LocalPurchaseOrder.findOne({
      where: { id: req.params.lpoId, projectId: req.params.projectId },
      include: [
        ...LPO_INCLUDES,
        {
          model: LPOComment,
          as: "comments",
          include: [
            {
              model: User,
              as: "user",
              attributes: ["id", "firstName", "lastName", "avatar", "jobTitle"],
            },
          ],
          order: [["createdAt", "ASC"]],
        },
      ],
    });
    if (!lpo) return errorResponse(res, "LPO not found", 404);
    const ctx = await workflowContext(req, req.params.projectId);
    if (!(await isRelevant("lpo", lpo.id, ctx))) return errorResponse(res, "This LPO is not assigned to you", 403);
    return successResponse(res, { lpo: (await withActions("lpo", [lpo], ctx))[0] });
  } catch (err) {
    next(err);
  }
};

// ── POST /api/projects/:projectId/lpos ────────────────────────────────────
exports.createLPO = async (req, res, next) => {
  try {
    const {
      activityId,
      supplierId,
      requisitionId,
      date,
      deliveryDate,
      deliveryAddress,
      currency,
      taxRate,
      paymentTerms,
      notes,
      items,
    } = req.body;
    if (!supplierId) return errorResponse(res, "supplierId is required", 400);
    if (!items?.length)
      return errorResponse(res, "At least one item is required", 400);

    const supplier = await Supplier.findByPk(supplierId);
    if (!supplier) return errorResponse(res, "Supplier not found", 404);

    if (!activityId) return errorResponse(res, "Activity is required", 400);
    const activity = await Activity.findOne({
      where: { id: activityId, projectId: req.params.projectId },
    });
    if (!activity) return errorResponse(res, "Activity not found for this project", 404);

    const itemsWithAmount = items.map((item, idx) => ({
      serialNo: idx + 1,
      productId: item.productId || null,
      description: item.description,
      unit: item.unit || "",
      quantity: parseFloat(item.quantity),
      unitPrice: priceOf(item.unitPrice),
      amount: parseFloat(item.quantity) * priceOf(item.unitPrice),
      quantityReceived: 0,
      requisitionItemId: item.requisitionItemId || null,
      notes: item.notes || "",
    }));

    const { subtotal, tax, total } = calculateTotals(
      itemsWithAmount,
      taxRate || 18,
    );
    const lpoNo = await generateLPONo();

    const lpo = await LocalPurchaseOrder.create({
      lpoNo,
      projectId: req.params.projectId,
      supplierId,
      activityId,
      requisitionId: requisitionId || null,
      preparedById: req.userId,
      date: date || new Date().toISOString().split("T")[0],
      deliveryDate,
      deliveryAddress,
      currency: currency || "TZS",
      taxRate: taxRate || 18,
      subtotal,
      tax,
      total,
      paymentTerms,
      notes,
      status: "draft",
    });

    await LPOItem.bulkCreate(
      itemsWithAmount.map((item) => ({ ...item, lpoId: lpo.id })),
    );
    await audit({
      userId: req.userId,
      action: "create_lpo",
      resource: "lpo",
      resourceId: lpo.id,
      req,
      projectId: req.params.projectId,
    });

    const full = await LocalPurchaseOrder.findByPk(lpo.id, {
      include: LPO_INCLUDES,
    });
    return successResponse(res, { lpo: full }, "LPO created", 201);
  } catch (err) {
    next(err);
  }
};

// ── POST /api/projects/:projectId/lpos/from-requisition/:reqId ────────────
exports.createFromRequisition = async (req, res, next) => {
  try {
    const rn = await Requisition.findOne({
      where: { id: req.params.reqId, projectId: req.params.projectId },
      include: [{ model: RequisitionItem, as: "items" }],
    });
    if (!rn) return errorResponse(res, "Requisition not found", 404);

    const {
      supplierId,
      activityId,
      unitPrices,
      deliveryDate,
      deliveryAddress,
      taxRate,
      paymentTerms,
      notes,
    } = req.body;
    if (!supplierId) return errorResponse(res, "supplierId is required", 400);

    const prices = unitPrices || {};
    const itemsWithAmount = rn.items.map((item, idx) => {
      const unitPrice = priceOf(prices[item.id] ?? item.unitPrice);
      return {
        serialNo: idx + 1,
        productId: item.productId || null,
        description: item.description,
        unit: item.unit,
        quantity: parseFloat(item.quantityOrdered),
        unitPrice,
        amount: parseFloat(item.quantityOrdered) * unitPrice,
        quantityReceived: 0,
        requisitionItemId: item.id,
        notes: item.notes || "",
      };
    });

    const { subtotal, tax, total } = calculateTotals(
      itemsWithAmount,
      taxRate || 18,
    );
    const lpoNo = await generateLPONo();

    const lpo = await LocalPurchaseOrder.create({
      lpoNo,
      projectId: req.params.projectId,
      supplierId,
      activityId: activityId || null,
      requisitionId: rn.id,
      preparedById: req.userId,
      date: new Date().toISOString().split("T")[0],
      deliveryDate,
      deliveryAddress: deliveryAddress || rn.siteLocation,
      currency: "TZS",
      taxRate: taxRate || 18,
      subtotal,
      tax,
      total,
      paymentTerms,
      notes,
      status: "draft",
    });

    await LPOItem.bulkCreate(
      itemsWithAmount.map((item) => ({ ...item, lpoId: lpo.id })),
    );
    await LPOComment.create({
      lpoId: lpo.id,
      userId: req.userId,
      step: "created",
      comment: `LPO created from Requisition ${rn.requisitionNo}`,
    });
    await audit({
      userId: req.userId,
      action: "create_lpo_from_rn",
      resource: "lpo",
      resourceId: lpo.id,
      req,
      projectId: req.params.projectId,
    });

    const full = await LocalPurchaseOrder.findByPk(lpo.id, {
      include: LPO_INCLUDES,
    });
    return successResponse(
      res,
      { lpo: full },
      `LPO created from ${rn.requisitionNo}`,
      201,
    );
  } catch (err) {
    next(err);
  }
};

// ── PUT /api/projects/:projectId/lpos/:lpoId ──────────────────────────────
exports.updateLPO = async (req, res, next) => {
  try {
    const lpo = await LocalPurchaseOrder.findOne({
      where: { id: req.params.lpoId, projectId: req.params.projectId },
    });
    if (!lpo) return errorResponse(res, "LPO not found", 404);
    if (lpo.status !== "draft")
      return errorResponse(res, "Only draft LPOs can be edited", 400);

    const { items, taxRate, ...rest } = req.body;
    if (items?.length) {
      const itemsWithAmount = items.map((item, idx) => ({
        lpoId: lpo.id,
        serialNo: idx + 1,
        productId: item.productId || null,
        description: item.description,
        unit: item.unit || "",
        quantity: parseFloat(item.quantity),
        unitPrice: priceOf(item.unitPrice),
        amount: parseFloat(item.quantity) * priceOf(item.unitPrice),
        quantityReceived: item.quantityReceived || 0,
        requisitionItemId: item.requisitionItemId || null,
        notes: item.notes || "",
      }));
      const { subtotal, tax, total } = calculateTotals(
        itemsWithAmount,
        taxRate || lpo.taxRate,
      );
      await LPOItem.destroy({ where: { lpoId: lpo.id } });
      await LPOItem.bulkCreate(itemsWithAmount);
      await lpo.update({
        ...rest,
        taxRate: taxRate || lpo.taxRate,
        subtotal,
        tax,
        total,
      });
    } else {
      await lpo.update(rest);
    }

    const full = await LocalPurchaseOrder.findByPk(lpo.id, {
      include: LPO_INCLUDES,
    });
    return successResponse(res, { lpo: full }, "LPO updated");
  } catch (err) {
    next(err);
  }
};

// ── POST .../submit ────────────────────────────────────────────────────────
exports.submitLPO = async (req, res, next) => {
  try {
    const lpo = await LocalPurchaseOrder.findOne({
      where: { id: req.params.lpoId, projectId: req.params.projectId },
    });
    if (!lpo) return errorResponse(res, "LPO not found", 404);
    if (lpo.status !== "draft")
      return errorResponse(res, "Only draft LPOs can be submitted", 400);
    await lpo.update({ status: "submitted", submittedAt: new Date() });
    await LPOComment.create({
      lpoId: lpo.id,
      userId: req.userId,
      step: "submitted",
      comment: req.body.comment || "LPO submitted for approval.",
    });
    await audit({
      userId: req.userId,
      action: "submit_lpo",
      resource: "lpo",
      resourceId: lpo.id,
      req,
    });
    return successResponse(res, { lpo }, "LPO submitted");
  } catch (err) {
    next(err);
  }
};

// ── POST .../approve ───────────────────────────────────────────────────────
exports.approveLPO = async (req, res, next) => {
  try {
    const lpo = await LocalPurchaseOrder.findOne({
      where: { id: req.params.lpoId, projectId: req.params.projectId },
    });
    if (!lpo) return errorResponse(res, "LPO not found", 404);
    if (lpo.status !== "submitted")
      return errorResponse(res, "Only submitted LPOs can be approved", 400);
    await lpo.update({
      status: "approved",
      approvedAt: new Date(),
      approvedById: req.userId,
    });
    await LPOComment.create({
      lpoId: lpo.id,
      userId: req.userId,
      step: "approved",
      comment: req.body.comment || "LPO approved.",
    });
    await audit({
      userId: req.userId,
      action: "approve_lpo",
      resource: "lpo",
      resourceId: lpo.id,
      req,
    });
    return successResponse(res, { lpo }, "LPO approved");
  } catch (err) {
    next(err);
  }
};

// ── PUT .../prices ─────────────────────────────────────────────────────────
// Enter / correct unit prices (and VAT) from approval onwards.
exports.updatePrices = async (req, res, next) => {
  try {
    const lpo = await LocalPurchaseOrder.findOne({
      where: { id: req.params.lpoId, projectId: req.params.projectId },
    });
    if (!lpo) return errorResponse(res, "LPO not found", 404);
    if (!PRICE_EDITABLE.includes(lpo.status))
      return errorResponse(res, `Prices can't be changed while the LPO is ${lpo.status}`, 400);
    const before = { subtotal: lpo.subtotal, tax: lpo.tax, total: lpo.total, taxRate: lpo.taxRate };
    await applyPrices(lpo, req.body.prices || {}, req.body.taxRate);
    await LPOComment.create({
      lpoId: lpo.id,
      userId: req.userId,
      step: "prices",
      comment: req.body.comment || `Prices updated — total ${Number(lpo.total).toLocaleString()} ${lpo.currency || "TZS"}.`,
      isInternal: true,
    });
    await audit({
      userId: req.userId,
      action: "update_lpo_prices",
      resource: "lpo",
      resourceId: lpo.id,
      oldValues: before,
      newValues: { subtotal: lpo.subtotal, tax: lpo.tax, total: lpo.total, taxRate: lpo.taxRate },
      req,
      projectId: req.params.projectId,
    });
    const full = await LocalPurchaseOrder.findByPk(lpo.id, { include: LPO_INCLUDES });
    return successResponse(res, { lpo: full }, "Prices updated");
  } catch (err) {
    next(err);
  }
};

// ── POST .../send ──────────────────────────────────────────────────────────
exports.sendLPO = async (req, res, next) => {
  try {
    const lpo = await LocalPurchaseOrder.findOne({
      where: { id: req.params.lpoId, projectId: req.params.projectId },
    });
    if (!lpo) return errorResponse(res, "LPO not found", 404);
    if (lpo.status !== "approved")
      return errorResponse(res, "Only approved LPOs can be sent", 400);
    // Supplier prices are entered here — check first, so a refused send saves nothing
    const prices = req.body.prices || {};
    const current = await LPOItem.findAll({ where: { lpoId: lpo.id }, order: [["serialNo", "ASC"]] });
    const unpriced = current.filter((i) => !(priceOf(prices[i.id] ?? i.unitPrice) > 0));
    if (unpriced.length)
      return errorResponse(
        res,
        `Enter the unit price for every item before sending (${unpriced.map((i) => i.description).slice(0, 3).join(", ")}${unpriced.length > 3 ? "…" : ""})`,
        400,
      );
    await applyPrices(lpo, prices, req.body.taxRate);
    await lpo.update({ status: "sent", sentAt: new Date() });
    await LPOComment.create({
      lpoId: lpo.id,
      userId: req.userId,
      step: "sent",
      comment: req.body.comment || "LPO sent to supplier.",
    });
    await audit({
      userId: req.userId,
      action: "send_lpo",
      resource: "lpo",
      resourceId: lpo.id,
      req,
    });
    return successResponse(res, { lpo }, "LPO sent");
  } catch (err) {
    next(err);
  }
};

// ── POST .../receive ───────────────────────────────────────────────────────
// exports.receiveLPO = async (req, res, next) => {
//   try {
//     const lpo = await LocalPurchaseOrder.findOne({
//       where: { id: req.params.lpoId, projectId: req.params.projectId },
//       include: [{ model: LPOItem, as: "items" }],
//     });
//     if (!lpo) return errorResponse(res, "LPO not found", 404);
//     if (!["sent", "partial"].includes(lpo.status))
//       return errorResponse(res, "LPO must be sent before receiving", 400);

//     const { receivedItems, comment } = req.body;
//     if (receivedItems?.length) {
//       for (const ri of receivedItems) {
//         await LPOItem.update(
//           { quantityReceived: ri.quantityReceived },
//           { where: { id: ri.id, lpoId: lpo.id } },
//         );
//       }
//     }

//     const updatedItems = await LPOItem.findAll({ where: { lpoId: lpo.id } });
//     const allReceived = updatedItems.every(
//       (i) => parseFloat(i.quantityReceived) >= parseFloat(i.quantity),
//     );
//     const newStatus = allReceived ? "received" : "partial";

//     await lpo.update({
//       status: newStatus,
//       receivedAt: allReceived ? new Date() : null,
//     });
//     await LPOComment.create({
//       lpoId: lpo.id,
//       userId: req.userId,
//       step: newStatus,
//       comment:
//         comment ||
//         (allReceived ? "All items received." : "Partial delivery received."),
//     });
//     await audit({
//       userId: req.userId,
//       action: "receive_lpo",
//       resource: "lpo",
//       resourceId: lpo.id,
//       req,
//     });
//     // ── Auto-update Project Store ──────────────────────────────
//     try {
//       const {
//         ProjectStoreItem,
//         StoreTransaction,
//       } = require("../models/store.model");
//       const { Op } = require("sequelize");
//       const receivedLpoItems = await LPOItem.findAll({
//         where: { lpoId: lpo.id },
//       });

//       for (const item of receivedLpoItems) {
//         const qty = parseFloat(item.quantityReceived) || 0;
//         if (qty <= 0) continue;

//         let storeItem = await ProjectStoreItem.findOne({
//           where: {
//             projectId: lpo.projectId,
//             [Op.or]: [
//               ...(item.productId ? [{ productId: item.productId }] : []),
//               { description: item.description },
//             ],
//           },
//         });

//         if (!storeItem) {
//           storeItem = await ProjectStoreItem.create({
//             projectId: lpo.projectId,
//             productId: item.productId || null,
//             description: item.description,
//             unit: item.unit,
//             quantity: 0,
//             unitCost: item.unitPrice,
//           });
//         }

//         const newQty = parseFloat(storeItem.quantity) + qty;
//         await storeItem.update({ quantity: newQty });

//         await StoreTransaction.create({
//           storeType: "project",
//           storeItemId: storeItem.id,
//           projectId: lpo.projectId,
//           productId: item.productId || null,
//           description: item.description,
//           unit: item.unit,
//           quantityIn: qty,
//           quantityOut: 0,
//           balanceAfter: newQty,
//           unitCost: item.unitPrice,
//           transactionType: "lpo_receive",
//           referenceType: "lpo",
//           referenceId: lpo.id,
//           referenceNo: lpo.lpoNo,
//           performedById: req.userId,
//         });

//         console.log(
//           `Store updated: ${item.description} +${qty} → balance: ${newQty}`,
//         );
//       }
//     } catch (storeErr) {
//       console.error("Store update error:", storeErr.message);
//     }

//     return successResponse(
//       res,
//       { lpo, status: newStatus },
//       allReceived
//         ? "All items received & store updated"
//         : "Partial delivery recorded & store updated",
//     );
//   } catch (err) {
//     next(err);
//   }
// };
// Replace the entire receiveLPO function in lpoController.js

exports.receiveLPO = async (req, res, next) => {
  try {
    const lpo = await LocalPurchaseOrder.findOne({
      where: { id: req.params.lpoId, projectId: req.params.projectId },
      include: [{ model: LPOItem, as: 'items' }],
    });
    if (!lpo) return errorResponse(res, 'LPO not found', 404);
    // "Send to supplier" can be switched off in Workflow Settings → receive straight after approval
    const receivable = stepEnabled('lpo', 'send') ? ['sent', 'partial'] : ['approved', 'sent', 'partial'];
    if (!receivable.includes(lpo.status))
      return errorResponse(res, 'LPO must be sent before receiving', 400);

    const { receivedItems, comment } = req.body;
    // quantityReceived from the client is the CUMULATIVE received amount —
    // remember what was already received so the store only gets the new delta
    const previouslyReceived = Object.fromEntries(
      (lpo.items || []).map((i) => [i.id, parseFloat(i.quantityReceived) || 0]),
    );
    if (receivedItems?.length) {
      for (const ri of receivedItems) {
        await LPOItem.update(
          { quantityReceived: ri.quantityReceived },
          { where: { id: ri.id, lpoId: lpo.id } },
        );
      }
    }

    // Fetch updated items WITH productId explicitly
    const updatedItems = await LPOItem.findAll({
      where: { lpoId: lpo.id },
      attributes: ['id', 'description', 'unit', 'quantity', 'quantityReceived', 'unitPrice', 'productId', 'requisitionItemId'],
    });

    const allReceived = updatedItems.every(
      (i) => parseFloat(i.quantityReceived) >= parseFloat(i.quantity),
    );
    const newStatus = allReceived ? 'received' : 'partial';

    await lpo.update({
      status: newStatus,
      receivedAt: allReceived ? new Date() : null,
    });
    await LPOComment.create({
      lpoId: lpo.id,
      userId: req.userId,
      step: newStatus,
      comment: comment || (allReceived ? 'All items received.' : 'Partial delivery received.'),
    });
    await audit({
      userId: req.userId,
      action: 'receive_lpo',
      resource: 'lpo',
      resourceId: lpo.id,
      req,
    });

    // ── Auto-update Project Store ──────────────────────────────
    try {
      const { ProjectStoreItem, StoreTransaction } = require('../models/store.model');
      const { Op } = require('sequelize');

      for (const item of updatedItems) {
        // only what arrived in THIS delivery (a 2nd partial delivery used to re-add the 1st)
        const qty = (parseFloat(item.quantityReceived) || 0) - (previouslyReceived[item.id] || 0);
        if (qty <= 0) continue;

        const orConditions = [];
        if (item.productId) orConditions.push({ productId: item.productId });
        orConditions.push({ description: item.description });

        let storeItem = await ProjectStoreItem.findOne({
          where: {
            projectId: lpo.projectId,
            [Op.or]: orConditions,
          },
        });

        if (!storeItem) {
          storeItem = await ProjectStoreItem.create({
            projectId: lpo.projectId,
            productId: item.productId || null,
            description: item.description,
            unit: item.unit,
            quantity: 0,
            unitCost: item.unitPrice,
          });
        } else if (item.productId && !storeItem.productId) {
          // Update productId if missing
          await storeItem.update({ productId: item.productId });
        }

        const newQty = parseFloat(storeItem.quantity) + qty;
        await storeItem.update({ quantity: newQty });

        await StoreTransaction.create({
          storeType: 'project',
          storeItemId: storeItem.id,
          projectId: lpo.projectId,
          productId: item.productId || null,
          description: item.description,
          unit: item.unit,
          quantityIn: qty,
          quantityOut: 0,
          balanceAfter: newQty,
          unitCost: item.unitPrice,
          transactionType: 'lpo_receive',
          referenceType: 'lpo',
          referenceId: lpo.id,
          referenceNo: lpo.lpoNo,
          performedById: req.userId,
        });

        console.log(`Store updated: ${item.description} (${item.productId || 'no-product'}) +${qty} → balance: ${newQty}`);
      }
    } catch (storeErr) {
      console.error('Store update error:', storeErr.message);
    }

    // ── Update Requisition status to completed if linked ────────
    try {
      if (lpo.requisitionId) {
        const { Requisition } = require('../models/requisition.model');
        const rn = await Requisition.findByPk(lpo.requisitionId);
        if (rn && rn.status === 'issued') {
          await rn.update({ status: 'completed' });
          console.log(`Requisition ${rn.requisitionNo} marked as completed`);
        }
      }
    } catch (rnErr) {
      console.error('Requisition update error:', rnErr.message);
    }

    return successResponse(
      res,
      { lpo, status: newStatus },
      allReceived ? 'All items received & store updated' : 'Partial delivery recorded & store updated',
    );
  } catch (err) {
    next(err);
  }
};

// ── POST .../cancel ────────────────────────────────────────────────────────
exports.cancelLPO = async (req, res, next) => {
  try {
    const lpo = await LocalPurchaseOrder.findOne({
      where: { id: req.params.lpoId, projectId: req.params.projectId },
    });
    if (!lpo) return errorResponse(res, "LPO not found", 404);
    if (["received", "paid", "cancelled"].includes(lpo.status))
      return errorResponse(res, "Cannot cancel this LPO", 400);
    await lpo.update({ status: "cancelled" });
    await LPOComment.create({
      lpoId: lpo.id,
      userId: req.userId,
      step: "cancelled",
      comment: req.body.reason || "LPO cancelled.",
    });
    return successResponse(res, { lpo }, "LPO cancelled");
  } catch (err) {
    next(err);
  }
};

// ── POST .../comments ──────────────────────────────────────────────────────
exports.addComment = async (req, res, next) => {
  try {
    const lpo = await LocalPurchaseOrder.findOne({
      where: { id: req.params.lpoId, projectId: req.params.projectId },
    });
    if (!lpo) return errorResponse(res, "LPO not found", 404);
    if (!req.body.comment)
      return errorResponse(res, "Comment is required", 400);
    const comment = await LPOComment.create({
      lpoId: lpo.id,
      userId: req.userId,
      step: lpo.status,
      comment: req.body.comment,
      isInternal: req.body.isInternal || false,
    });
    const full = await LPOComment.findByPk(comment.id, {
      include: [
        {
          model: User,
          as: "user",
          attributes: ["id", "firstName", "lastName", "avatar", "jobTitle"],
        },
      ],
    });
    return successResponse(res, { comment: full }, "Comment added", 201);
  } catch (err) {
    next(err);
  }
};

// ── DELETE /api/projects/:projectId/lpos/:lpoId ───────────────────────────
exports.deleteLPO = async (req, res, next) => {
  try {
    const lpo = await LocalPurchaseOrder.findOne({
      where: { id: req.params.lpoId, projectId: req.params.projectId },
    });
    if (!lpo) return errorResponse(res, "LPO not found", 404);
    if (!["draft", "cancelled"].includes(lpo.status))
      return errorResponse(
        res,
        "Only draft or cancelled LPOs can be deleted",
        400,
      );
    await LPOItem.destroy({ where: { lpoId: lpo.id } });
    await LPOComment.destroy({ where: { lpoId: lpo.id } });
    await lpo.destroy();
    await audit({
      userId: req.userId,
      action: "delete_lpo",
      resource: "lpo",
      resourceId: req.params.lpoId,
      req,
    });
    return successResponse(res, null, "LPO deleted");
  } catch (err) {
    next(err);
  }
};
