// "Waiting for your approval": the documents on which THIS user has a
// decision step right now (review / approve / sign) — computed with the
// same workflow rules as the buttons (utils/workflow.js), so the dashboard
// count, the My Approvals page and the Approve buttons always agree
// (project-scoped roles, approval levels and Workflow Settings included).
const { Op } = require("sequelize");
const { WORKFLOWS, rulesOf, workflowContext, withActions } = require("../utils/workflow");
const { accessibleProjectIds } = require("../utils/projectAccess");
const { resolveUserPermissions } = require("../utils/permissionResolver");

const DECISIONS = {
  requisition: ["review", "approve"],
  lpo: ["approve"],
  payment: ["approve"],
  invoice: ["approve"],
  siteFundRequest: ["approve"],
  letter: ["sign"],
};

const LABEL = {
  requisition: "Requisitions",
  lpo: "Purchase orders (LPO)",
  payment: "Technician payments",
  invoice: "Supplier invoices",
  siteFundRequest: "Site fund requests",
  letter: "Letters",
};

// where the document is opened in the admin
function linkOf(kind, d) {
  switch (kind) {
    case "requisition": return { path: `/projects/${d.projectId}/requisitions`, query: { open: d.id } };
    case "lpo": return { path: `/projects/${d.projectId}/lpo`, query: { open: d.id } };
    case "payment": return { path: `/projects/${d.projectId}/finance`, query: { tab: "ledger" } };
    case "invoice": return { path: `/projects/${d.projectId}/finance`, query: { tab: "ledger" } };
    case "siteFundRequest": return { path: `/projects/${d.projectId}/finance`, query: { tab: "sitefund", open: d.id } };
    case "letter": return { path: `/letters/${d.id}`, query: {} };
    default: return { path: "/", query: {} };
  }
}

function describe(kind, d) {
  switch (kind) {
    case "requisition": return { ref: d.requisitionNo, title: d.siteLocation || d.designation || "Requisition", amount: null };
    case "lpo": return { ref: d.lpoNo, title: d.supplier?.name || d.deliveryAddress || "Purchase order", amount: Number(d.total) || 0 };
    case "payment": return { ref: d.paymentNo || null, title: d.description || "Payment", amount: Number(d.amount) || 0 };
    case "invoice": return { ref: d.invoiceNo, title: d.supplier?.name || d.description || "Invoice", amount: Number(d.amount) || 0 };
    case "siteFundRequest": return { ref: d.requestNo, title: d.purpose || "Site fund request", amount: Number(d.totalAmount) || 0 };
    case "letter": return { ref: d.letterNo, title: d.subject || "Letter", amount: null };
    default: return { ref: null, title: "", amount: null };
  }
}

const INCLUDES = {
  lpo: () => [{ association: "supplier", attributes: ["id", "name"], required: false }],
  invoice: () => [{ association: "supplier", attributes: ["id", "name"], required: false }],
};

async function safeFind(Model, opts) {
  try { return await Model.findAll(opts); }
  catch (err) {
    // an association name that does not exist on this model → retry without includes
    if (opts.include) return Model.findAll({ ...opts, include: undefined });
    throw err;
  }
}

/**
 * @returns {Promise<{ items: object[], counts: Record<string, number>, total: number }>}
 */
async function pendingApprovalsFor(req, { limitPerKind = 200 } = {}) {
  const { Project } = require("../models/index");
  const globalPerms = await resolveUserPermissions(req.userId, null);
  const projectIds = await accessibleProjectIds(req.userId, globalPerms); // null = all
  const projects = new Map((await Project.findAll({
    where: projectIds === null ? {} : { id: projectIds.length ? projectIds : ["00000000-0000-0000-0000-000000000000"] },
    attributes: ["id", "name", "projectCode"], raw: true,
  })).map((p) => [p.id, p]));
  const ctxCache = new Map();
  const ctxFor = async (pid) => {
    const key = pid || "";
    if (!ctxCache.has(key)) ctxCache.set(key, await workflowContext(req, pid || null));
    return ctxCache.get(key);
  };

  const items = [];
  const counts = {};
  for (const [kind, actions] of Object.entries(DECISIONS)) {
    const statuses = new Set();
    for (const a of actions) for (const r of rulesOf(kind, a)) r.from.forEach((s) => statuses.add(s));
    if (!statuses.size) continue;
    const where = { status: { [Op.in]: [...statuses] } };
    if (kind !== "letter") where.projectId = { [Op.in]: [...projects.keys()] };
    if (kind !== "letter" && !projects.size) continue;
    const docs = await safeFind(WORKFLOWS[kind].model(), {
      where, include: INCLUDES[kind]?.(), order: [["createdAt", "ASC"]], limit: limitPerKind,
    });
    // group per project: permissions can be project-scoped
    const byProject = new Map();
    for (const d of docs) {
      const pid = d.projectId || null;
      if (!byProject.has(pid)) byProject.set(pid, []);
      byProject.get(pid).push(d);
    }
    for (const [pid, rows] of byProject) {
      const ctx = await ctxFor(pid);
      for (const d of await withActions(kind, rows, ctx)) {
        const action = actions.find((a) => d.myActions.includes(a));
        if (!action) continue;
        const p = pid ? projects.get(pid) : null;
        items.push({
          kind,
          kindLabel: LABEL[kind],
          id: d.id,
          ...describe(kind, d),
          action,
          status: d.status,
          waitingFor: d.approvalProgress?.waitingFor || null,
          approvalProgress: d.approvalProgress || null,
          project: p ? { id: p.id, name: p.name, code: p.projectCode } : null,
          createdAt: d.createdAt,
          link: linkOf(kind, d),
        });
        counts[kind] = (counts[kind] || 0) + 1;
      }
    }
  }
  items.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  return { items, counts, total: items.length };
}

module.exports = { pendingApprovalsFor, DECISIONS, LABEL };
