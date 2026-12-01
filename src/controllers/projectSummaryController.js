const { Op, fn, col } = require("sequelize");
const {
  Project,
  User,
  Client,
  Activity,
  Budget,
  Payment,
  Invoice,
  InvoicePayment,
  Expense,
  OtherPayment,
  LocalPurchaseOrder,
  Requisition,
  TeamMember,
  ProjectStorekeeper,
  SiteFundDisbursement,
  SiteFundRequest,
  SafetyRecord,
  Document,
  Event,
  EventAssignee,
} = require("../models/index");
const { resolveUserPermissions } = require("../utils/permissionResolver");
const { successResponse, errorResponse } = require("../utils/response");

// ============================================================================
// PROJECT OVERVIEW SUMMARY — taarifa zote muhimu za mradi kwa mtazamo mmoja.
// GET /projects/:projectId/summary
// Kila sehemu inatolewa tu kama mtumiaji ana ruhusa yake NDANI ya project hii.
// ============================================================================

const r2 = (n) => Math.round((+n || 0) * 100) / 100;
const num = (v) => parseFloat(v || 0) || 0;
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : 0);
const fmtPct = (n) => (n > 999 ? ">999%" : `${Math.round(n)}%`);
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (d, n) => {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x.toISOString().slice(0, 10);
};
const USER_ATTRS = ["id", "firstName", "lastName", "email", "jobTitle", "avatar"];

function scheduleHealth(project, progress) {
  const start = project.startDate ? new Date(project.startDate) : null;
  const end = project.endDate ? new Date(project.endDate) : null;
  if (!start || !end || end <= start) return null;
  const now = new Date();
  const total = (end - start) / 86400000;
  const elapsed = Math.min(Math.max((now - start) / 86400000, 0), total);
  const timePct = Math.round((elapsed / total) * 1000) / 10;
  const daysLeft = Math.ceil((end - now) / 86400000);
  const gap = Math.round((progress - timePct) * 10) / 10; // + = mbele ya ratiba
  let status = "on_track";
  if (now > end && progress < 100) status = "overdue";
  else if (gap < -20) status = "behind";
  else if (gap < -8) status = "at_risk";
  else if (gap > 8) status = "ahead";
  return { timePct, daysLeft, totalDays: Math.round(total), daysElapsed: Math.round(elapsed), gap, status };
}

