const { Op } = require("sequelize");
const {
  User,
  Role,
  Permission,
  UserRole,
  UserPermission,
  Project,
  TeamMember,
  ProjectStorekeeper,
} = require("../models/index");
const { resolveUserPermissions } = require("../utils/permissionResolver");
const { projectAccess } = require("../utils/projectAccess");
const { successResponse, errorResponse } = require("../utils/response");
const { audit } = require("../utils/audit");

// ============================================================================
// USER ACCESS — ruhusa binafsi za mtumiaji (juu ya role/group yake)
//
//  • Role inaamua anachoweza kufanya; ruhusa binafsi zinaongeza (grant) au kunyima (deny).
//  • Ruhusa binafsi inaweza kuwa ya JUMLA (kila mahali) au ya PROJECT MOJA.
//  • Deny inashinda kila kitu. Watumiaji wawili wa group moja wanaweza kuwa tofauti kabisa.
//  • Kiwango cha project: Full (anaona na maelezo) / Summary (muhtasari tu) / None (haioni) / Inherit.
// ============================================================================

const ROLE_ATTRS = ["id", "name", "slug", "color"];

async function permIds(names) {
  const rows = await Permission.findAll({ where: { name: names }, attributes: ["id", "name"] });
  return Object.fromEntries(rows.map((r) => [r.name, r.id]));
}

/** Weka au ondoa ruhusa binafsi moja (type null = rudi kwenye ya role) */
async function setOverride(userId, permissionId, projectId, type, byId) {
  await UserPermission.destroy({ where: { userId, permissionId, projectId: projectId || null } });
  if (type) await UserPermission.create({ userId, permissionId, projectId: projectId || null, type, grantedById: byId });
}

/** Ruhusa zinazotoka kwenye roles pekee (bila overrides) kwa scope hii */
async function rolePermissions(userId, projectId) {
  const urs = await UserRole.findAll({ where: { userId } });
  const set = new Set();
  for (const ur of urs.filter((u) => u.projectId === null || (projectId && u.projectId === projectId))) {
    const role = await Role.findByPk(ur.roleId, { include: [{ model: Permission, as: "permissions", through: { attributes: [] }, attributes: ["name"] }] });
    (role?.permissions || []).forEach((p) => set.add(p.name));
  }
  return set;
}

function guardSelf(req, userId) {
  if (req.userId === userId) return "You cannot change your own access — ask another administrator.";
  return null;
}

