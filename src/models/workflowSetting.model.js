const { DataTypes } = require("sequelize");
const { sequelize } = require("../config/database");

// ─── WORKFLOW SETTINGS (Administration → Workflow Settings) ──────────────────
// The steps themselves (statuses and their order) are defined in code —
// utils/workflow.js — because each step does real work (stock issue, LPO
// receipt, fingerprint payment…). What a client can change from the admin,
// without code, is stored here:

// One row per document type + step that was customised. A missing row (or a
// null column) means "use the default from code".
const WorkflowStepSetting = sequelize.define(
  "WorkflowStepSetting",
  {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    kind: { type: DataTypes.STRING(40), allowNull: false },   // requisition, lpo, payment, invoice, siteFundRequest, letter
    action: { type: DataTypes.STRING(40), allowNull: false }, // review, approve, issue, send, …
    permission: { type: DataTypes.STRING(100), allowNull: true }, // who performs the step (null = default)
    notOwner: { type: DataTypes.BOOLEAN, allowNull: true },  // true = the creator may NOT perform it (null = default)
    enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true }, // optional steps only
    updatedById: { type: DataTypes.UUID, allowNull: true },
  },
  {
    tableName: "workflow_step_settings",
    indexes: [{ unique: true, fields: ["kind", "action"], name: "workflow_step_settings_kind_action" }],
  },
);

// Extra approval levels AFTER the normal Approve step, e.g. "Director
// approval for LPOs from TZS 10,000,000". The document only becomes
// Approved once every level that applies to it has approved.
const WorkflowApprovalLevel = sequelize.define(
  "WorkflowApprovalLevel",
  {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    kind: { type: DataTypes.STRING(40), allowNull: false },
    name: { type: DataTypes.STRING(120), allowNull: false },       // shown to users: "Director approval"
    permission: { type: DataTypes.STRING(100), allowNull: false }, // who may approve at this level
    minAmount: { type: DataTypes.DECIMAL(15, 2), allowNull: true }, // applies only from this amount (null = always)
    sortOrder: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
    active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  },
  { tableName: "workflow_approval_levels", indexes: [{ fields: ["kind"] }] },
);

// Who approved which level of which document. `active` turns false when the
// document goes back (rejected / resubmitted / edited) — a new round starts.
const WorkflowApproval = sequelize.define(
  "WorkflowApproval",
  {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    kind: { type: DataTypes.STRING(40), allowNull: false },
    documentId: { type: DataTypes.UUID, allowNull: false },
    levelId: { type: DataTypes.UUID, allowNull: true }, // null = the normal Approve step
    levelName: { type: DataTypes.STRING(120), allowNull: false },
    userId: { type: DataTypes.UUID, allowNull: false },
    comment: { type: DataTypes.TEXT, allowNull: true },
    active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  },
  { tableName: "workflow_approvals", indexes: [{ fields: ["kind", "documentId"], name: "workflow_approvals_doc" }] },
);

module.exports = { WorkflowStepSetting, WorkflowApprovalLevel, WorkflowApproval };