exports.getSummary = async (req, res, next) => {
  try {
    const { projectId } = req.params;
    const project = await Project.findByPk(projectId, {
      include: [
        { model: User, as: "projectManager", attributes: USER_ATTRS },
        { model: Client, as: "clientInfo", attributes: ["id", "name", "contactPerson", "phone", "email"] },
      ],
    });
    if (!project) return errorResponse(res, "Project not found", 404);
    const perms = await resolveUserPermissions(req.userId, projectId);
    const can = (p) => perms.has(p);
    const t = today();
    const out = { attention: [] };
    const warn = (level, icon, text, link) => out.attention.push({ level, icon, text, link });

    // ── Taarifa za msingi + ratiba ──
    const p = project.toJSON();
    const progress = num(p.progress);
    const contractValue = num(String(p.contractValue || "").replace(/[^0-9.]/g, "")) || null;
    out.project = {
      id: p.id,
      name: p.name,
      projectCode: p.projectCode,
      status: p.status,
      progress,
      location: p.location,
      description: p.description,
      image: p.image,
      startDate: p.startDate,
      endDate: p.endDate,
      currency: p.currency || "TZS",
      contractValue,
      contractDuration: p.contractDuration,
      client: p.clientInfo || null,
      projectManager: p.projectManager || null,
    };
    out.schedule = scheduleHealth(p, progress);
    if (out.schedule?.status === "overdue") warn("danger", "fa-calendar-xmark", `Past the planned end date (${p.endDate}) at ${progress}% complete`, "activities");
    else if (out.schedule?.status === "behind") warn("danger", "fa-gauge-simple-low", `Behind schedule: ${progress}% done but ${out.schedule.timePct}% of the time is used`, "activities");
    else if (out.schedule?.status === "at_risk") warn("warning", "fa-gauge", `Slightly behind schedule: ${Math.round(progress)}% done with ${Math.round(out.schedule.timePct)}% of the time used`, "activities");

    // ── Timu ──  (the System Admin is not listed for anybody else)
    const hiddenIds = await require("../utils/systemAdmin").hiddenUserIds(req.userId);
    const [team, storekeepers] = await Promise.all([
      TeamMember.findAll({ where: { projectId, isActive: true, ...(hiddenIds.length ? { userId: { [require("sequelize").Op.notIn]: hiddenIds } } : {}) }, include: [{ model: User, as: "user", attributes: USER_ATTRS }], limit: 50 }),
      ProjectStorekeeper.findAll({ where: { projectId, isActive: true }, include: [{ model: User, as: "user", attributes: USER_ATTRS }] }),
    ]);
    out.team = {
      count: team.length,
      members: team.slice(0, 8).map((m) => ({ id: m.user?.id, name: m.user ? `${m.user.firstName} ${m.user.lastName}` : "—", role: m.role || m.user?.jobTitle || "" })),
      storekeepers: storekeepers.map((s) => ({ id: s.user?.id, name: s.user ? `${s.user.firstName} ${s.user.lastName}` : "—" })),
    };

    // ── Activities ──
    if (can("activity:view")) {
      const acts = await Activity.findAll({ where: { projectId }, attributes: ["id", "name", "status", "progress", "startDate", "dueDate", "completedDate", "assignedTo"], order: [["dueDate", "ASC"]] });
      const open = acts.filter((a) => !["Completed"].includes(a.status));
      const overdue = open.filter((a) => a.dueDate && a.dueDate < t);
      const dueSoon = open.filter((a) => a.dueDate && a.dueDate >= t && a.dueDate <= addDays(t, 14));
      out.activities = {
        total: acts.length,
        completed: acts.filter((a) => a.status === "Completed").length,
        inProgress: acts.filter((a) => a.status === "In Progress").length,
        pending: acts.filter((a) => a.status === "Pending").length,
        onHold: acts.filter((a) => a.status === "on hold").length,
        overdue: overdue.length,
        overdueList: overdue.slice(0, 5).map((a) => ({ id: a.id, name: a.name, dueDate: a.dueDate, progress: num(a.progress), assignedTo: a.assignedTo })),
        dueSoon: dueSoon.slice(0, 5).map((a) => ({ id: a.id, name: a.name, dueDate: a.dueDate, progress: num(a.progress), status: a.status, assignedTo: a.assignedTo })),
      };
      if (overdue.length) warn("danger", "fa-list-check", `${overdue.length} activit${overdue.length > 1 ? "ies are" : "y is"} overdue`, "activities");
    }

    // ── Fedha ──
    if (can("finance:view") || can("budget:view")) {
      const fc = require("./financeController");
      const [budgetTotal, usage, budgets] = await Promise.all([
        Budget.sum("budgetAmount", { where: { projectId } }),
        fc.spendingFor(projectId, null),
        Budget.findAll({ where: { projectId }, attributes: ["id", "activityId", "category", "budgetAmount"] }),
      ]);
      const budget = num(budgetTotal);
      const lines = [];
      for (const b of budgets) {
        const u = await fc.spendingFor(projectId, b.activityId);
        const amt = num(b.budgetAmount);
        lines.push({ category: b.category, budget: amt, spent: u.spent, committed: u.committed, pct: pct(u.spent + u.committed, amt) });
      }
      lines.sort((a, b) => b.pct - a.pct);
      const hot = lines.filter((l) => l.budget > 0 && l.pct >= 75);
      out.finance = {
        budget,
        spent: usage.spent,
        committed: usage.committed,
        balance: r2(budget - usage.spent),
        available: r2(budget - usage.spent - usage.committed),
        spentPct: pct(usage.spent, budget),
        usedPct: pct(usage.spent + usage.committed, budget),
        lines: lines.slice(0, 6),
        linesOver: lines.filter((l) => l.pct > 100).length,
        linesWarning: hot.length,
      };
      if (budget > 0 && usage.spent + usage.committed > budget) warn("danger", "fa-sack-xmark", `Project is over budget: ${fmtPct(pct(usage.spent + usage.committed, budget))} of the budget used or committed`, "finance");
      else if (budget > 0 && pct(usage.spent + usage.committed, budget) >= 75) warn("warning", "fa-sack-dollar", `${fmtPct(pct(usage.spent + usage.committed, budget))} of the budget is used or committed`, "finance");
      if (out.finance.linesOver) warn("danger", "fa-chart-column", `${out.finance.linesOver} budget line(s) are over budget`, "finance");
      else if (hot.length) warn("warning", "fa-chart-column", `${hot.length} budget line(s) above 75%`, "finance");
      if (budget > 0 && progress > 0 && out.finance.usedPct <= 100 && out.finance.spentPct > progress + 15) {
        warn("warning", "fa-scale-unbalanced", `Spending (${fmtPct(out.finance.spentPct)}) is ahead of progress (${Math.round(progress)}%)`, "finance");
      }

      // Mapato kutoka kwa mteja (IPC)
      try {
        const ipc = await require("./ipcController").ipcSummary(projectId);
        out.ipc = {
          count: ipc.count,
          certified: ipc.netCertified,
          received: ipc.received,
          outstanding: ipc.outstanding,
          pending: ipc.pendingCount,
          retention: ipc.retentionBalance,
          receivedPct: pct(ipc.received, ipc.netCertified),
          contractPct: contractValue ? pct(ipc.netCertified, contractValue) : null,
        };
        if (ipc.outstanding > 0) warn("info", "fa-file-invoice-dollar", `Client owes ${Math.round(ipc.outstanding).toLocaleString()} on certified IPCs`, "finance?tab=ipc");
      } catch (e) {
        out.ipc = null;
      }

      // Invoices za suppliers
      const invoices = await Invoice.findAll({ where: { projectId }, attributes: ["id", "amount", "status", "dueDate"] });
      const paidBy = Object.fromEntries(
        (await InvoicePayment.findAll({
          where: { invoiceId: invoices.map((i) => i.id) },
          attributes: ["invoiceId", [fn("SUM", col("amount")), "paid"]],
          group: ["invoiceId"],
          raw: true,
        })).map((r) => [r.invoiceId, num(r.paid)]),
      );
      const unpaid = invoices.filter((i) => i.status !== "Paid");
      const owed = unpaid.reduce((s, i) => s + Math.max(0, num(i.amount) - (paidBy[i.id] || 0)), 0);
      const overdueInv = unpaid.filter((i) => i.dueDate && i.dueDate < t);
      out.invoices = { unpaid: unpaid.length, owed: r2(owed), overdue: overdueInv.length };
      if (overdueInv.length) warn("danger", "fa-file-invoice", `${overdueInv.length} supplier invoice(s) past due`, "finance?tab=ledger");

      // Matumizi ya miezi 6 iliyopita (kwa grafu ndogo)
      const months = [];
      const now = new Date();
      for (let i = 5; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
        months.push({ key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`, label: d.toLocaleString("en-US", { month: "short" }), amount: 0 });
      }
      const from = `${months[0].key}-01`;
      const [pays, exps, invPays, others] = await Promise.all([
        Payment.findAll({ where: { projectId, status: "Paid", date: { [Op.gte]: from } }, attributes: ["amount", "date"] }),
        Expense.findAll({ where: { projectId, date: { [Op.gte]: from } }, attributes: ["amount", "date"] }),
        InvoicePayment.findAll({ where: { date: { [Op.gte]: from } }, include: [{ model: Invoice, as: "invoice", where: { projectId }, attributes: [] }], attributes: ["amount", "date"] }),
        OtherPayment.findAll({ where: { projectId, date: { [Op.gte]: from } }, attributes: ["amount", "date"] }),
      ]);
      for (const row of [...pays, ...exps, ...invPays, ...others]) {
        const m = months.find((x) => String(row.date).startsWith(x.key));
        if (m) m.amount += num(row.amount);
      }
      out.monthly = months.map((m) => ({ ...m, amount: r2(m.amount) }));

      // Malipo ya hivi karibuni (aina zote)
      const [rp, re, ri, ro] = await Promise.all([
        Payment.findAll({ where: { projectId, status: "Paid" }, include: [{ association: "paidTo", attributes: ["name"] }], order: [["date", "DESC"]], limit: 5 }).catch(() => []),
        Expense.findAll({ where: { projectId }, include: [{ association: "category", attributes: ["name"] }], order: [["date", "DESC"]], limit: 5 }),
        InvoicePayment.findAll({ include: [{ model: Invoice, as: "invoice", where: { projectId }, attributes: ["invoiceNo"], include: [{ association: "supplier", attributes: ["name"] }] }], order: [["date", "DESC"]], limit: 5 }),
        OtherPayment.findAll({ where: { projectId }, order: [["date", "DESC"]], limit: 5 }),
      ]);
      out.recent = [
        ...rp.map((x) => ({ type: "technician", date: x.date, title: x.description, payee: x.paidTo?.name, amount: num(x.amount) })),
        ...re.map((x) => ({ type: "expense", date: x.date, title: x.description, payee: x.category?.name, amount: num(x.amount) })),
        ...ri.map((x) => ({ type: "invoice", date: x.date, title: `Invoice ${x.invoice?.invoiceNo}`, payee: x.invoice?.supplier?.name, amount: num(x.amount) })),
        ...ro.map((x) => ({ type: "other", date: x.date, title: x.description, payee: x.payee, amount: num(x.amount) })),
      ]
        .sort((a, b) => String(b.date).localeCompare(String(a.date)))
        .slice(0, 6);

      // Site fund
      const [received, requests, alerts] = await Promise.all([
        SiteFundDisbursement.sum("amount", { where: { projectId } }),
        SiteFundRequest.findAll({ where: { projectId, status: ["Pending", "Approved"] }, attributes: ["status", "totalAmount"] }),
        require("./siteFundRequestController").unauthorizedSpending(projectId),
      ]);
      const pendingReq = requests.filter((r) => r.status === "Pending");
      const storekeeperIds = storekeepers.map((s) => s.userId).filter(Boolean);
      const spentBySk = storekeeperIds.length ? num(await Expense.sum("amount", { where: { projectId, createdById: storekeeperIds } })) : 0;
      out.siteFund = {
        received: num(received),
        spent: spentBySk,
        balance: r2(num(received) - spentBySk),
        pendingRequests: pendingReq.length,
        pendingAmount: r2(pendingReq.reduce((s, r) => s + num(r.totalAmount), 0)),
        unauthorized: r2(alerts.reduce((s, a) => s + a.unauthorized, 0)),
      };
      if (out.siteFund.unauthorized > 0) warn("danger", "fa-triangle-exclamation", `Site fund spent without approval: ${Math.round(out.siteFund.unauthorized).toLocaleString()}`, "finance?tab=sitefund");
    }

    // ── Procurement ──
    if (can("lpo:view") || can("procurement:view") || can("requisition:view")) {
      const [lpos, reqs] = await Promise.all([
        LocalPurchaseOrder.findAll({ where: { projectId, status: { [Op.ne]: "cancelled" } }, attributes: ["status", "total"] }).catch(() => []),
        Requisition.findAll({ where: { projectId }, attributes: ["status"] }).catch(() => []),
      ]);
      const openLpo = lpos.filter((l) => ["submitted", "approved", "sent", "partial"].includes(l.status));
      out.procurement = {
        lpos: lpos.length,
        openLpos: openLpo.length,
        openLpoValue: r2(openLpo.reduce((s, l) => s + num(l.total), 0)),
        awaitingDelivery: lpos.filter((l) => ["sent", "partial"].includes(l.status)).length,
        requisitionsPending: reqs.filter((r) => ["submitted", "reviewed"].includes(r.status)).length,
        requisitions: reqs.length,
      };
    }

    // ── Kazi zinazosubiri uamuzi wangu ──
    const approvals = [];
    if (can("payment:approve")) {
      const n = await Payment.count({ where: { projectId, status: "Pending Approval" } });
      if (n) approvals.push({ label: "Technician payments", count: n, link: "finance?tab=ledger", icon: "fa-helmet-safety" });
    }
    if (can("invoice:approve")) {
      const n = await Invoice.count({ where: { projectId, status: "Pending Approval" } });
      if (n) approvals.push({ label: "Supplier invoices", count: n, link: "finance?tab=ledger", icon: "fa-file-invoice" });
    }
    if (can("finance:approve")) {
      const n = await SiteFundRequest.count({ where: { projectId, status: "Pending" } });
      if (n) approvals.push({ label: "Site fund requests", count: n, link: "finance?tab=sitefund", icon: "fa-wallet" });
    }
    if (can("lpo:approve")) {
      const n = await LocalPurchaseOrder.count({ where: { projectId, status: "submitted" } }).catch(() => 0);
      if (n) approvals.push({ label: "LPOs", count: n, link: "lpo", icon: "fa-file-signature" });
    }
    if (can("requisition:approve")) {
      const n = await Requisition.count({ where: { projectId, status: { [Op.in]: ["submitted", "reviewed"] } } }).catch(() => 0);
      if (n) approvals.push({ label: "Requisitions", count: n, link: "procurement", icon: "fa-clipboard-list" });
    }
    out.approvals = approvals;
    if (approvals.length) warn("info", "fa-stamp", `${approvals.reduce((s, a) => s + a.count, 0)} item(s) waiting for your approval`, null);

    // ── Events (zinazoonekana kwa mtumiaji huyu) ──
    try {
      const { canViewEvent, permCache } = require("../utils/eventAccess");
      const pc = permCache(req.userId);
      const evs = await Event.findAll({
        where: { projectId, status: { [Op.in]: ["scheduled", "in_progress"] }, [Op.or]: [{ startAt: { [Op.gte]: new Date(Date.now() - 30 * 86400000) } }, { dueAt: { [Op.ne]: null } }] },
        include: [{ model: EventAssignee, as: "assignees", attributes: ["userId", "role"] }],
        order: [["startAt", "ASC"]],
        limit: 100,
      });
      const visible = [];
      for (const e of evs) if (await canViewEvent(req.userId, e, pc)) visible.push(e);
      const nowD = new Date();
      const overdueEv = visible.filter((e) => e.dueAt && new Date(e.dueAt) < nowD);
      out.events = {
        upcoming: visible
          .filter((e) => new Date(e.startAt) >= new Date(nowD.getTime() - 3600000))
          .slice(0, 5)
          .map((e) => ({ id: e.id, title: e.title, type: e.type, startAt: e.startAt, allDay: e.allDay, location: e.location, priority: e.priority })),
        overdue: overdueEv.length,
      };
      if (overdueEv.length) warn("warning", "fa-calendar-xmark", `${overdueEv.length} event task(s) past their due date`, null);
    } catch (e) {
      out.events = null;
    }

    // ── Usalama ──
    if (can("safety:view")) {
      const recs = await SafetyRecord.findAll({ where: { projectId }, attributes: ["type", "severity", "status", "eventDate"] }).catch(() => []);
      const since = addDays(t, -30);
      const openInc = recs.filter((r) => ["incident", "near_miss"].includes(r.type) && r.status === "open");
      out.safety = {
        openIncidents: openInc.length,
        critical: openInc.filter((r) => ["high", "critical"].includes(r.severity)).length,
        last30: recs.filter((r) => r.eventDate >= since).length,
        incidents30: recs.filter((r) => r.eventDate >= since && r.type === "incident").length,
        lastIncident: recs.filter((r) => r.type === "incident").map((r) => r.eventDate).sort().pop() || null,
      };
      if (out.safety.critical) warn("danger", "fa-helmet-safety", `${out.safety.critical} high-severity safety incident(s) still open`, "safety");
      else if (out.safety.openIncidents) warn("warning", "fa-helmet-safety", `${out.safety.openIncidents} safety incident(s) still open`, "safety");
    }

    // ── Nyaraka ──
    if (can("document:view")) {
      const docs = await Document.findAll({ where: { projectId }, attributes: ["id", "title", "fileName", "createdAt", "category", "mimeType"], order: [["createdAt", "DESC"]], limit: 4 }).catch(() => null);
      const count = await Document.count({ where: { projectId } }).catch(() => 0);
      out.documents = docs ? { count, latest: docs.map((d) => ({ id: d.id, title: d.title || d.fileName, createdAt: d.createdAt, type: d.category, mimeType: d.mimeType })) } : null;
    }

    const order = { danger: 0, warning: 1, info: 2 };
    out.attention.sort((a, b) => order[a.level] - order[b.level]);
    out.permissions = { finance: can("finance:view") || can("budget:view"), activities: can("activity:view"), procurement: !!out.procurement, safety: can("safety:view"), documents: can("document:view") };
    return successResponse(res, out);
  } catch (err) {
    next(err);
  }
};