// GET /users/:userId/access — muhtasari: roles, projects (kiwango + chanzo), idadi ya overrides
exports.getAccess = async (req, res, next) => {
  try {
    const { userId } = req.params;
    const user = await User.findByPk(userId, { attributes: ["id", "firstName", "lastName", "email", "jobTitle", "avatar", "isActive"] });
    if (!user) return errorResponse(res, "User not found", 404);

    const [userRoles, projects, team, stores, overrides] = await Promise.all([
      UserRole.findAll({ where: { userId } }),
      Project.findAll({ attributes: ["id", "name", "projectCode", "status", "projectManagerId", "createdById"], order: [["name", "ASC"]] }),
      TeamMember.findAll({ where: { userId, isActive: true }, attributes: ["projectId", "role"] }),
      ProjectStorekeeper.findAll({ where: { userId, isActive: true }, attributes: ["projectId"] }),
      UserPermission.findAll({ where: { userId }, include: [{ model: Permission, as: "permission", attributes: ["id", "name", "group"] }] }),
    ]);

    const roleRows = await Role.findAll({ where: { id: userRoles.map((r) => r.roleId) }, attributes: ROLE_ATTRS });
    const roleById = Object.fromEntries(roleRows.map((r) => [r.id, r]));
    const projectById = Object.fromEntries(projects.map((p) => [p.id, p]));
    const roles = userRoles.map((ur) => ({
      ...(roleById[ur.roleId]?.toJSON() || { id: ur.roleId, name: "Role" }),
      projectId: ur.projectId,
      projectName: ur.projectId ? projectById[ur.projectId]?.name || "Project" : null,
    }));

    const global = await resolveUserPermissions(userId, null);
    const rolesGlobal = await rolePermissions(userId, null);

    const projectRows = [];
    for (const p of projects) {
      const via = [];
      const t = team.find((x) => x.projectId === p.id);
      if (t) via.push(`Team${t.role ? ` (${t.role})` : ""}`);
      if (stores.some((s) => s.projectId === p.id)) via.push("Storekeeper");
      if (p.projectManagerId === userId) via.push("Project manager");
      if (p.createdById === userId) via.push("Created it");
      roles.filter((r) => r.projectId === p.id).forEach((r) => via.push(`Role: ${r.name}`));
      const ov = overrides.filter((o) => o.projectId === p.id);
      const has = (name, type) => ov.some((o) => o.permission?.name === name && o.type === type);
      let explicit = null;
      if (has("project:view", "deny")) explicit = "none";
      else if (has("project:view_details", "deny")) explicit = "summary";
      else if (has("project:view", "grant")) explicit = "full";
      const access = await projectAccess(userId, p.id);
      projectRows.push({
        id: p.id,
        name: p.name,
        projectCode: p.projectCode,
        status: p.status,
        via,
        explicit, // kiwango kilichowekwa kwa mkono (au null = inherit)
        level: !access.canSee ? "none" : access.canDetails ? "full" : "summary",
        overrides: ov.length,
      });
    }

    return successResponse(res, {
      user,
      roles,
      viewAll: global.has("project:view_all"),
      roleViewAll: rolesGlobal.has("project:view_all"),
      projects: projectRows,
      overrides: {
        global: overrides.filter((o) => !o.projectId).length,
        project: overrides.filter((o) => o.projectId).length,
      },
    });
  } catch (err) {
    next(err);
  }
};

// GET /users/:userId/access/permissions?projectId= — ruhusa zote kwa scope hii
exports.getPermissions = async (req, res, next) => {
  try {
    const { userId } = req.params;
    const projectId = req.query.projectId || null;
    const user = await User.findByPk(userId, { attributes: ["id"] });
    if (!user) return errorResponse(res, "User not found", 404);

    const [perms, fromRoles, effective, overrides] = await Promise.all([
      Permission.findAll({ attributes: ["id", "name", "resource", "action", "group", "description"], order: [["resource", "ASC"], ["action", "ASC"]] }),
      rolePermissions(userId, projectId),
      resolveUserPermissions(userId, projectId),
      UserPermission.findAll({
        where: { userId, projectId: projectId ? { [Op.in]: [projectId] } : null },
        include: [{ model: Permission, as: "permission", attributes: ["name"] }],
      }),
    ]);
    // Kwa scope ya project: overrides za jumla pia zinaathiri (zinaonyeshwa kama "global")
    const globalOv = projectId
      ? await UserPermission.findAll({ where: { userId, projectId: null }, include: [{ model: Permission, as: "permission", attributes: ["name"] }] })
      : [];
    const ovMap = Object.fromEntries(overrides.map((o) => [o.permission?.name, o.type]));
    const gMap = Object.fromEntries(globalOv.map((o) => [o.permission?.name, o.type]));

    return successResponse(res, {
      projectId,
      permissions: perms.map((p) => ({
        id: p.id,
        name: p.name,
        resource: p.resource,
        action: p.action,
        group: p.group,
        description: p.description,
        fromRole: fromRoles.has(p.name),
        override: ovMap[p.name] || null, // grant | deny | null
        globalOverride: gMap[p.name] || null,
        effective: effective.has(p.name),
      })),
    });
  } catch (err) {
    next(err);
  }
};

