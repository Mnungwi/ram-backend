// Copy planning data from one project into another — activities (with their
// budget lines) and the material budget — so a new project starts from an
// earlier one instead of being typed again. Everything copied is an ordinary
// record of the target project afterwards: edit or delete it as usual.
//
//   GET  /api/projects/:projectId/copy/sources            projects to copy from
//   GET  /api/projects/:projectId/copy/from/:sourceId     what can be copied
//   POST /api/projects/:projectId/copy/from/:sourceId     copy the selection
const { Op } = require("sequelize");
const { sequelize } = require("../config/database");
const { Project, Activity, ProjectPhase, Budget, MaterialBudget, Product } = require("../models/index");
const { visibleProjectIds, projectAccess } = require("../utils/projectAccess");
const { resolveUserPermissions } = require("../utils/permissionResolver");
const { PERMISSIONS: P } = require("../config/permissions");
const { successResponse, errorResponse } = require("../utils/response");
const { audit } = require("../utils/audit");

// fields that describe the plan; progress/status/actuals start fresh
const ACTIVITY_SKIP = new Set(["id", "projectId", "status", "progress", "completedDate", "createdAt", "updatedAt"]);
const DAY = 864e5;

const toDate = (d) => (d ? new Date(`${String(d).slice(0, 10)}T00:00:00Z`) : null);
const fmt = (d) => d.toISOString().slice(0, 10);
const shift = (d, days) => (d ? fmt(new Date(toDate(d).getTime() + days * DAY)) : d);

async function canSee(req, projectId) {
  return (await projectAccess(req.userId, projectId)).canSee;
}

// GET /projects/:projectId/copy/sources
exports.listSources = async (req, res, next) => {
  try {
    const ids = await visibleProjectIds(req.userId); // null = all
    const where = { id: { [Op.ne]: req.params.projectId } };
    if (ids !== null) where.id = { [Op.and]: [{ [Op.ne]: req.params.projectId }, { [Op.in]: ids.length ? ids : ["-"] }] };
    const projects = await Project.findAll({ where, attributes: ["id", "name", "projectCode", "status", "startDate"], order: [["createdAt", "DESC"]], raw: true });
    const pIds = projects.map((p) => p.id);
    const count = async (Model) => {
      if (!pIds.length) return {};
      const rows = await Model.findAll({ where: { projectId: pIds }, attributes: ["projectId", [sequelize.fn("COUNT", sequelize.col("id")), "n"]], group: ["projectId"], raw: true });
      return Object.fromEntries(rows.map((r) => [r.projectId, Number(r.n)]));
    };
    const [acts, buds, mats] = await Promise.all([count(Activity), count(Budget), count(MaterialBudget)]);
    return successResponse(res, {
      projects: projects
        .map((p) => ({ id: p.id, name: p.name, code: p.projectCode, status: p.status, startDate: p.startDate, activities: acts[p.id] || 0, budgets: buds[p.id] || 0, materials: mats[p.id] || 0 }))
        .filter((p) => p.activities || p.materials),
    });
  } catch (err) {
    next(err);
  }
};

