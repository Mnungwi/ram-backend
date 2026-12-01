const { Op } = require("sequelize");
const { workflowContext, applyRelevance, withActions, allowedActions, isRelevant } = require("../utils/workflow");
const {
  sequelize,
  SiteFundRequest,
  SiteFundRequestItem,
  SiteFundDisbursement,
  Expense,
  ProjectStorekeeper,
  Project,
  User,
  Technician,
  JobRate,
  Supplier,
  Invoice,
  InvoicePayment,
  ExpenseCategory,
  Notification,
} = require("../models/index");
const { ITEM_TYPES } = require("../models/siteFundRequest.model");
const { resolveUserPermissions } = require("../utils/permissionResolver");
const { successResponse, errorResponse } = require("../utils/response");
const { audit } = require("../utils/audit");

// ============================================================================
// SITE FUND — MAOMBI YA MATUMIZI (spending requests)
//
// Kwa kila storekeeper kwenye project:
//   received   = Σ fedha alizokabidhiwa (disbursements)
//   approved   = Σ maombi yaliyoidhinishwa
//   pending    = Σ maombi yanayosubiri
//   spent      = Σ matumizi aliyorekodi (expenses alizounda yeye)
//   available  = received − approved − pending   (kiasi anachoweza kuomba bado)
//   unauthorized = max(0, spent − approved)      (alitumia bila ruhusa → ALERT)
// ============================================================================

const r2 = (n) => Math.round((+n || 0) * 100) / 100;
const num = (v) => parseFloat(v || 0) || 0;
const USER_ATTRS = ["id", "firstName", "lastName", "email"];

async function authorizationFor(projectId, storekeeperUserId) {
  const [received, approved, pending, spent, rejectedCount] = await Promise.all([
    SiteFundDisbursement.sum("amount", { where: { projectId, storekeeperUserId } }),
    SiteFundRequest.sum("totalAmount", { where: { projectId, storekeeperUserId, status: "Approved" } }),
    SiteFundRequest.sum("totalAmount", { where: { projectId, storekeeperUserId, status: "Pending" } }),
    Expense.sum("amount", { where: { projectId, createdById: storekeeperUserId } }),
    SiteFundRequest.count({ where: { projectId, storekeeperUserId, status: "Rejected" } }),
  ]);
  const a = {
    received: r2(received),
    approved: r2(approved),
    pending: r2(pending),
    spent: r2(spent),
    rejectedCount,
  };
  a.available = r2(a.received - a.approved - a.pending);
  a.unauthorized = r2(Math.max(0, a.spent - a.approved));
  a.approvedUnspent = r2(Math.max(0, a.approved - a.spent));
  return a;
}
exports.authorizationFor = authorizationFor;

/** Alerts za matumizi bila ruhusa (projects zote, au moja) — kwa dashboard */
async function unauthorizedSpending(projectId) {
  const where = projectId ? { projectId } : {};
  const assignments = await ProjectStorekeeper.findAll({
    where,
    include: [
      { model: User, as: "user", attributes: USER_ATTRS },
      { model: Project, as: "project", attributes: ["id", "name", "projectCode"] },
    ],
  });
  const out = [];
  for (const a of assignments) {
    const auth = await authorizationFor(a.projectId, a.userId);
    if (auth.unauthorized > 0.009) out.push({ project: a.project, storekeeper: a.user, ...auth });
  }
  return out.sort((x, y) => y.unauthorized - x.unauthorized);
}
exports.unauthorizedSpending = unauthorizedSpending;

const REQUEST_INCLUDE = [
  { model: User, as: "storekeeper", attributes: USER_ATTRS },
  { model: User, as: "requestedBy", attributes: USER_ATTRS },
  { model: User, as: "reviewedBy", attributes: USER_ATTRS },
  {
    model: SiteFundRequestItem,
    as: "items",
    include: [
      { model: Technician, as: "technician", attributes: ["id", "name", "phone"] },
      { model: JobRate, as: "jobRate", attributes: ["id", "title", "unit"] },
      { model: Supplier, as: "supplier", attributes: ["id", "name"] },
      { model: Invoice, as: "invoice", attributes: ["id", "invoiceNo", "amount", "status"] },
      { model: ExpenseCategory, as: "category", attributes: ["id", "name"] },
    ],
  },
];