// PUT /users/:userId/access/permissions  { projectId?, permission | permissions[], type: grant|deny|null }
exports.setPermission = async (req, res, next) => {
  try {
    const { userId } = req.params;
    const selfErr = guardSelf(req, userId);
    if (selfErr) return errorResponse(res, selfErr, 403);
    const { projectId = null, type = null } = req.body || {};
    const names = [].concat(req.body.permissions || req.body.permission || []).filter(Boolean);
    if (!names.length) return errorResponse(res, "Choose a permission", 400);
    if (type && !["grant", "deny"].includes(type)) return errorResponse(res, "type must be grant, deny or null", 400);
    if (projectId && !(await Project.findByPk(projectId, { attributes: ["id"] }))) return errorResponse(res, "Project not found", 404);
    const user = await User.findByPk(userId, { attributes: ["id"] });
    if (!user) return errorResponse(res, "User not found", 404);

    const ids = await permIds(names);
    for (const n of names) {
      if (!ids[n]) return errorResponse(res, `Unknown permission: ${n}`, 400);
      await setOverride(userId, ids[n], projectId, type, req.userId);
    }
    await audit({ userId: req.userId, action: "set_user_permission", resource: "user", resourceId: userId, newValues: { permissions: names, projectId, type }, req, projectId });
    return successResponse(res, null, type ? `${names.length} permission(s) ${type === "grant" ? "allowed" : "denied"}` : "Reset to role default");
  } catch (err) {
    next(err);
  }
};

// PUT /users/:userId/access/projects/:projectId  { level: full | summary | none | inherit }
exports.setProjectLevel = async (req, res, next) => {
  try {
    const { userId, projectId } = req.params;
    const selfErr = guardSelf(req, userId);
    if (selfErr) return errorResponse(res, selfErr, 403);
    const { level } = req.body || {};
    if (!["full", "summary", "none", "inherit"].includes(level)) return errorResponse(res, "Invalid level", 400);
    if (!(await Project.findByPk(projectId, { attributes: ["id"] }))) return errorResponse(res, "Project not found", 404);
    const ids = await permIds(["project:view", "project:view_details"]);
    const by = req.userId;
    if (level === "inherit") {
      await setOverride(userId, ids["project:view"], projectId, null, by);
      await setOverride(userId, ids["project:view_details"], projectId, null, by);
    } else if (level === "full") {
      await setOverride(userId, ids["project:view"], projectId, "grant", by);
      await setOverride(userId, ids["project:view_details"], projectId, "grant", by);
    } else if (level === "summary") {
      await setOverride(userId, ids["project:view"], projectId, "grant", by);
      await setOverride(userId, ids["project:view_details"], projectId, "deny", by);
    } else {
      await setOverride(userId, ids["project:view"], projectId, "deny", by);
      await setOverride(userId, ids["project:view_details"], projectId, null, by);
    }
    await audit({ userId: req.userId, action: "set_project_access", resource: "user", resourceId: userId, newValues: { projectId, level }, req, projectId });
    const access = await projectAccess(userId, projectId);
    return successResponse(res, { level: !access.canSee ? "none" : access.canDetails ? "full" : "summary" }, "Project access updated");
  } catch (err) {
    next(err);
  }
};

// DELETE /users/:userId/access/overrides?projectId=  — ondoa ruhusa binafsi zote za scope hiyo
exports.resetOverrides = async (req, res, next) => {
  try {
    const { userId } = req.params;
    const selfErr = guardSelf(req, userId);
    if (selfErr) return errorResponse(res, selfErr, 403);
    const where = { userId };
    if (req.query.scope === "global") where.projectId = null;
    else if (req.query.projectId) where.projectId = req.query.projectId;
    const n = await UserPermission.destroy({ where });
    await audit({ userId: req.userId, action: "reset_user_permissions", resource: "user", resourceId: userId, newValues: { scope: req.query.scope || req.query.projectId || "all", removed: n }, req });
    return successResponse(res, { removed: n }, `${n} personal permission(s) removed`);
  } catch (err) {
    next(err);
  }
};
