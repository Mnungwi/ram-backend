// ════════════════════════════════════════════════════════════════════════
//  Multi-step workflows (requisition, LPO, payment, invoice, site-fund request)
//
//  One place defines, for every document type, which STEP (action) can be
//  taken from which STATUS and with which PERMISSION. Everything else is
//  derived from it:
//    • workflowGuard(kind, action)  – route middleware: only the user whose step
//      it is may act (403 otherwise). Replaces the old flat authorize() checks.
//    • relevanceWhere(kind, ctx)     – list filter: a non-admin sees only the
//      documents waiting for HIS step, the ones he created and the ones he
//      already handled.
//    • allowedActions(kind, doc, ctx) – attached to each listed document as
//      `myActions`, so the admin web and the mobile app show exactly the
//      buttons this user may press.
//
//  Admins (role slug super_admin / admin) may perform every step — the
//  permission resolver grants them all WORKFLOW_PERMISSIONS, and they bypass the
//  owner-only / not-the-creator rules below.
//
//  Per client, from the DATABASE (Administration → Workflow Settings,
//  models/workflowSetting.model.js) — no code changes:
//    • which permission performs each step (CONFIGURABLE below)
//    • whether the creator may perform it himself (segregation of duties)
//    • optional steps switched off (requisition Review, LPO Send)
//    • extra approval levels after Approve, optionally from an amount up
//  The DB settings are merged over the code defaults into EFFECTIVE rules.
// ════════════════════════════════════════════════════════════════════════
const { Op, literal } = require("sequelize");
const { sequelize } = require("../config/database");
const { PERMISSIONS: P } = require("../config/permissions");
const { errorResponse, successResponse } = require("./response");
const { WorkflowStepSetting, WorkflowApprovalLevel, WorkflowApproval } = require("../models/workflowSetting.model");

const ADMIN_ROLE_SLUGS = ["system_admin", "super_admin", "admin"];

// A letter written "Signing As" someone else (secretary prepares it for the
// boss): only that person's own signature is valid on it.
const isDelegatedLetter = (d) => !!(d && d.senderId && String(d.senderId) !== String(d.createdById || ""));

// Every permission that views or moves a workflow document — admins get all.
const WORKFLOW_PERMISSIONS = [
  P.REQUISITION_VIEW, P.REQUISITION_CREATE, P.REQUISITION_UPDATE, P.REQUISITION_DELETE,
  P.REQUISITION_SUBMIT, P.REQUISITION_REVIEW, P.REQUISITION_APPROVE, P.REQUISITION_ISSUE, P.REQUISITION_REJECT,
  P.LPO_VIEW, P.LPO_CREATE, P.LPO_UPDATE, P.LPO_DELETE, P.LPO_APPROVE, P.LPO_RECEIVE,
  P.PAYMENT_VIEW, P.PAYMENT_CREATE, P.PAYMENT_APPROVE,
  P.INVOICE_VIEW, P.INVOICE_CREATE, P.INVOICE_APPROVE,
  P.FINANCE_VIEW, P.FINANCE_CREATE, P.FINANCE_APPROVE,
  P.LETTER_VIEW, P.LETTER_CREATE, P.LETTER_UPDATE, P.LETTER_DELETE, P.LETTER_SEND, P.LETTER_APPROVE, P.LETTER_DOWNLOAD,
].filter(Boolean);

/*
 * Step rules. An action is allowed when the document's status is in `from`
 * AND the user has `perm`, plus:
 *   owner: true     → only the document's creator (e.g. submit your own draft)
 *   notOwner: true  → never the creator (segregation of duties: you cannot
 *                     approve your own payment)
 * An action may list several alternative rules (any one is enough).
 * `step: true` marks actions that are a workflow step for OTHER people — they
 * decide what appears in someone's "waiting for me" list.
 */