async function permsFor(req, projectId) {
  return resolveUserPermissions(req.userId, projectId);
}

async function isActiveStorekeeper(projectId, userId) {
  return !!(await ProjectStorekeeper.findOne({ where: { projectId, userId, isActive: true } }));
}

async function notify(userId, title, message, link, createdById) {
  try {
    if (Notification && userId) await Notification.create({ userId, type: "site_fund", title, message, link, createdById });
  } catch (e) {
    /* notification si muhimu kwa mtiririko */
  }
}

// GET /projects/:projectId/site-fund/requests?status=&storekeeperUserId=
exports.listRequests = async (req, res, next) => {
  try {
    const { projectId } = req.params;
    const perms = await permsFor(req, projectId);
    const where = { projectId };
    if (req.query.status) where.status = req.query.status;

    if (req.query.storekeeperUserId) where.storekeeperUserId = req.query.storekeeperUserId;
    // storekeeper: his own requests; approver: pending ones + those he decided;
    // finance (disbursing): approved ones. Admins: all.
    const ctx = await workflowContext(req, projectId);
    applyRelevance(where, "siteFundRequest", ctx);
    if (!ctx.isAdmin && !perms.has("finance:view") && !perms.has("finance:approve") && !(await isActiveStorekeeper(projectId, req.userId))) {
      return errorResponse(res, "Access denied", 403);
    }

    const requests = await withActions("siteFundRequest",
      await SiteFundRequest.findAll({ where, include: REQUEST_INCLUDE, order: [["createdAt", "DESC"]] }), ctx);
    const counts = {
      Pending: requests.filter((r) => r.status === "Pending").length,
      Approved: requests.filter((r) => r.status === "Approved").length,
      Rejected: requests.filter((r) => r.status === "Rejected").length,
    };
    return successResponse(res, { requests, counts });
  } catch (err) {
    next(err);
  }
};

// GET /projects/:projectId/site-fund/authorization?storekeeperUserId=
exports.getAuthorization = async (req, res, next) => {
  try {
    const { projectId } = req.params;
    const perms = await permsFor(req, projectId);
    let skId = req.query.storekeeperUserId || req.userId;
    if (!perms.has("finance:view")) skId = req.userId;
    if (!(await ProjectStorekeeper.findOne({ where: { projectId, userId: skId } }))) {
      return errorResponse(res, "Not a storekeeper on this project", 404);
    }
    return successResponse(res, { authorization: await authorizationFor(projectId, skId) });
  } catch (err) {
    next(err);
  }
};

async function nextRequestNo(projectId, t) {
  const rows = await SiteFundRequest.findAll({ where: { projectId }, attributes: ["requestNo"], transaction: t });
  const max = rows.reduce((m, r) => Math.max(m, parseInt(String(r.requestNo).replace(/\D+/g, ""), 10) || 0), 0);
  return `SFR-${String(max + 1).padStart(3, "0")}`;
}

