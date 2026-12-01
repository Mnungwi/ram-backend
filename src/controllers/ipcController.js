const { Op } = require("sequelize");
const { sequelize, PaymentCertificate, IPCReceipt, Project } = require("../models/index");
const { IPC_STATUS } = require("../models/ipc.model");
const { successResponse, errorResponse } = require("../utils/response");

// ============================================================================
// IPC — Interim Payment Certificates (malipo ya awamu kutoka kwa mteja)
//
//   gross      = workDone + materialsOnSite
//   retention  = gross × retentionPct %
//   subtotal   = gross − retention + retentionRelease − advanceRecovery − otherDeductions
//   VAT        = subtotal × vatPct %
//   net        = subtotal + VAT            (kiasi ambacho mteja anapaswa kulipa)
//   received   = Σ receipts ;  balance = net − received
// ============================================================================

const r2 = (n) => Math.round((+n || 0) * 100) / 100;
const num = (v) => (v === undefined || v === null || v === "" ? 0 : parseFloat(v) || 0);

// Hali zinazohesabika kama "zimethibitishwa" (zinaingia kwenye certified totals)
const CERTIFIED_STATES = ["Certified", "Partially Paid", "Paid"];

function compute(v) {
  const workDone = r2(num(v.workDone));
  const materialsOnSite = r2(num(v.materialsOnSite));
  const gross = r2(workDone + materialsOnSite);
  const retentionPct = num(v.retentionPct);
  const retentionAmount = r2((gross * retentionPct) / 100);
  const retentionRelease = r2(num(v.retentionRelease));
  const advanceRecovery = r2(num(v.advanceRecovery));
  const otherDeductions = r2(num(v.otherDeductions));
  const subtotal = r2(gross - retentionAmount + retentionRelease - advanceRecovery - otherDeductions);
  const vatPct = num(v.vatPct);
  const vatAmount = r2((subtotal * vatPct) / 100);
  return {
    workDone,
    materialsOnSite,
    retentionPct,
    retentionAmount,
    retentionRelease,
    advanceRecovery,
    otherDeductions,
    vatPct,
    vatAmount,
    netAmount: r2(subtotal + vatAmount),
    gross,
    subtotal,
  };
}

exports.compute = compute;

function validateFigures(c) {
  const MAX = 999999999999.99;
  for (const [k, v] of Object.entries(c)) {
    if (!isFinite(v)) return `${k} is not a valid number`;
    if (Math.abs(v) > MAX) return `${k} (${v.toLocaleString()}) is unrealistically large — please check the figures`;
  }
  if (c.workDone < 0 || c.materialsOnSite < 0) return "Work done / materials on site cannot be negative";
  if (c.retentionPct < 0 || c.retentionPct > 100) return "Retention % must be between 0 and 100";
  if (c.vatPct < 0 || c.vatPct > 100) return "VAT % must be between 0 and 100";
  if (c.gross <= 0 && c.retentionRelease <= 0) return "Enter the value of work done (or a retention release)";
  return null;
}

/** Status inayotokana na malipo yaliyopokelewa (kwa IPC zilizothibitishwa) */
function paymentStatus(status, net, received) {
  if (!CERTIFIED_STATES.includes(status)) return status;
  if (received <= 0) return "Certified";
  if (received + 0.005 >= net) return "Paid";
  return "Partially Paid";
}

async function withTotals(ipc, t) {
  const plain = ipc.toJSON ? ipc.toJSON() : ipc;
  const received = r2(await IPCReceipt.sum("amount", { where: { ipcId: plain.id }, transaction: t }));
  const gross = r2(num(plain.workDone) + num(plain.materialsOnSite));
  return { ...plain, gross, received, balance: r2(num(plain.netAmount) - received) };
}

async function nextIpcNo(projectId) {
  const rows = await PaymentCertificate.findAll({ where: { projectId }, attributes: ["ipcNo"] });
  const max = rows.reduce((m, r) => {
    const n = parseInt(String(r.ipcNo).replace(/\D+/g, ""), 10);
    return isNaN(n) ? m : Math.max(m, n);
  }, 0);
  return `IPC-${String(max + 1).padStart(2, "0")}`;
}

