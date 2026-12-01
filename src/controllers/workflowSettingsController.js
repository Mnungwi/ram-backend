// Administration → Workflow Settings: who performs each step of the
// multi-step documents, segregation of duties, optional steps and extra
// approval levels. Stored in the DB (models/workflowSetting.model.js) and
// merged over the code defaults by utils/workflow.js.
const { WorkflowStepSetting, WorkflowApprovalLevel } = require("../models/workflowSetting.model");
const { Permission } = require("../models/index");
const { WORKFLOWS, CONFIGURABLE, loadWorkflowConfig } = require("../utils/workflow");
const { successResponse, errorResponse } = require("../utils/response");
const { audit } = require("../utils/audit");

const LEVEL_KINDS = Object.keys(CONFIGURABLE).filter((k) => !CONFIGURABLE[k].noLevels && WORKFLOWS[k]?.actions?.approve);

// default creator rule of a step, straight from the code definitions
function defaultNotOwner(kind, action) {
  const r = WORKFLOWS[kind].actions[action];
  return (Array.isArray(r) ? r : [r]).some((x) => x.notOwner);
}

async function knownPermission(name) {
  return !!(await Permission.findOne({ where: { name } }));
}

// GET /api/workflow-settings
exports.getSettings = async (req, res, next) => {
  try {
    const [steps, levels, perms] = await Promise.all([
      WorkflowStepSetting.findAll({ raw: true }),
      WorkflowApprovalLevel.findAll({ order: [["kind", "ASC"], ["sortOrder", "ASC"], ["createdAt", "ASC"]], raw: true }),
      Permission.findAll({ attributes: ["name", "description"], order: [["name", "ASC"]], raw: true }),
    ]);
    const saved = new Map(steps.map((s) => [`${s.kind}.${s.action}`, s]));
    const documents = Object.entries(CONFIGURABLE).map(([kind, conf]) => ({
      kind,
      label: conf.label,
      hasAmount: !!conf.amountField,
      supportsLevels: LEVEL_KINDS.includes(kind),
      steps: Object.entries(conf.steps).map(([action, def]) => {
        const s = saved.get(`${kind}.${action}`);
        return {
          action,
          label: def.label,
          optional: !!def.optional,
          ownerStep: !!def.ownerStep,
          defaultPermission: def.perm,
          defaultNotOwner: defaultNotOwner(kind, action),
          permission: s?.permission || def.perm,
          notOwner: s && s.notOwner !== null ? !!s.notOwner : defaultNotOwner(kind, action),
          enabled: s ? !!Number(s.enabled) : true, // TINYINT 0/1
          customised: !!s,
        };
      }),
      levels: levels.filter((l) => l.kind === kind).map((l) => ({ ...l, active: !!Number(l.active), minAmount: l.minAmount === null ? null : Number(l.minAmount) })),
    }));
    return successResponse(res, { documents, permissions: perms });
  } catch (err) {
    next(err);
  }
};

// PUT /api/workflow-settings/steps  { steps: [{ kind, action, permission, notOwner, enabled }] }
exports.saveSteps = async (req, res, next) => {
  try {
    const list = Array.isArray(req.body?.steps) ? req.body.steps : [];
    for (const s of list) {
      const def = CONFIGURABLE[s.kind]?.steps?.[s.action];
      if (!def) return errorResponse(res, `Unknown step ${s.kind}.${s.action}`, 400);
      if (s.permission && !(await knownPermission(s.permission))) return errorResponse(res, `Unknown permission "${s.permission}"`, 400);
      if (s.enabled === false && !def.optional) return errorResponse(res, `"${def.label}" cannot be switched off`, 400);
    }
    for (const s of list) {
      const def = CONFIGURABLE[s.kind].steps[s.action];
      const values = {
        // store only what differs from the code default (null = default)
        permission: s.permission && s.permission !== def.perm ? s.permission : null,
        notOwner: def.ownerStep || s.notOwner === undefined || !!s.notOwner === defaultNotOwner(s.kind, s.action) ? null : !!s.notOwner,
        enabled: def.optional ? s.enabled !== false : true,
        updatedById: req.userId,
      };
      const isDefault = values.permission === null && values.notOwner === null && values.enabled === true;
      const existing = await WorkflowStepSetting.findOne({ where: { kind: s.kind, action: s.action } });
      if (isDefault) { if (existing) await existing.destroy(); }
      else if (existing) await existing.update(values);
      else await WorkflowStepSetting.create({ kind: s.kind, action: s.action, ...values });
    }
    await loadWorkflowConfig();
    audit({ req, userId: req.userId, action: "workflow_settings.update", resource: "workflow", newValues: { steps: list } });
    return exports.getSettings(req, res, next);
  } catch (err) {
    next(err);
  }
};