// GET /projects/:projectId/copy/from/:sourceId
exports.preview = async (req, res, next) => {
  try {
    const { projectId, sourceId } = req.params;
    if (!(await canSee(req, sourceId))) return errorResponse(res, "You cannot open that project", 403);
    const [source, target] = await Promise.all([Project.findByPk(sourceId), Project.findByPk(projectId)]);
    if (!source || !target) return errorResponse(res, "Project not found", 404);
    const [activities, budgets, materials, tActs, tMats] = await Promise.all([
      Activity.findAll({ where: { projectId: sourceId }, include: [{ model: ProjectPhase, as: "phase", attributes: ["id", "name"] }], order: [["startDate", "ASC"], ["name", "ASC"]] }),
      Budget.findAll({ where: { projectId: sourceId }, raw: true }),
      MaterialBudget.findAll({ where: { projectId: sourceId }, include: [{ model: Product, as: "product", attributes: ["id", "name", "code"] }], order: [["createdAt", "ASC"]] }),
      Activity.findAll({ where: { projectId }, attributes: ["name"], raw: true }),
      MaterialBudget.findAll({ where: { projectId }, attributes: ["productId"], raw: true }),
    ]);
    const budgetBy = new Map(budgets.map((b) => [b.activityId, Number(b.budgetAmount) || 0]));
    const tNames = new Set(tActs.map((a) => a.name.trim().toLowerCase()));
    const tProducts = new Set(tMats.map((m) => m.productId));
    return successResponse(res, {
      source: { id: source.id, name: source.name, code: source.projectCode, startDate: source.startDate },
      target: { id: target.id, name: target.name, startDate: target.startDate },
      activities: activities.map((a) => ({
        id: a.id, name: a.name, phase: a.phase?.name || null, startDate: a.startDate, dueDate: a.dueDate,
        budgetAmount: budgetBy.has(a.id) ? budgetBy.get(a.id) : null,
        existsInTarget: tNames.has(a.name.trim().toLowerCase()),
      })),
      materials: materials.map((m) => ({
        id: m.id, productId: m.productId, name: m.product?.name || "Product", code: m.product?.code || null,
        unit: m.unit, quantity: Number(m.quantity) || 0, unitPrice: Number(m.unitPrice) || 0,
        existsInTarget: tProducts.has(m.productId),
      })),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /projects/:projectId/copy/from/:sourceId
 * { activityIds: [], includeBudgets: true, materialIds: [],
 *   dates: "shift" | "keep",       shift = move dates so the plan starts at the new project's start date
 *   existing: "skip" | "replace" }  same activity name / same product already in the new project
 */
exports.copy = async (req, res, next) => {
  try {
    const { projectId, sourceId } = req.params;
    if (projectId === sourceId) return errorResponse(res, "Choose a different project to copy from", 400);
    if (!(await canSee(req, sourceId))) return errorResponse(res, "You cannot open that project", 403);
    const [source, target] = await Promise.all([Project.findByPk(sourceId), Project.findByPk(projectId)]);
    if (!source || !target) return errorResponse(res, "Project not found", 404);

    const body = req.body || {};
    const activityIds = Array.isArray(body.activityIds) ? body.activityIds : [];
    const materialIds = Array.isArray(body.materialIds) ? body.materialIds : [];
    const includeBudgets = body.includeBudgets !== false;
    const replace = body.existing === "replace";
    if (!activityIds.length && !materialIds.length) return errorResponse(res, "Select at least one activity or material", 400);

    const perms = await resolveUserPermissions(req.userId, projectId);
    if (activityIds.length && !perms.has(P.PROJECT_CREATE)) return errorResponse(res, "You don't have permission to add activities to this project", 403);
    if ((materialIds.length || (activityIds.length && includeBudgets)) && !perms.has(P.BUDGET_UPDATE))
      return errorResponse(res, "You don't have permission to change this project's budget", 403);

    const activities = activityIds.length
      ? await Activity.findAll({ where: { projectId: sourceId, id: activityIds }, order: [["startDate", "ASC"]] })
      : [];
    // date shift: the copied plan starts on the new project's start date
    let days = 0;
    if (body.dates !== "keep" && activities.length) {
      const srcStart = toDate(source.startDate) || toDate(activities[0].startDate);
      const tgtStart = toDate(target.startDate) || toDate(fmt(new Date()));
      if (srcStart && tgtStart) days = Math.round((tgtStart - srcStart) / DAY);
    }

    const result = { activities: { created: 0, replaced: 0, skipped: 0 }, budgets: 0, materials: { created: 0, replaced: 0, skipped: 0 } };
    await sequelize.transaction(async (t) => {
      // ── activities (+ their budget line) ──
      const budgets = includeBudgets && activities.length
        ? new Map((await Budget.findAll({ where: { projectId: sourceId, activityId: activities.map((a) => a.id) }, transaction: t })).map((b) => [b.activityId, b]))
        : new Map();
      const existing = new Map((await Activity.findAll({ where: { projectId }, transaction: t })).map((a) => [a.name.trim().toLowerCase(), a]));
      for (const a of activities) {
        const data = {};
        for (const [k, v] of Object.entries(a.get({ plain: true }))) if (!ACTIVITY_SKIP.has(k) && k in Activity.rawAttributes) data[k] = v;
        data.startDate = shift(data.startDate, days);
        data.dueDate = shift(data.dueDate, days);
        const same = existing.get(a.name.trim().toLowerCase());
        let targetActivity;
        if (same && !replace) { result.activities.skipped++; continue; }
        if (same) { await same.update(data, { transaction: t }); targetActivity = same; result.activities.replaced++; }
        else {
          targetActivity = await Activity.create({ ...data, projectId, status: "Pending", progress: 0 }, { transaction: t });
          existing.set(a.name.trim().toLowerCase(), targetActivity);
          result.activities.created++;
        }
        const b = budgets.get(a.id);
        if (b) {
          const row = await Budget.findOne({ where: { projectId, activityId: targetActivity.id }, transaction: t });
          if (row) await row.update({ budgetAmount: b.budgetAmount, category: targetActivity.name, notes: b.notes }, { transaction: t });
          else await Budget.create({ projectId, activityId: targetActivity.id, category: targetActivity.name, budgetAmount: b.budgetAmount, notes: b.notes }, { transaction: t });
          result.budgets++;
        }
      }

      // ── material budget ──
      if (materialIds.length) {
        const mats = await MaterialBudget.findAll({ where: { projectId: sourceId, id: materialIds }, transaction: t });
        const have = new Map((await MaterialBudget.findAll({ where: { projectId, productId: mats.map((m) => m.productId) }, transaction: t })).map((m) => [m.productId, m]));
        for (const m of mats) {
          const data = { unit: m.unit, quantity: m.quantity, unitPrice: m.unitPrice, notes: m.notes };
          const same = have.get(m.productId);
          if (same && !replace) { result.materials.skipped++; continue; }
          if (same) { await same.update(data, { transaction: t }); result.materials.replaced++; }
          else { await MaterialBudget.create({ ...data, projectId, productId: m.productId, createdById: req.userId }, { transaction: t }); result.materials.created++; }
        }
      }
    });

    audit({ req, userId: req.userId, action: "project.copy_plan", resource: "project", resourceId: projectId, projectId, newValues: { from: sourceId, dates: body.dates || "shift", existing: replace ? "replace" : "skip", ...result } });
    const a = result.activities, m = result.materials;
    const parts = [];
    if (activityIds.length) parts.push(`${a.created} activit${a.created === 1 ? "y" : "ies"} added${a.replaced ? `, ${a.replaced} updated` : ""}${a.skipped ? `, ${a.skipped} skipped (already there)` : ""}`);
    if (result.budgets) parts.push(`${result.budgets} budget line(s)`);
    if (materialIds.length) parts.push(`${m.created} material(s) added${m.replaced ? `, ${m.replaced} updated` : ""}${m.skipped ? `, ${m.skipped} skipped (already there)` : ""}`);
    return successResponse(res, { ...result, shiftedDays: days }, `Copied from ${source.name}: ${parts.join(" · ")}.`);
  } catch (err) {
    next(err);
  }
};