const WORKFLOWS = {
  requisition: {
    model: () => require("../models").Requisition,
    table: "requisitions",
    owner: ["requestedById"],
    actors: ["reviewedById", "approvedById", "issuedById", "rejectedById"],
    history: { table: "requisition_comments", fk: "requisitionId" },
    load: (req) => require("../models").Requisition.findOne({ where: { id: req.params.reqId, projectId: req.params.projectId } }),
    actions: {
      submit: { from: ["draft", "rejected"], perm: P.REQUISITION_SUBMIT, owner: true },
      review: { from: ["submitted"], perm: P.REQUISITION_REVIEW, step: true },
      approve: { from: ["reviewed"], perm: P.REQUISITION_APPROVE, step: true },
      issue: { from: ["approved"], perm: P.REQUISITION_ISSUE, step: true },
      // the reviewer rejects at review, the approver at approval; an explicit
      // requisition:reject (admins) can reject at any open step
      reject: [
        { from: ["submitted"], perm: P.REQUISITION_REVIEW },
        { from: ["reviewed"], perm: P.REQUISITION_APPROVE },
        { from: ["submitted", "reviewed", "approved"], perm: P.REQUISITION_REJECT },
      ],
      createLpo: { from: ["approved"], perm: P.LPO_CREATE, step: true },
      edit: { from: ["draft", "rejected"], perm: P.REQUISITION_UPDATE, owner: true },
      delete: { from: ["draft", "rejected", "cancelled"], perm: P.REQUISITION_DELETE, owner: true },
      cancel: { from: ["draft", "submitted", "reviewed", "approved", "rejected"], perm: P.REQUISITION_UPDATE, owner: true },
    },
  },

  lpo: {
    model: () => require("../models").LocalPurchaseOrder,
    table: "local_purchase_orders",
    owner: ["preparedById"],
    actors: ["approvedById"],
    history: { table: "lpo_comments", fk: "lpoId" },
    load: (req) => require("../models").LocalPurchaseOrder.findOne({ where: { id: req.params.lpoId, projectId: req.params.projectId } }),
    actions: {
      submit: { from: ["draft"], perm: P.LPO_CREATE, owner: true },
      approve: { from: ["submitted"], perm: P.LPO_APPROVE, step: true },
      send: { from: ["approved"], perm: P.LPO_APPROVE, step: true },
      prices: { from: ["approved", "sent", "partial", "received"], perm: P.LPO_APPROVE },
      receive: { from: ["sent", "partial"], perm: P.LPO_RECEIVE, step: true },
      edit: { from: ["draft"], perm: P.LPO_UPDATE, owner: true },
      delete: { from: ["draft", "cancelled"], perm: P.LPO_DELETE, owner: true },
      cancel: [
        { from: ["draft"], perm: P.LPO_UPDATE, owner: true },
        { from: ["submitted", "approved", "sent", "partial"], perm: P.LPO_APPROVE },
      ],
    },
  },

  payment: {
    model: () => require("../models").Payment,
    table: "payments",
    owner: ["createdById"],
    actors: ["approvedById"],
    load: (req) => require("../models").Payment.findOne({ where: { id: req.params.paymentId, projectId: req.params.projectId } }),
    actions: {
      approve: { from: ["Open", "Pending Approval"], perm: P.PAYMENT_APPROVE, notOwner: true, step: true },
      // paying = capturing the recipient's fingerprint; only after approval
      pay: { from: ["Approved", "Partially Paid", "Overdue"], perm: P.PAYMENT_CREATE, step: true },
      edit: { from: ["Open", "Pending Approval"], perm: P.PAYMENT_CREATE, owner: true },
    },
  },

  invoice: {
    model: () => require("../models").Invoice,
    table: "invoices",
    owner: ["createdById"],
    actors: ["approvedById"],
    load: (req) => require("../models").Invoice.findOne({ where: { id: req.params.invoiceId, projectId: req.params.projectId } }),
    actions: {
      approve: { from: ["Open", "Pending Approval"], perm: P.INVOICE_APPROVE, notOwner: true, step: true },
      recordPayment: { from: ["Approved", "Partially Paid", "Overdue"], perm: P.PAYMENT_CREATE, step: true },
      edit: { from: ["Open", "Pending Approval"], perm: P.INVOICE_CREATE, owner: true },
    },
  },

  letter: {
    model: () => require("../models/letter.model").OfficialLetter,
    table: "official_letters",
    owner: ["createdById"],
    actors: ["senderId", "approvedById", "sentById", "forwardedById", "forwardedToId", "actionTakenById", "dispatchRecordedById"],
    history: { table: "letter_comments", fk: "letterId" },
    // finished letters are the company's correspondence record: everyone with
    // letter:view may read them; drafts and letters in progress stay private
    alwaysVisible: { perm: P.LETTER_VIEW, statuses: ["Sent", "Archived"] },
    load: (req) => require("../models/letter.model").OfficialLetter.findByPk(req.params.letterId),
    actions: {
      submit: { from: ["Draft"], perm: P.LETTER_CREATE, owner: true },
      // the writer forwards his draft straight to a signer; an approver can re-route
      forward: [
        { from: ["Draft"], perm: P.LETTER_CREATE, owner: true },
        { from: ["Pending Approval", "Pending Signature"], perm: P.LETTER_APPROVE, step: true },
      ],
      // • written "Signing As" someone → ONLY that person signs (it is his own
      //   letter, so no letter:approve needed; nobody — not even an admin — may
      //   put his signature on it for him)
      // • otherwise any approver signs a letter pending approval, and a letter
      //   forwarded to a named signer is signed by that person
      sign: [
        { from: ["Pending Approval", "Pending Signature"], perm: null, assignee: "senderId", strict: true, when: isDelegatedLetter },
        { from: ["Pending Approval"], perm: P.LETTER_APPROVE, step: true, when: (d) => !isDelegatedLetter(d) },
        { from: ["Pending Signature"], perm: P.LETTER_APPROVE, assignee: "forwardedToId", when: (d) => !isDelegatedLetter(d) },
      ],
      send: { from: ["Approved"], perm: P.LETTER_SEND, step: true },
      archive: { from: ["Approved", "Sent"], perm: P.LETTER_SEND },
      edit: [
        { from: ["Draft", "Pending Approval", "Pending Signature", "Approved"], perm: P.LETTER_CREATE, owner: true },
        { from: ["Draft", "Pending Approval", "Pending Signature", "Approved"], perm: P.LETTER_UPDATE },
      ],
      delete: [
        { from: ["Draft"], perm: P.LETTER_CREATE, owner: true },
        { from: ["Draft", "Pending Approval", "Pending Signature", "Approved", "Archived"], perm: P.LETTER_DELETE },
      ],
      // follow-up due date, "action taken", dispatched copy
      track: [
        { from: ["Draft", "Pending Approval", "Pending Signature", "Approved", "Sent", "Archived"], perm: P.LETTER_SEND },
        { from: ["Draft", "Pending Approval", "Pending Signature", "Approved", "Sent", "Archived"], perm: P.LETTER_CREATE, owner: true },
      ],
    },
  },

  siteFundRequest: {
    model: () => require("../models").SiteFundRequest,
    table: "site_fund_requests",
    owner: ["requestedById", "storekeeperUserId"],
    actors: ["reviewedById"],
    load: (req) => require("../models").SiteFundRequest.findOne({ where: { id: req.params.id, projectId: req.params.projectId } }),
    actions: {
      approve: { from: ["Pending"], perm: P.FINANCE_APPROVE, notOwner: true, step: true },
      reject: { from: ["Pending"], perm: P.FINANCE_APPROVE, notOwner: true },
      // after approval finance disburses the authorised money
      disburse: { from: ["Approved"], perm: P.FINANCE_CREATE, step: true },
      cancel: { from: ["Pending"], perm: null, owner: true },
    },
  },
};

