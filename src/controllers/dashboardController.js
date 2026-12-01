const { Op, fn, col, where: sqlWhere } = require("sequelize");
const {
  Project,
  Activity,
  Payment,
  Invoice,
  Requisition,
  LocalPurchaseOrder,
  Notification,
  BudgetItem,
  SiteFundRequest,
} = require("../models/index");
const { unauthorizedSpending } = require("./siteFundRequestController");
const { CentralStoreItem } = require("../models/store.model");
const { OfficialLetter } = require("../models/letter.model");
const { resolveUserPermissions } = require("../utils/permissionResolver");
const { PERMISSIONS: P } = require("../config/permissions");
const { successResponse } = require("../utils/response");
const { pendingApprovalsFor } = require("../services/myApprovals");

const OPEN_ACTIVITY = ["Pending", "In Progress"];

// Last `n` calendar months as { key: "YYYY-MM", label: "Jan", start, end }
const lastMonths = (n) => {
  const out = [];
  const now = new Date();
  for (let i = n - 1; i >= 0; i--) {
    const start = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const end = new Date(now.getFullYear(), now.getMonth() - i + 1, 1);
    out.push({
      key: `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, "0")}`,
      label: start.toLocaleString("en-US", { month: "short" }),
      start,
      end,
    });
  }
  return out;
};

const toDateOnly = (d) => d.toISOString().slice(0, 10);

