// "It's your turn": after a workflow step (submit, review, approve, send…)
// tell the people who must act NEXT on that document — in-app notification
// and, when switched on, SMS (category "approvals"). Rejections go back to
// whoever created the document. Uses the same rules as the buttons
// (utils/workflow.js), so it notifies exactly the users who would see a
// button — project roles, approval levels and Workflow Settings included.
// Letters notify their own signers in letter.controller.js.
const { User } = require("../models/index");
const { WORKFLOWS, workflowContext, withActions } = require("../utils/workflow");
const { createNotification } = require("../utils/notify");

const NEXT_STEPS = {
  requisition: { review: "review", approve: "approve", issue: "issue materials for", createLpo: "raise an LPO for" },
  lpo: { approve: "approve", send: "send to the supplier", receive: "receive the goods of" },
  payment: { approve: "approve", pay: "pay" },
  invoice: { approve: "approve", recordPayment: "record the payment of" },
  siteFundRequest: { approve: "approve", disburse: "disburse" },
};
const LABEL = { requisition: "Requisition", lpo: "LPO", payment: "Payment", invoice: "Invoice", siteFundRequest: "Site fund request" };

const refOf = (d) => d.requisitionNo || d.lpoNo || d.invoiceNo || d.requestNo || d.reference || "";
const linkOf = (kind, d) => ({
  requisition: `/projects/${d.projectId}/requisitions?open=${d.id}`,
  lpo: `/projects/${d.projectId}/lpo?open=${d.id}`,
  payment: `/projects/${d.projectId}/finance?tab=ledger`,
  invoice: `/projects/${d.projectId}/finance?tab=ledger`,
  siteFundRequest: `/projects/${d.projectId}/finance?tab=sitefund&open=${d.id}`,
}[kind]);

async function describe(kind, d) {
  let project = "";
  if (d.projectId) {
    const { Project } = require("../models/index");
    const p = await Project.findByPk(d.projectId, { attributes: ["name", "projectCode"] });
    project = p ? (p.projectCode || p.name) : "";
  }
  const amount = Number(d.total ?? d.amount ?? d.totalAmount) || 0;
  const what = [LABEL[kind], refOf(d) || (d.description ? `"${String(d.description).slice(0, 40)}"` : "")].filter(Boolean).join(" ");
  const extra = [project && `Project ${project}`, amount ? `TZS ${amount.toLocaleString("en-US")}` : ""].filter(Boolean).join(" · ");
  return { what, extra };
}

/** notify the users whose step it now is on this document */
async function notifyNextActors(kind, docId, actorId) {
  try {
    const steps = NEXT_STEPS[kind];
    if (!steps) return 0;
    const doc = await WORKFLOWS[kind].model().findByPk(docId);
    if (!doc) return 0;
    const users = await User.findAll({ where: { isActive: true }, attributes: ["id"] });
    const people = [], admins = [];
    const { projectAccess } = require("../utils/projectAccess");
    for (const u of users) {
      if (String(u.id) === String(actorId)) continue;
      // only people who can open this project at all
      if (doc.projectId && !(await projectAccess(u.id, doc.projectId)).canSee) continue;
      const ctx = await workflowContext({ userId: u.id }, doc.projectId || null);
      const [row] = await withActions(kind, [doc], ctx);
      const action = Object.keys(steps).find((a) => row.myActions.includes(a));
      if (action) (ctx.isAdmin ? admins : people).push({ userId: u.id, action, waitingFor: row.approvalProgress?.waitingFor });
    }
    // admins can do every step — tell them only when nobody else can
    const targets = people.length ? people : admins;
    if (!targets.length) return 0;
    const d = doc.toJSON();
    const { what, extra } = await describe(kind, d);
    await Promise.all(targets.map((t) => createNotification({
      userId: t.userId,
      type: "workflow_step",
      smsCategory: "approvals",
      title: `${what} is waiting for you to ${steps[t.action]} it`,
      message: [extra, t.waitingFor && `Level: ${t.waitingFor}`].filter(Boolean).join(" · "),
      link: linkOf(kind, d),
      entityType: kind,
      entityId: d.id,
      createdById: actorId || null,
    })));
    return targets.length;
  } catch (err) {
    console.error("stepNotifier: notifyNextActors failed —", err.message);
    return 0;
  }
}

/** a rejected document goes back to whoever created it */
async function notifyRejected(kind, docId, actorId) {
  try {
    const wf = WORKFLOWS[kind];
    if (!wf || !LABEL[kind]) return;
    const doc = await wf.model().findByPk(docId);
    if (!doc) return;
    const d = doc.toJSON();
    const owners = [...new Set(wf.owner.map((f) => d[f]).filter(Boolean))].filter((id) => String(id) !== String(actorId));
    const { what, extra } = await describe(kind, d);
    await Promise.all(owners.map((userId) => createNotification({
      userId, type: "workflow_rejected", smsCategory: "approvals",
      title: `${what} was rejected`, message: extra, link: linkOf(kind, d),
      entityType: kind, entityId: d.id, createdById: actorId || null,
    })));
  } catch (err) {
    console.error("stepNotifier: notifyRejected failed —", err.message);
  }
}

module.exports = { notifyNextActors, notifyRejected };