// Friendly names for 403 messages
const ACTION_LABEL = {
  submit: "submit", review: "review", approve: "approve", issue: "issue", reject: "reject",
  createLpo: "create an LPO from", edit: "edit", delete: "delete", cancel: "cancel",
  send: "send", prices: "edit the prices of", receive: "receive", pay: "pay",
  recordPayment: "record a payment on", disburse: "disburse",
  forward: "forward", sign: "sign", archive: "archive", track: "update the follow-up of", comment: "comment on", open: "open",
};
const KIND_LABEL = { requisition: "requisition", lpo: "LPO", payment: "payment", invoice: "invoice", siteFundRequest: "site fund request", letter: "letter" };

/*
 * What Administration → Workflow Settings may change, per document type:
 *   perm      the default permission of the step (as in WORKFLOWS above)
 *   optional  the step can be switched off
 *   ownerStep the creator's own step (submit) — no segregation option
 *   linked    other rules that follow the step's permission (e.g. whoever
 *             reviews may also reject at "submitted")
 *   amountField  document field compared with an approval level's minAmount
 */
const CONFIGURABLE = {
  requisition: {
    label: "Requisition", amountField: null,
    steps: {
      submit: { label: "Submit", perm: P.REQUISITION_SUBMIT, ownerStep: true },
      review: { label: "Review", perm: P.REQUISITION_REVIEW, optional: true, linked: [{ action: "reject", from: "submitted" }] },
      approve: { label: "Approve", perm: P.REQUISITION_APPROVE, linked: [{ action: "reject", from: "reviewed" }] },
      issue: { label: "Issue materials", perm: P.REQUISITION_ISSUE },
    },
  },
  lpo: {
    label: "LPO", amountField: "total",
    steps: {
      submit: { label: "Submit", perm: P.LPO_CREATE, ownerStep: true },
      approve: { label: "Approve", perm: P.LPO_APPROVE },
      send: { label: "Send to supplier", perm: P.LPO_APPROVE, optional: true },
      receive: { label: "Receive goods", perm: P.LPO_RECEIVE },
    },
  },
  payment: {
    label: "Payment", amountField: "amount",
    steps: {
      approve: { label: "Approve", perm: P.PAYMENT_APPROVE },
      pay: { label: "Pay (fingerprint)", perm: P.PAYMENT_CREATE },
    },
  },
  invoice: {
    label: "Invoice", amountField: "amount",
    steps: {
      approve: { label: "Approve", perm: P.INVOICE_APPROVE },
      recordPayment: { label: "Record payment", perm: P.PAYMENT_CREATE },
    },
  },
  siteFundRequest: {
    label: "Site fund request", amountField: "totalAmount",
    steps: {
      approve: { label: "Approve", perm: P.FINANCE_APPROVE, linked: [{ action: "reject", from: "Pending" }] },
      disburse: { label: "Disburse", perm: P.FINANCE_CREATE },
    },
  },
  letter: {
    label: "Letter", amountField: null, noLevels: true, // a signature is personal — no approval levels
    steps: {
      sign: { label: "Sign", perm: P.LETTER_APPROVE, linked: [{ action: "forward", from: "Pending Approval" }] },
      send: { label: "Send / dispatch", perm: P.LETTER_SEND, linked: [{ action: "archive" }, { action: "track" }] },
    },
  },
};