function levelValues(body) {
  const v = {
    name: String(body.name || "").trim(),
    permission: String(body.permission || "").trim(),
    minAmount: body.minAmount === "" || body.minAmount === null || body.minAmount === undefined ? null : Number(body.minAmount),
    sortOrder: Number.isFinite(Number(body.sortOrder)) ? Number(body.sortOrder) : 1,
    active: body.active !== false,
  };
  return v;
}

async function validateLevel(kind, v) {
  if (!LEVEL_KINDS.includes(kind)) return "Approval levels are not available for this document type";
  if (!v.name) return "Level name is required";
  if (!v.permission) return "Choose who approves at this level (permission)";
  if (!(await knownPermission(v.permission))) return `Unknown permission "${v.permission}"`;
  if (v.minAmount !== null && (!Number.isFinite(v.minAmount) || v.minAmount < 0)) return "Minimum amount must be a positive number";
  return null;
}

// POST /api/workflow-settings/levels  { kind, name, permission, minAmount, sortOrder }
exports.createLevel = async (req, res, next) => {
  try {
    const v = levelValues(req.body || {});
    const err = await validateLevel(req.body?.kind, v);
    if (err) return errorResponse(res, err, 400);
    if (!CONFIGURABLE[req.body.kind].amountField) v.minAmount = null;
    const level = await WorkflowApprovalLevel.create({ kind: req.body.kind, ...v });
    await loadWorkflowConfig();
    audit({ req, userId: req.userId, action: "workflow_level.create", resource: "workflow", resourceId: level.id, newValues: { kind: level.kind, name: level.name } });
    return successResponse(res, { level }, "Approval level added", 201);
  } catch (err) {
    next(err);
  }
};

// PUT /api/workflow-settings/levels/:id
exports.updateLevel = async (req, res, next) => {
  try {
    const level = await WorkflowApprovalLevel.findByPk(req.params.id);
    if (!level) return errorResponse(res, "Approval level not found", 404);
    const v = levelValues({ ...level.toJSON(), ...req.body });
    const err = await validateLevel(level.kind, v);
    if (err) return errorResponse(res, err, 400);
    if (!CONFIGURABLE[level.kind].amountField) v.minAmount = null;
    await level.update(v);
    await loadWorkflowConfig();
    audit({ req, userId: req.userId, action: "workflow_level.update", resource: "workflow", resourceId: level.id, newValues: { kind: level.kind, name: level.name } });
    return successResponse(res, { level }, "Approval level saved");
  } catch (err) {
    next(err);
  }
};

// DELETE /api/workflow-settings/levels/:id
exports.deleteLevel = async (req, res, next) => {
  try {
    const level = await WorkflowApprovalLevel.findByPk(req.params.id);
    if (!level) return errorResponse(res, "Approval level not found", 404);
    await level.destroy();
    await loadWorkflowConfig();
    audit({ req, userId: req.userId, action: "workflow_level.delete", resource: "workflow", resourceId: req.params.id, newValues: { kind: level.kind, name: level.name } });
    return successResponse(res, {}, "Approval level removed");
  } catch (err) {
    next(err);
  }
};