// GET /api/dashboard/summary
// Every figure is computed from the database. Sections the user has no
// permission for are returned as null so the client can hide them.
exports.getSummary = async (req, res, next) => {
  try {
    const perms = await resolveUserPermissions(req.userId);
    const can = (p) => perms.has(p);
    const result = {};

    // ── Projects ────────────────────────────────────────────
    if (can(P.PROJECT_VIEW)) {
      // Projects alizopewa tu (asipokuwa na project:view_all)
      const ids = await require("../utils/projectAccess").accessibleProjectIds(req.userId, perms);
      const mine = ids === null ? {} : { id: ids.length ? ids : ["00000000-0000-0000-0000-000000000000"] };
      const [total, active, completed, onHold, avg] = await Promise.all([
        Project.count({ where: { ...mine } }),
        Project.count({ where: { ...mine, status: "active" } }),
        Project.count({ where: { ...mine, status: "completed" } }),
        Project.count({ where: { ...mine, status: "on_hold" } }),
        Project.findOne({
          attributes: [[fn("AVG", col("progress")), "avgProgress"]],
          where: { ...mine, status: "active" },
          raw: true,
        }),
      ]);
      const yearStart = new Date(new Date().getFullYear(), 0, 1);
      const [budget, totalBudget, createdThisYear] = await Promise.all([
        Project.sum("totalBudget", { where: { ...mine, status: { [Op.in]: ["active", "on_hold"] } } }),
        Project.sum("totalBudget", { where: { ...mine } }),
        Project.count({ where: { ...mine, createdAt: { [Op.gte]: yearStart } } }),
      ]);
      result.projects = {
        total,
        active,
        completed,
        onHold,
        createdThisYear,
        avgProgress: Math.round(Number(avg?.avgProgress) || 0),
        activeBudget: Number(budget) || 0,
        totalBudget: Number(totalBudget) || 0,
      };
    } else {
      result.projects = null;
    }

    // ── Waiting for MY decision (review / approve / sign) ──
    // Same workflow rules as the buttons (services/myApprovals.js): project
    // roles, approval levels and Workflow Settings are all respected.
    const mine = await pendingApprovalsFor(req);
    const KEY = { requisition: "requisitions", lpo: "lpos", payment: "payments", invoice: "invoices", siteFundRequest: "siteFundRequests", letter: "letters" };
    const approvals = {};
    for (const [kind, n] of Object.entries(mine.counts)) approvals[KEY[kind]] = n;
    const sfIds = mine.items.filter((x) => x.kind === "siteFundRequest").map((x) => x.id);
    if (sfIds.length) {
      // Kwa link: maombi yanayosubiri kwa kila project
      if (approvals.siteFundRequests) {
        const rows = await SiteFundRequest.findAll({
          where: { id: sfIds },
          attributes: ["projectId", [fn("COUNT", col("SiteFundRequest.id")), "count"]],
          include: [{ model: Project, as: "project", attributes: ["id", "name", "projectCode"] }],
          group: ["projectId", "project.id"],
        });
        result.siteFundRequestProjects = rows.map((r) => ({
          id: r.projectId,
          name: r.project?.name || "Project",
          code: r.project?.projectCode || "",
          count: Number(r.get("count")) || 0,
        }));
        // Maombi yenyewe — ili mwenye ruhusa aidhinishe/akatae moja kwa moja kwenye dashboard
        const pending = await SiteFundRequest.findAll({
          where: { id: sfIds },
          include: [
            { model: Project, as: "project", attributes: ["id", "name", "projectCode"] },
            { association: "storekeeper", attributes: ["id", "firstName", "lastName"] },
            { association: "items", attributes: ["id", "type", "description", "amount"] },
          ],
          order: [["createdAt", "ASC"]],
          limit: 10,
        });
        result.pendingSiteFundRequests = pending.map((r) => ({
          id: r.id,
          requestNo: r.requestNo,
          projectId: r.projectId,
          project: r.project ? { id: r.project.id, name: r.project.name, code: r.project.projectCode } : null,
          storekeeper: r.storekeeper ? `${r.storekeeper.firstName} ${r.storekeeper.lastName}` : "Storekeeper",
          storekeeperUserId: r.storekeeperUserId,
          requestedById: r.requestedById,
          purpose: r.purpose,
          totalAmount: Number(r.totalAmount) || 0,
          neededBy: r.neededBy,
          createdAt: r.createdAt,
          items: (r.items || []).map((i) => ({ type: i.type, description: i.description, amount: Number(i.amount) || 0 })),
        }));
      }
    }
    result.approvals = Object.keys(approvals).length
      ? { ...approvals, total: Object.values(approvals).reduce((a, b) => a + b, 0) }
      : null;

    // ── Finance ─────────────────────────────────────────────
    if (can(P.INVOICE_VIEW) || can(P.FINANCE_VIEW)) {
      const [openInvoices, overdueInvoices, paidToDate] = await Promise.all([
        Invoice.count({ where: { status: { [Op.in]: ["Open", "Pending Approval", "Approved", "Partially Paid", "Overdue"] } } }),
        Invoice.count({ where: { status: "Overdue" } }),
        Payment.sum("amount", { where: { status: "Paid" } }),
      ]);
      result.finance = { openInvoices, overdueInvoices, paidToDate: Number(paidToDate) || 0 };

      // ⚠️ Site fund: matumizi yaliyofanyika BILA ruhusa (zaidi ya kiasi kilichoidhinishwa)
      const alerts = await unauthorizedSpending();
      result.siteFundAlerts = {
        count: alerts.length,
        total: alerts.reduce((s, a) => s + a.unauthorized, 0),
        items: alerts.slice(0, 10).map((a) => ({
          project: a.project ? { id: a.project.id, name: a.project.name, code: a.project.projectCode } : null,
          storekeeper: a.storekeeper ? `${a.storekeeper.firstName} ${a.storekeeper.lastName}` : "Storekeeper",
          received: a.received,
          approved: a.approved,
          spent: a.spent,
          unauthorized: a.unauthorized,
          rejectedCount: a.rejectedCount,
        })),
      };

      // Budget lines across all projects, grouped by category (largest first)
      const rows = await BudgetItem.findAll({
        attributes: ["category", [fn("SUM", col("budget")), "budget"], [fn("SUM", col("paid")), "paid"]],
        group: ["category"],
        order: [[fn("SUM", col("budget")), "DESC"]],
        raw: true,
      });
      const categories = rows.map((r) => {
        const b = Number(r.budget) || 0;
        const p = Number(r.paid) || 0;
        return { category: r.category, budget: b, paid: p, pct: b > 0 ? Math.round((p / b) * 100) : 0 };
      });
      result.budget = {
        totalBudget: categories.reduce((s, c) => s + c.budget, 0),
        totalPaid: categories.reduce((s, c) => s + c.paid, 0),
        categories,
      };
    } else {
      result.finance = null;
      result.budget = null;
    }

    // ── Store / procurement ────────────────────────────────
    if (can(P.STORE_VIEW) || can(P.LPO_VIEW)) {
      // At or below reorder level (items with no reorder level set are skipped)
      const lowStockWhere = {
        [Op.and]: [
          { isActive: true },
          { minQuantity: { [Op.gt]: 0 } },
          sqlWhere(col("quantity"), Op.lte, col("minQuantity")),
        ],
      };
      const [ordersInProgress, lowStock, lowStockRows] = await Promise.all([
        LocalPurchaseOrder.count({
          where: { status: { [Op.in]: ["submitted", "approved", "sent", "partial"] } },
        }),
        CentralStoreItem.count({ where: lowStockWhere }),
        CentralStoreItem.findAll({
          where: lowStockWhere,
          attributes: ["id", "description", "unit", "quantity", "minQuantity"],
          order: [["quantity", "ASC"]],
          limit: 5,
        }),
      ]);
      result.store = {
        ordersInProgress,
        lowStock,
        lowStockItems: lowStockRows.map((i) => ({
          id: i.id,
          name: i.description,
          unit: i.unit || "pcs",
          quantity: Number(i.quantity),
          minQuantity: Number(i.minQuantity),
        })),
      };
    } else {
      result.store = null;
    }

    // ── Letters ─────────────────────────────────────────────
    if (can(P.LETTER_VIEW)) {
      const pendingStatuses = ["Draft", "Pending Approval", "Pending Signature"];
      const [pending, pendingApproval, urgent] = await Promise.all([
        OfficialLetter.count({ where: { status: { [Op.in]: pendingStatuses } } }),
        OfficialLetter.count({ where: { status: { [Op.in]: ["Pending Approval", "Pending Signature"] } } }),
        OfficialLetter.count({ where: { status: { [Op.in]: pendingStatuses }, priority: { [Op.in]: ["high", "urgent"] } } }),
      ]);
      result.letters = { pending, pendingApproval, urgent };
    } else {
      result.letters = null;
    }

    // ── Activities: open work + monthly target vs delivered ──
    if (can(P.ACTIVITY_VIEW) || can(P.PROJECT_VIEW)) {
      const today = toDateOnly(new Date());
      const months = lastMonths(4);
      const rangeStart = toDateOnly(months[0].start);

      const [open, overdue, dueRows, doneRows] = await Promise.all([
        Activity.count({ where: { status: { [Op.in]: OPEN_ACTIVITY } } }),
        Activity.count({
          where: { status: { [Op.in]: OPEN_ACTIVITY }, dueDate: { [Op.lt]: today } },
        }),
        Activity.findAll({
          attributes: [[fn("DATE_FORMAT", col("dueDate"), "%Y-%m"), "m"], [fn("COUNT", col("id")), "c"]],
          where: { dueDate: { [Op.gte]: rangeStart } },
          group: ["m"],
          raw: true,
        }),
        Activity.findAll({
          attributes: [[fn("DATE_FORMAT", col("completedDate"), "%Y-%m"), "m"], [fn("COUNT", col("id")), "c"]],
          where: { status: "Completed", completedDate: { [Op.gte]: rangeStart } },
          group: ["m"],
          raw: true,
        }),
      ]);
      const byMonth = (rows) => Object.fromEntries(rows.map((r) => [r.m, Number(r.c)]));
      const due = byMonth(dueRows);
      const done = byMonth(doneRows);

      result.activities = {
        open,
        overdue,
        monthly: months.map((m) => ({
          month: m.key,
          label: m.label,
          target: due[m.key] || 0,
          delivered: done[m.key] || 0,
        })),
      };
    } else {
      result.activities = null;
    }

    // ── This user's notifications (replaces static announcements) ──
    const [unread, recent] = await Promise.all([
      Notification.count({ where: { userId: req.userId, isRead: false } }),
      Notification.findAll({
        where: { userId: req.userId },
        attributes: ["id", "type", "title", "message", "link", "isRead", "createdAt"],
        order: [["createdAt", "DESC"]],
        limit: 3,
      }),
    ]);
    result.notifications = { unread, recent };

    return successResponse(res, result);
  } catch (err) {
    next(err);
  }
};

// GET /api/dashboard/approvals — the documents waiting for MY decision
exports.getMyApprovals = async (req, res, next) => {
  try {
    return successResponse(res, await pendingApprovalsFor(req));
  } catch (err) {
    next(err);
  }
};