// DB settings, cached (refreshed every minute and right after a save)
const CONFIG = { steps: new Map(), levels: {}, loadedAt: 0 };
let EFFECTIVE = null; // kind → action → rules (code defaults + DB settings)

function stepEnabled(kind, action) {
  if (!CONFIGURABLE[kind]?.steps?.[action]?.optional) return true;
  const s = CONFIG.steps.get(`${kind}.${action}`);
  return !s || !!Number(s.enabled); // MySQL TINYINT comes back as 0/1
}

function buildEffective() {
  const out = {};
  for (const [kind, wf] of Object.entries(WORKFLOWS)) {
    out[kind] = {};
    for (const [action, r] of Object.entries(wf.actions)) {
      out[kind][action] = (Array.isArray(r) ? r : [r]).map((x) => ({ ...x, from: [...x.from] }));
    }
    for (const [action, def] of Object.entries(CONFIGURABLE[kind]?.steps || {})) {
      const set = CONFIG.steps.get(`${kind}.${action}`);
      if (!set) continue;
      for (const t of [{ action }, ...(def.linked || [])]) {
        for (const rule of out[kind][t.action] || []) {
          if (rule.perm !== def.perm) continue;
          if (t.from && !rule.from.includes(t.from)) continue;
          if (set.permission) rule.perm = set.permission;
          if (t.action === action && !def.ownerStep && !rule.owner && set.notOwner !== null && set.notOwner !== undefined) {
            rule.notOwner = !!set.notOwner;
          }
        }
      }
    }
  }
  // optional steps switched off → the next step takes over their status
  if (!stepEnabled("requisition", "review")) {
    const R = out.requisition;
    R.approve.forEach((r) => r.from.push("submitted"));
    R.reject.push({ from: ["submitted"], perm: R.approve[0].perm });
    R.review = [];
  }
  if (!stepEnabled("lpo", "send")) {
    out.lpo.receive.forEach((r) => r.from.push("approved"));
    out.lpo.send = [];
  }
  EFFECTIVE = out;
}