/** Thibitisha na unda items (inarudisha { error } au { items, total }) */
async function buildItems(rawItems) {
  if (!Array.isArray(rawItems) || !rawItems.length) return { error: "Add at least one item to the request" };
  if (rawItems.length > 100) return { error: "Too many items in one request (max 100)" };
  const items = [];
  for (const [i, it] of rawItems.entries()) {
    const n = i + 1;
    if (!ITEM_TYPES.includes(it.type)) return { error: `Item ${n}: invalid type` };
    let amount = r2(num(it.amount));
    let description = String(it.description || "").trim();
    const row = { type: it.type, description: "", amount: 0 };

    if (it.type === "technician") {
      if (!it.technicianId) return { error: `Item ${n}: choose the technician` };
      const tech = await Technician.findByPk(it.technicianId);
      if (!tech) return { error: `Item ${n}: technician not found` };
      row.technicianId = tech.id;
      if (it.jobRateId) {
        const job = await JobRate.findByPk(it.jobRateId);
        if (!job) return { error: `Item ${n}: job not found` };
        const qty = num(it.quantity);
        const rate = num(it.unitRate) || num(job.unitPrice);
        if (qty <= 0) return { error: `Item ${n}: enter the quantity of work` };
        amount = r2(qty * rate);
        Object.assign(row, { jobRateId: job.id, quantity: qty, unitRate: rate });
        if (!description) description = `${job.title} — ${qty.toLocaleString()} ${job.unit} × ${rate.toLocaleString()}`;
      }
      if (!description) description = `Payment to ${tech.name}`;
    } else if (it.type === "supplier") {
      if (!it.supplierId) return { error: `Item ${n}: choose the supplier` };
      const sup = await Supplier.findByPk(it.supplierId);
      if (!sup) return { error: `Item ${n}: supplier not found` };
      row.supplierId = sup.id;
      if (it.invoiceId) {
        const inv = await Invoice.findByPk(it.invoiceId);
        if (!inv) return { error: `Item ${n}: invoice not found` };
        const paid = num(await InvoicePayment.sum("amount", { where: { invoiceId: inv.id } }));
        const balance = r2(num(inv.amount) - paid);
        if (amount > balance + 0.01) return { error: `Item ${n}: amount exceeds invoice ${inv.invoiceNo} balance (${balance.toLocaleString()})` };
        row.invoiceId = inv.id;
        if (!description) description = `Invoice ${inv.invoiceNo} — ${sup.name}`;
      }
      row.reference = it.reference ? String(it.reference).slice(0, 100) : null;
      if (!description) description = `Payment to ${sup.name}`;
    } else {
      if (it.categoryId) {
        const cat = await ExpenseCategory.findByPk(it.categoryId);
        if (!cat) return { error: `Item ${n}: category not found` };
        row.categoryId = cat.id;
        if (!description) description = cat.name;
      }
      if (!description) return { error: `Item ${n}: describe the expense` };
    }
    if (!(amount > 0)) return { error: `Item ${n}: enter a valid amount` };
    if (amount > 999999999999) return { error: `Item ${n}: amount is unrealistically large` };
    row.amount = amount;
    row.description = description.slice(0, 500);
    items.push(row);
  }
  return { items, total: r2(items.reduce((s, x) => s + x.amount, 0)) };
}

// POST /projects/:projectId/site-fund/requests
exports.createRequest = async (req, res, next) => {
  try {
    const { projectId } = req.params;
    const perms = await permsFor(req, projectId);
    const selfIsStorekeeper = await isActiveStorekeeper(projectId, req.userId);

    // Storekeeper anaomba kwa jina lake; Finance (finance:create) anaweza kuomba kwa niaba
    let skId = req.body.storekeeperUserId || (selfIsStorekeeper ? req.userId : null);
    if (skId !== req.userId && !perms.has("finance:create")) skId = selfIsStorekeeper ? req.userId : null;
    if (!skId) return errorResponse(res, "Choose the storekeeper this request is for", 400);
    if (!(await isActiveStorekeeper(projectId, skId))) {
      return errorResponse(res, "This user is not an active storekeeper on this project", 400);
    }

    const purpose = String(req.body.purpose || "").trim();
    if (!purpose) return errorResponse(res, "Describe the purpose of this request", 400);

    const built = await buildItems(req.body.items);
    if (built.error) return errorResponse(res, built.error, 400);

    const auth = await authorizationFor(projectId, skId);
    if (built.total > auth.available + 0.01) {
      return errorResponse(
        res,
        `Requested ${built.total.toLocaleString()} TZS is more than the available site fund ` +
          `(${auth.available.toLocaleString()} TZS = received ${auth.received.toLocaleString()} − approved ${auth.approved.toLocaleString()} − pending ${auth.pending.toLocaleString()})`,
        400,
      );
    }

    const request = await sequelize.transaction(async (t) => {
      const r = await SiteFundRequest.create(
        {
          projectId,
          storekeeperUserId: skId,
          requestNo: await nextRequestNo(projectId, t),
          purpose: purpose.slice(0, 500),
          neededBy: req.body.neededBy || null,
          totalAmount: built.total,
          status: "Pending",
          notes: req.body.notes || null,
          requestedById: req.userId,
        },
        { transaction: t },
      );
      await SiteFundRequestItem.bulkCreate(built.items.map((it) => ({ ...it, requestId: r.id })), { transaction: t });
      return r;
    });

    await audit({ userId: req.userId, action: "create", resource: "site_fund_request", resourceId: request.id, newValues: { total: built.total }, req, projectId });
    const full = await SiteFundRequest.findByPk(request.id, { include: REQUEST_INCLUDE });
    require("../services/stepNotifier").notifyNextActors("siteFundRequest", request.id, req.userId);
    return successResponse(res, { request: full }, `${request.requestNo} submitted for approval`, 201);
  } catch (err) {
    next(err);
  }
};