/** Muhtasari wa IPC za project (unatumika pia na Finance overview / retention). */
async function ipcSummary(projectId) {
  const ipcs = await PaymentCertificate.findAll({ where: { projectId } });
  const ids = ipcs.map((i) => i.id);
  const receiptRows = ids.length
    ? await IPCReceipt.findAll({
        where: { ipcId: { [Op.in]: ids } },
        attributes: ["ipcId", [sequelize.fn("SUM", sequelize.col("amount")), "total"]],
        group: ["ipcId"],
        raw: true,
      })
    : [];
  const receivedBy = Object.fromEntries(receiptRows.map((r) => [r.ipcId, num(r.total)]));
  const certified = ipcs.filter((i) => CERTIFIED_STATES.includes(i.status));

  const sum = (list, f) => r2(list.reduce((s, x) => s + f(x), 0));
  const certifiedGross = sum(certified, (i) => num(i.workDone) + num(i.materialsOnSite));
  const retentionHeld = sum(certified, (i) => num(i.retentionAmount));
  const retentionReleased = sum(certified, (i) => num(i.retentionRelease));
  const netCertified = sum(certified, (i) => num(i.netAmount));
  const received = sum(ipcs, (i) => receivedBy[i.id] || 0);
  const lastWithRate = [...certified].reverse().find((i) => num(i.retentionPct) > 0);

  return {
    count: ipcs.length,
    certifiedCount: certified.length,
    pendingCount: ipcs.filter((i) => ["Draft", "Submitted"].includes(i.status)).length,
    certifiedGross,
    retentionHeld,
    retentionReleased,
    retentionBalance: r2(retentionHeld - retentionReleased),
    retentionRate: lastWithRate ? num(lastWithRate.retentionPct) : 0,
    netCertified,
    received,
    outstanding: r2(netCertified - received),
    receivedBy,
  };
}
exports.ipcSummary = ipcSummary;

// GET /projects/:projectId/finance/ipcs
exports.listIpcs = async (req, res, next) => {
  try {
    const { projectId } = req.params;
    const project = await Project.findByPk(projectId, { attributes: ["id", "name", "projectCode", "totalBudget", "contractValue"] });
    if (!project) return errorResponse(res, "Project not found", 404);

    const rows = await PaymentCertificate.findAll({
      where: { projectId },
      order: [["createdAt", "ASC"]],
    });
    const s = await ipcSummary(projectId);

    // Cumulative (thamani ya kazi iliyothibitishwa hadi IPC hii)
    let cumulative = 0;
    const ipcs = rows.map((r) => {
      const plain = r.toJSON();
      const gross = r2(num(plain.workDone) + num(plain.materialsOnSite));
      if (CERTIFIED_STATES.includes(plain.status)) cumulative = r2(cumulative + gross);
      const received = r2(s.receivedBy[plain.id] || 0);
      return { ...plain, gross, cumulativeCertified: cumulative, received, balance: r2(num(plain.netAmount) - received) };
    });

    const contractSum = num(String(project.contractValue || "").replace(/[^0-9.]/g, "")) || num(project.totalBudget);
    const { receivedBy, ...summary } = s;
    return successResponse(res, {
      project,
      ipcs,
      summary: {
        ...summary,
        contractSum: r2(contractSum),
        progressPct: contractSum > 0 ? r2((s.certifiedGross / contractSum) * 100) : null,
      },
      statuses: IPC_STATUS,
      nextIpcNo: await nextIpcNo(projectId),
    });
  } catch (err) {
    next(err);
  }
};

const FIELDS = ["description", "periodFrom", "periodTo", "submittedDate", "certifiedDate", "certifiedBy", "notes"];
const pick = (body) => Object.fromEntries(FIELDS.filter((f) => body[f] !== undefined).map((f) => [f, body[f] === "" ? null : body[f]]));

// POST /projects/:projectId/finance/ipcs
exports.createIpc = async (req, res, next) => {
  try {
    const { projectId } = req.params;
    const c = compute(req.body);
    const err = validateFigures(c);
    if (err) return errorResponse(res, err, 400);

    const ipcNo = (req.body.ipcNo || "").trim() || (await nextIpcNo(projectId));
    if (await PaymentCertificate.findOne({ where: { projectId, ipcNo } })) {
      return errorResponse(res, `${ipcNo} already exists for this project`, 400);
    }
    let status = req.body.status && IPC_STATUS.includes(req.body.status) ? req.body.status : "Draft";
    if (["Partially Paid", "Paid"].includes(status)) status = "Certified"; // malipo hurekodiwa kupitia receipts
    if (status === "Certified" && !req.body.certifiedDate) return errorResponse(res, "Certified date is required for a certified IPC", 400);

    const { gross, subtotal, ...figures } = c;
    const ipc = await PaymentCertificate.create({
      projectId,
      ipcNo,
      ...pick(req.body),
      ...figures,
      status,
      createdById: req.userId,
    });
    return successResponse(res, { ipc: await withTotals(ipc) }, `${ipcNo} recorded`, 201);
  } catch (err) {
    next(err);
  }
};