async function loadWorkflowConfig() {
  try {
    const [steps, levels] = await Promise.all([
      WorkflowStepSetting.findAll({ raw: true }),
      WorkflowApprovalLevel.findAll({ where: { active: true }, order: [["sortOrder", "ASC"], ["createdAt", "ASC"]], raw: true }),
    ]);
    CONFIG.steps = new Map(steps.map((x) => [`${x.kind}.${x.action}`, x]));
    CONFIG.levels = {};
    for (const l of levels) (CONFIG.levels[l.kind] ||= []).push(l);
  } catch (err) {
    // tables not created yet (first boot, before sync) → code defaults
    if (!CONFIG.loadedAt) console.warn("workflow: settings not loaded, using defaults —", err.message);
  }
  CONFIG.loadedAt = Date.now();
  buildEffective();
}

async function ensureWorkflowConfig() {
  if (Date.now() - CONFIG.loadedAt > 60_000) await loadWorkflowConfig();
}

const rulesOf = (kind, action) => {
  if (!EFFECTIVE) buildEffective();
  return EFFECTIVE[kind]?.[action] || [];
};

// ── Approval levels ─────────────────────────────────────────────────────
const docAmount = (kind, doc) => {
  const f = CONFIGURABLE[kind]?.amountField;
  return f ? Number(doc?.[f] || 0) : null;
};

/** [normal Approve, …extra levels that apply to this document] — null when there are none */
function approvalChain(kind, doc) {
  if (!WORKFLOWS[kind]?.actions?.approve || CONFIGURABLE[kind]?.noLevels) return null;
  const amount = docAmount(kind, doc);
  const extra = (CONFIG.levels[kind] || []).filter(
    (l) => l.minAmount === null || l.minAmount === undefined || amount === null || amount >= Number(l.minAmount));
  if (!extra.length) return null;
  const basePerm = rulesOf(kind, "approve")[0]?.perm;
  return [{ id: null, name: "Approval", permission: basePerm }, ...extra.map((l) => ({ id: l.id, name: l.name, permission: l.permission }))];
}

/** Where the document stands in its approval chain (needs doc.__wfApprovals) */
function approvalState(kind, doc) {
  const chain = approvalChain(kind, doc);
  if (!chain) return null;
  if (!rulesOf(kind, "approve").some((r) => r.from.includes(doc.status))) return null; // not awaiting approval
  const approvals = doc.__wfApprovals || [];
  const done = chain.map((lv) => approvals.find((a) => String(a.levelId || "") === String(lv.id || "")) || null);
  const index = done.findIndex((d) => !d);
  return { chain, done, index, current: index >= 0 ? chain[index] : null };
}

/** Load the active approvals of these documents onto doc.__wfApprovals */
async function attachApprovals(kind, docs) {
  if (!docs.length || !CONFIG.levels[kind]?.length) return docs;
  const rows = await WorkflowApproval.findAll({
    where: { kind, documentId: docs.map((d) => d.id), active: true },
    order: [["createdAt", "ASC"]], raw: true,
  });
  const ids = [...new Set(rows.map((r) => r.userId))];
  const names = {};
  if (ids.length) {
    const [users] = await sequelize.query("SELECT id, firstName, lastName FROM users WHERE id IN (?)", { replacements: [ids] });
    for (const u of users) names[u.id] = `${u.firstName || ""} ${u.lastName || ""}`.trim();
  }
  const byDoc = {};
  for (const r of rows) (byDoc[r.documentId] ||= []).push({ ...r, userName: names[r.userId] || "" });
  for (const d of docs) d.__wfApprovals = byDoc[d.id] || [];
  return docs;
}

/** Progress shown on the document while it waits for its approvals */
function approvalProgress(kind, doc) {
  const st = approvalState(kind, doc);
  if (!st) return null;
  return {
    total: st.chain.length,
    approved: st.done.filter(Boolean).length,
    waitingFor: st.current ? st.current.name : null,
    levels: st.chain.map((lv, i) => ({
      name: lv.name,
      approvedBy: st.done[i]?.userName || null,
      approvedAt: st.done[i]?.createdAt || null,
    })),
  };
}

/**
 * The rules of `action` for THIS document: for "approve" past the first
 * level, the permission of the level now due — and nobody approves two
 * levels of the same document (admins excepted).
 */