async function loadOwned(req) {
  const { projectId, id } = req.params;
  const request = await SiteFundRequest.findOne({ where: { id, projectId }, include: REQUEST_INCLUDE });
  return request;
}

// GET /projects/:projectId/site-fund/requests/:id
exports.getRequest = async (req, res, next) => {
  try {
    const request = await loadOwned(req);
    if (!request) return errorResponse(res, "Request not found", 404);
    const ctx = await workflowContext(req, req.params.projectId);
    if (!(await isRelevant("siteFundRequest", request.id, ctx))) return errorResponse(res, "Access denied", 403);
    return successResponse(res, { request: (await withActions("siteFundRequest", [request], ctx))[0] });
  } catch (err) {
    next(err);
  }
};

async function decide(req, res, next, status) {
  try {
    const request = await loadOwned(req);
    if (!request) return errorResponse(res, "Request not found", 404);
    if (request.status !== "Pending") return errorResponse(res, `This request is already ${request.status.toLowerCase()}`, 400);
    const comment = String(req.body?.comment || "").trim();
    if (status === "Rejected" && !comment) return errorResponse(res, "Give a reason for rejecting this request", 400);
    if (request.requestedById === req.userId || request.storekeeperUserId === req.userId) {
      return errorResponse(res, "You cannot approve or reject your own request", 403);
    }
    if (status === "Approved") {
      // Hakikisha bado kuna fedha za kutosha (maombi mengine yanaweza kuwa yameidhinishwa)
      const auth = await authorizationFor(request.projectId, request.storekeeperUserId);
      const availableIfApproved = r2(auth.received - auth.approved);
      if (num(request.totalAmount) > availableIfApproved + 0.01) {
        return errorResponse(res, `Not enough site fund: ${availableIfApproved.toLocaleString()} TZS left after other approvals`, 400);
      }
    }
    await request.update({ status, reviewedById: req.userId, reviewedAt: new Date(), reviewComment: comment || null });
    await audit({ userId: req.userId, action: status === "Approved" ? "approve" : "reject", resource: "site_fund_request", resourceId: request.id, req, projectId: request.projectId });
    await notify(
      request.storekeeperUserId,
      `Spending request ${request.requestNo} ${status.toLowerCase()}`,
      status === "Approved"
        ? `You may now spend ${num(request.totalAmount).toLocaleString()} TZS for: ${request.purpose}`
        : `Rejected: ${comment}. Do NOT spend site fund on these items.`,
      `/projects/${request.projectId}/finance`,
      req.userId,
    );
    const full = await SiteFundRequest.findByPk(request.id, { include: REQUEST_INCLUDE });
    return successResponse(res, { request: full }, `${request.requestNo} ${status.toLowerCase()}`);
  } catch (err) {
    next(err);
  }
}

// POST /projects/:projectId/site-fund/requests/:id/approve  |  /reject
exports.approveRequest = (req, res, next) => decide(req, res, next, "Approved");
exports.rejectRequest = (req, res, next) => decide(req, res, next, "Rejected");

// POST /projects/:projectId/site-fund/requests/:id/cancel  (aliyeomba au finance, kabla ya uamuzi)
exports.cancelRequest = async (req, res, next) => {
  try {
    const request = await loadOwned(req);
    if (!request) return errorResponse(res, "Request not found", 404);
    if (request.status !== "Pending") return errorResponse(res, "Only a pending request can be cancelled", 400);
    const perms = await permsFor(req, req.params.projectId);
    if (request.requestedById !== req.userId && request.storekeeperUserId !== req.userId && !perms.has("finance:create")) {
      return errorResponse(res, "Access denied", 403);
    }
    await request.update({ status: "Cancelled", reviewedAt: new Date() });
    return successResponse(res, { request }, `${request.requestNo} cancelled`);
  } catch (err) {
    next(err);
  }
};

// GET /projects/:projectId/site-fund/unauthorized — alerts za project hii
exports.getUnauthorized = async (req, res, next) => {
  try {
    return successResponse(res, { alerts: await unauthorizedSpending(req.params.projectId) });
  } catch (err) {
    next(err);
  }
};