// PUT /projects/:projectId/finance/ipcs/:ipcId
exports.updateIpc = async (req, res, next) => {
  try {
    const { projectId, ipcId } = req.params;
    const ipc = await PaymentCertificate.findOne({ where: { id: ipcId, projectId } });
    if (!ipc) return errorResponse(res, "IPC not found", 404);

    const merged = { ...ipc.toJSON(), ...req.body };
    const c = compute(merged);
    const err = validateFigures(c);
    if (err) return errorResponse(res, err, 400);

    const received = r2(await IPCReceipt.sum("amount", { where: { ipcId } }));
    if (received > c.netAmount + 0.005) {
      return errorResponse(res, `Net amount (${c.netAmount.toLocaleString()}) cannot be less than what has already been received (${received.toLocaleString()})`, 400);
    }

    if (req.body.ipcNo && req.body.ipcNo !== ipc.ipcNo) {
      if (await PaymentCertificate.findOne({ where: { projectId, ipcNo: req.body.ipcNo, id: { [Op.ne]: ipcId } } })) {
        return errorResponse(res, `${req.body.ipcNo} already exists for this project`, 400);
      }
    }

    let status = req.body.status && IPC_STATUS.includes(req.body.status) ? req.body.status : ipc.status;
    if (received > 0 && !CERTIFIED_STATES.includes(status)) {
      return errorResponse(res, "This IPC already has receipts — it must stay certified", 400);
    }
    status = paymentStatus(["Partially Paid", "Paid"].includes(status) ? "Certified" : status, c.netAmount, received);
    if (CERTIFIED_STATES.includes(status) && !(req.body.certifiedDate ?? ipc.certifiedDate)) {
      return errorResponse(res, "Certified date is required for a certified IPC", 400);
    }

    const { gross, subtotal, ...figures } = c;
    await ipc.update({ ...(req.body.ipcNo ? { ipcNo: req.body.ipcNo } : {}), ...pick(req.body), ...figures, status });
    return successResponse(res, { ipc: await withTotals(ipc) }, `${ipc.ipcNo} updated`);
  } catch (err) {
    next(err);
  }
};

// DELETE /projects/:projectId/finance/ipcs/:ipcId
exports.deleteIpc = async (req, res, next) => {
  try {
    const { projectId, ipcId } = req.params;
    const ipc = await PaymentCertificate.findOne({ where: { id: ipcId, projectId } });
    if (!ipc) return errorResponse(res, "IPC not found", 404);
    const receipts = await IPCReceipt.count({ where: { ipcId } });
    if (receipts > 0) return errorResponse(res, "Remove the receipts recorded against this IPC first", 400);
    await ipc.destroy();
    return successResponse(res, null, `${ipc.ipcNo} deleted`);
  } catch (err) {
    next(err);
  }
};

// GET /projects/:projectId/finance/ipcs/:ipcId/receipts
exports.listReceipts = async (req, res, next) => {
  try {
    const { projectId, ipcId } = req.params;
    const ipc = await PaymentCertificate.findOne({ where: { id: ipcId, projectId } });
    if (!ipc) return errorResponse(res, "IPC not found", 404);
    const receipts = await IPCReceipt.findAll({ where: { ipcId }, order: [["date", "ASC"], ["createdAt", "ASC"]] });
    return successResponse(res, { ipc: await withTotals(ipc), receipts });
  } catch (err) {
    next(err);
  }
};

// POST /projects/:projectId/finance/ipcs/:ipcId/receipts
exports.addReceipt = async (req, res, next) => {
  try {
    const { projectId, ipcId } = req.params;
    const ipc = await PaymentCertificate.findOne({ where: { id: ipcId, projectId } });
    if (!ipc) return errorResponse(res, "IPC not found", 404);
    if (!CERTIFIED_STATES.includes(ipc.status)) {
      return errorResponse(res, "Only a certified IPC can receive payments — certify it first", 400);
    }
    const amount = r2(num(req.body.amount));
    if (amount <= 0) return errorResponse(res, "A valid amount is required", 400);
    if (!req.body.date) return errorResponse(res, "Date is required", 400);

    const received = r2(await IPCReceipt.sum("amount", { where: { ipcId } }));
    const balance = r2(num(ipc.netAmount) - received);
    if (amount > balance + 0.005) {
      return errorResponse(res, `Amount exceeds the IPC balance (${balance.toLocaleString()} TZS)`, 400);
    }

    await IPCReceipt.create({
      ipcId,
      amount,
      date: req.body.date,
      method: req.body.method || null,
      reference: req.body.reference || null,
      notes: req.body.notes || null,
      createdById: req.userId,
    });
    await ipc.update({ status: paymentStatus("Certified", num(ipc.netAmount), received + amount) });
    return successResponse(res, { ipc: await withTotals(ipc) }, "Payment received recorded", 201);
  } catch (err) {
    next(err);
  }
};

// DELETE /projects/:projectId/finance/ipcs/:ipcId/receipts/:receiptId
exports.deleteReceipt = async (req, res, next) => {
  try {
    const { projectId, ipcId, receiptId } = req.params;
    const ipc = await PaymentCertificate.findOne({ where: { id: ipcId, projectId } });
    if (!ipc) return errorResponse(res, "IPC not found", 404);
    const receipt = await IPCReceipt.findOne({ where: { id: receiptId, ipcId } });
    if (!receipt) return errorResponse(res, "Receipt not found", 404);
    await receipt.destroy();
    const received = r2(await IPCReceipt.sum("amount", { where: { ipcId } }));
    await ipc.update({ status: paymentStatus("Certified", num(ipc.netAmount), received) });
    return successResponse(res, { ipc: await withTotals(ipc) }, "Receipt removed");
  } catch (err) {
    next(err);
  }
};