function docRules(kind, action, doc, ctx) {
  const rules = rulesOf(kind, action);
  if (action !== "approve") return rules;
  const st = approvalState(kind, doc);
  if (!st || !st.current || st.index === 0) return rules;
  if (ctx && !ctx.isAdmin && st.done.some((a) => a && String(a.userId) === String(ctx.userId))) return [];
  return rules.map((r) => ({ ...r, perm: st.current.permission }));
}

// actions after which the next person in line is notified
const NOTIFY_AFTER = new Set(["submit", "review", "approve", "send", "receive", "issue", "pay", "recordPayment", "disburse", "reject"]);

function deactivateApprovals(kind, documentId) {
  return WorkflowApproval.update({ active: false }, { where: { kind, documentId, active: true } }).catch(() => {});
}

const isOwner = (kind, doc, userId) =>
  WORKFLOWS[kind].owner.some((f) => doc && doc[f] && String(doc[f]) === String(userId));

/** ctx = { userId, perms: Set, isAdmin } */
async function workflowContext(req, projectId) {
  await ensureWorkflowConfig();
  const { resolveUserPermissions } = require("./permissionResolver");
  const perms = await resolveUserPermissions(req.userId, projectId || null);
  return { userId: req.userId, perms, isAdmin: await isAdminUser(req.userId) };
}

const adminCache = new Map(); // userId → { v, t }
async function isAdminUser(userId) {
  const hit = adminCache.get(userId);
  if (hit && Date.now() - hit.t < 30_000) return hit.v;
  const [rows] = await sequelize.query(
    `SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.roleId
      WHERE ur.userId = ? AND ur.projectId IS NULL AND r.slug IN (${ADMIN_ROLE_SLUGS.map(() => "?").join(",")}) LIMIT 1`,
    { replacements: [userId, ...ADMIN_ROLE_SLUGS] },
  );
  const v = rows.length > 0;
  adminCache.set(userId, { v, t: Date.now() });
  return v;
}

function ruleAllows(kind, rule, doc, ctx) {
  if (!rule.from.includes(doc.status)) return false;
  if (rule.when && !rule.when(doc)) return false;
  // strict: a named person's own step — admins do not bypass it
  if (rule.strict && rule.assignee) return String(doc[rule.assignee] || "") === String(ctx.userId);
  if (rule.perm && !ctx.perms.has(rule.perm)) return false;
  if (ctx.isAdmin) return true; // admins may do every step
  if (rule.assignee && String(doc[rule.assignee] || "") !== String(ctx.userId)) return false;
  const mine = isOwner(kind, doc, ctx.userId);
  if (rule.owner && !mine) return false;
  if (rule.notOwner && mine) return false;
  return true;
}

/** Names of the actions `ctx` may take on `doc` right now */
function allowedActions(kind, doc, ctx) {
  const out = [];
  for (const action of Object.keys(WORKFLOWS[kind].actions)) {
    if (docRules(kind, action, doc, ctx).some((r) => ruleAllows(kind, r, doc, ctx))) out.push(action);
  }
  return out;
}

/**
 * Sequelize `where` fragment for "documents relevant to this user":
 * created by him, handled by him (actor column or a comment he left), or
 * sitting at a status where one of his workflow steps applies.
 * Admins: no restriction (returns null).
 */
function relevanceWhere(kind, ctx) {
  if (ctx.isAdmin) return null;
  const wf = WORKFLOWS[kind];
  const or = [];
  for (const f of [...wf.owner, ...wf.actors]) or.push({ [f]: ctx.userId });
  const statuses = new Set();
  for (const action of Object.keys(wf.actions)) {
    for (const r of rulesOf(kind, action)) {
      if (r.owner || r.assignee) continue; // covered by owner/actor columns
      if (!r.step && action !== "reject") continue;
      if (r.perm && ctx.perms.has(r.perm)) r.from.forEach((s) => statuses.add(s));
    }
  }
  // holders of an extra approval level see what waits for approval
  if ((CONFIG.levels[kind] || []).some((l) => ctx.perms.has(l.permission))) {
    rulesOf(kind, "approve").forEach((r) => r.from.forEach((st) => statuses.add(st)));
  }
  if (wf.alwaysVisible && ctx.perms.has(wf.alwaysVisible.perm)) wf.alwaysVisible.statuses.forEach((s) => statuses.add(s));
  if (statuses.size) or.push({ status: { [Op.in]: [...statuses] } });
  if (wf.history) {
    const uid = sequelize.escape(ctx.userId);
    or.push({ id: { [Op.in]: literal(`(SELECT ${wf.history.fk} FROM ${wf.history.table} WHERE userId = ${uid})`) } });
  }
  return { [Op.or]: or };
}

/** May this user open document `id` at all? (detail endpoints) */
async function isRelevant(kind, id, ctx) {
  const rel = relevanceWhere(kind, ctx);
  if (!rel) return true;
  return (await WORKFLOWS[kind].model().count({ where: { [Op.and]: [{ id }, rel] } })) > 0;
}

/** Adds `relevanceWhere` to an existing where object (in place) */
function applyRelevance(where, kind, ctx) {
  const rel = relevanceWhere(kind, ctx);
  if (!rel) return where;
  where[Op.and] = [...(where[Op.and] || []), rel];
  return where;
}

/**
 * Plain rows (from Sequelize instances or objects) with `myActions` and,
 * while a document waits for several approval levels, `approvalProgress`.
 */
async function withActions(kind, rows, ctx) {
  const plain = rows.map((r) => (typeof r?.toJSON === "function" ? r.toJSON() : { ...r }));
  await attachApprovals(kind, plain);
  return plain.map((p) => {
    const progress = approvalProgress(kind, p);
    const { __wfApprovals, ...row } = p;
    row.myActions = allowedActions(kind, p, ctx);
    if (progress) row.approvalProgress = progress;
    return row;
  });
}

/**
 * Route guard: the current user must be allowed to take `action` on the
 * document NOW (right status + his permission + owner rules). Admins pass any
 * step whose status matches.
 */
function workflowGuard(kind, actionOrFn) {
  return async (req, res, next) => {
    let action = actionOrFn;
    try {
      const doc = await WORKFLOWS[kind].load(req);
      if (!doc) return errorResponse(res, `${KIND_LABEL[kind][0].toUpperCase()}${KIND_LABEL[kind].slice(1)} not found`, 404);
      const ctx = await workflowContext(req, req.params.projectId || doc.projectId);
      if (typeof action === "function") action = action(req, doc); // e.g. PUT that pays vs edits
      if (action === "approve") await attachApprovals(kind, [doc]);
      const rules = docRules(kind, action, doc, ctx);
      if (rules.some((r) => ruleAllows(kind, r, doc, ctx))) {
        req.workflowDoc = doc;
        req.userPermissions = ctx.perms;
        const st = action === "approve" ? approvalState(kind, doc) : null;
        if (st && st.current) {
          const record = () => WorkflowApproval.create({
            kind, documentId: doc.id, levelId: st.current.id, levelName: st.current.name,
            userId: ctx.userId, comment: req.body?.comment || req.body?.note || null,
          });
          const next_ = st.chain[st.index + 1];
          if (next_) {
            // not the last level: record it, the document keeps its status
            await record();
            notifyApprovalLevel(kind, doc, next_, ctx.userId);
            doc.__wfApprovals = [...(doc.__wfApprovals || []), { levelId: st.current.id, userId: ctx.userId, createdAt: new Date() }];
            return successResponse(res, { approvalProgress: approvalProgress(kind, doc) },
              `${st.current.name} recorded — now waiting for: ${next_.name}.`);
          }
          // last level: the controller approves; keep the record once it succeeded
          res.on("finish", () => { if (res.statusCode < 400) record().catch(() => {}); });
        }
        // the document goes back → its approvals start over
        if (["reject", "submit", "cancel", "edit"].includes(action)) {
          res.on("finish", () => { if (res.statusCode < 400) deactivateApprovals(kind, doc.id); });
        }
        // tell whoever acts next (in-app + SMS); a rejection goes back to the creator
        if (kind !== "letter" && NOTIFY_AFTER.has(action)) {
          res.on("finish", () => {
            if (res.statusCode >= 400) return;
            const sn = require("../services/stepNotifier");
            if (action === "reject") sn.notifyRejected(kind, doc.id, ctx.userId);
            else sn.notifyNextActors(kind, doc.id, ctx.userId);
          });
        }
        return next();
      }
      if (action === "approve") {
        const st = approvalState(kind, doc);
        if (st && st.current && st.index > 0) {
          if (!ctx.isAdmin && st.done.some((a) => a && String(a.userId) === String(ctx.userId)))
            return errorResponse(res, `You already approved this ${KIND_LABEL[kind]} at "${st.done.find((a) => a && String(a.userId) === String(ctx.userId)).levelName}" — "${st.current.name}" must be given by someone else.`, 403);
          if (!ctx.perms.has(st.current.permission))
            return errorResponse(res, `This ${KIND_LABEL[kind]} is waiting for "${st.current.name}" — you are not an approver at that level.`, 403);
        }
      }
      // explain why
      const statusOk = rules.some((r) => r.from.includes(doc.status));
      const assigned = rules.find((r) => r.assignee && r.from.includes(doc.status) && (!r.when || r.when(doc)));
      if (assigned && String(doc[assigned.assignee] || "") !== String(ctx.userId)) {
        const why = assigned.assignee === "senderId"
          ? `it was written on behalf of someone else — only that person can ${ACTION_LABEL[action] || action} it`
          : `it was forwarded to a named person — only that person can ${ACTION_LABEL[action] || action} it`;
        return errorResponse(res, `You cannot ${ACTION_LABEL[action] || action} this ${KIND_LABEL[kind]}: ${why}.`, 403);
      }
      const what = `${ACTION_LABEL[action] || action} this ${KIND_LABEL[kind]}`;
      if (!statusOk) return errorResponse(res, `You cannot ${what} while it is "${doc.status}".`, 400);
      const hasPerm = rules.some((r) => r.from.includes(doc.status) && (!r.perm || ctx.perms.has(r.perm)));
      if (!hasPerm) return errorResponse(res, `This step is not yours — you don't have permission to ${what}.`, 403);
      const owner = isOwner(kind, doc, ctx.userId);
      if (rules.some((r) => r.notOwner) && owner) return errorResponse(res, `You created this ${KIND_LABEL[kind]} — someone else must ${ACTION_LABEL[action] || action} it.`, 403);
      return errorResponse(res, `Only the person who created this ${KIND_LABEL[kind]} can ${ACTION_LABEL[action] || action} it.`, 403);
    } catch (err) {
      next(err);
    }
  };
}

// "waiting for your approval" for the holders of the next level
function notifyApprovalLevel(kind, doc, level, byUserId) {
  const { notifyUsersWithPermission } = require("./notify");
  const ref = doc.requisitionNo || doc.lpoNo || doc.lpoNumber || doc.invoiceNo || doc.invoiceNumber || doc.reference || doc.requestNo || "";
  notifyUsersWithPermission(level.permission, {
    type: "workflow_approval",
    title: `${KIND_LABEL[kind][0].toUpperCase()}${KIND_LABEL[kind].slice(1)} waiting for ${level.name}`,
    message: `${ref ? ref + " " : ""}has passed the previous approval and needs your ${level.name}.`,
    link: doc.projectId ? `/projects/${doc.projectId}` : null,
    entityType: kind,
    entityId: doc.id,
    createdById: byUserId,
  }, { excludeUserId: byUserId });
}

/**
 * Route guard for reading a document or commenting on it: only people
 * involved (creator, a step owner, someone who handled or commented on it;
 * admins) — the same rule as the lists.
 */
function relevanceGuard(kind, what = "open") {
  return async (req, res, next) => {
    try {
      const doc = await WORKFLOWS[kind].load(req);
      if (!doc) return errorResponse(res, `${KIND_LABEL[kind][0].toUpperCase()}${KIND_LABEL[kind].slice(1)} not found`, 404);
      const ctx = await workflowContext(req, req.params.projectId || doc.projectId);
      if (!(await isRelevant(kind, doc.id, ctx)))
        return errorResponse(res, `This ${KIND_LABEL[kind]} is not assigned to you — you cannot ${ACTION_LABEL[what] || what} it.`, 403);
      req.workflowDoc = doc;
      req.workflowCtx = ctx;
      next();
    } catch (err) {
      next(err);
    }
  };
}

module.exports = {
  isDelegatedLetter,
  CONFIGURABLE, loadWorkflowConfig, stepEnabled, rulesOf,
  ADMIN_ROLE_SLUGS, WORKFLOW_PERMISSIONS, WORKFLOWS,
  workflowContext, isAdminUser, allowedActions, relevanceWhere, applyRelevance, withActions, workflowGuard, isRelevant, relevanceGuard,
};
