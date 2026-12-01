const { Op } = require("sequelize");
const { resolveUserPermissions } = require("./permissionResolver");

// ============================================================================
// UPATIKANAJI WA PROJECTS (project access)
//
//  • project:view_all  → anaona projects ZOTE.
//  • Bila hiyo, anaona projects alizopewa tu:
//      - yuko kwenye Team ya project (TeamMember, active)
//      - ni storekeeper wa project (ProjectStorekeeper, active)
//      - ana role au permission (grant) iliyofungwa kwenye project hiyo
//      - ni project manager wake, au ndiye aliyeiunda
//  • project:view_details → kufungua maelezo kamili (tabs zote). Bila hiyo (au ikinyimwa
//    kwa project hiyo kupitia user permission "deny"), anaona muhtasari tu.
// ============================================================================

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function models() {
  return require("../models/index");
}

/** null = projects zote; vinginevyo orodha ya ids anazoweza kuona */
async function accessibleProjectIds(userId, globalPerms) {
  const perms = globalPerms || (await resolveUserPermissions(userId, null));
  const { TeamMember, ProjectStorekeeper, UserRole, UserPermission, Project, Permission } = models();
  // "No access" kwa mkono: deny ya project:view kwenye project hiyo — inashinda Team/role/view_all
  const viewPerm = await Permission.findOne({ where: { name: "project:view" }, attributes: ["id"] });
  const denied = viewPerm
    ? new Set((await UserPermission.findAll({ where: { userId, permissionId: viewPerm.id, type: "deny", projectId: { [Op.ne]: null } }, attributes: ["projectId"] })).map((r) => r.projectId))
    : new Set();
  if (perms.has("project:view_all")) {
    if (!denied.size) return null;
    return (await Project.findAll({ attributes: ["id"] })).map((p) => p.id).filter((id) => !denied.has(id));
  }
  const [team, stores, roles, grants, owned] = await Promise.all([
    TeamMember.findAll({ where: { userId, isActive: true }, attributes: ["projectId"] }),
    ProjectStorekeeper.findAll({ where: { userId, isActive: true }, attributes: ["projectId"] }),
    UserRole.findAll({ where: { userId, projectId: { [Op.ne]: null } }, attributes: ["projectId"] }),
    UserPermission.findAll({ where: { userId, projectId: { [Op.ne]: null }, type: "grant" }, attributes: ["projectId"] }),
    Project.findAll({ where: { [Op.or]: [{ projectManagerId: userId }, { createdById: userId }] }, attributes: ["id"] }),
  ]);
  return [
    ...new Set([
      ...team.map((r) => r.projectId),
      ...stores.map((r) => r.projectId),
      ...roles.map((r) => r.projectId),
      ...grants.map((r) => r.projectId),
      ...owned.map((r) => r.id),
    ].filter((id) => id && !denied.has(id))),
  ];
}

/** { canSee, canDetails } kwa project moja */
async function projectAccess(userId, projectId) {
  const global = await resolveUserPermissions(userId, null);
  const ids = await accessibleProjectIds(userId, global);
  if (!(ids === null || ids.includes(projectId))) return { canSee: false, canDetails: false };
  // Ruhusa za scope ya project (role ya project + grant/deny binafsi za project hiyo)
  const scoped = await resolveUserPermissions(userId, projectId);
  if (!scoped.has("project:view")) return { canSee: false, canDetails: false };
  return { canSee: true, canDetails: scoped.has("project:view_details") };
}

/** Kwa orodha: ana ruhusa ya maelezo kwa kila project? → Map(projectId → bool) */
async function detailsMap(userId, projectIds) {
  const out = new Map();
  for (const id of projectIds) out.set(id, (await resolveUserPermissions(userId, id)).has("project:view_details"));
  return out;
}

/** Projects anazoweza kuona kweli (zilizopewa + project:view kwenye scope yake) */
async function visibleProjectIds(userId) {
  const ids = await accessibleProjectIds(userId);
  if (ids === null) return null;
  const out = [];
  for (const id of ids) if ((await resolveUserPermissions(userId, id)).has("project:view")) out.push(id);
  return out;
}

/** GET /projects: ruhusa ya project:view ya jumla, AU angalau project moja aliyopewa */
async function canListProjects(req, res, next) {
  try {
    const global = await resolveUserPermissions(req.userId, null);
    if (global.has("project:view")) return next();
    const ids = await visibleProjectIds(req.userId);
    if (ids && ids.length) return next();
    return res.status(403).json({ success: false, message: "Access denied. Missing permission(s): project:view" });
  } catch (err) {
    next(err);
  }
}

/**
 * Middleware ya /projects/:projectId/*  — inazuia:
 *   - project asiyoweza kuiona (404, ili isijulikane kama ipo)
 *   - maelezo/sub-resources bila project:view_details (403)
 * GET /projects/:projectId yenyewe inaruhusiwa (controller inarudisha muhtasari tu).
 */
async function projectGuard(req, res, next) {
  try {
    const { projectId } = req.params;
    if (!projectId || !UUID_RE.test(projectId) || !req.userId) return next();
    const access = await projectAccess(req.userId, projectId);
    if (!access.canSee) {
      return res.status(404).json({ success: false, message: "Project not found" });
    }
    const isSummary = req.method === "GET" && (req.path === "/" || req.path === "");
    if (!access.canDetails && !isSummary) {
      return res.status(403).json({
        success: false,
        restricted: true,
        message: "You can see this project but not its details. Ask an administrator for the 'project:view_details' permission.",
      });
    }
    req.projectAccess = access;
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Mara moja tu: unda permissions mpya za project access na uwape roles zilizopo,
 * ili kuongezwa kwa sheria hizi kusivunje watumiaji waliopo:
 *   - project:view_details → kila role yenye project:view
 *   - project:view_all     → super_admin na admin
 * Zinapewa tu wakati permission inaundwa mara ya kwanza (mabadiliko ya admin baadaye yanaheshimiwa).
 */
// Old unique keys (userId, roleId) / (userId, permissionId) left by
// belongsToMany ignored projectId, so a user could get access to only ONE
// project ("already exists" on the second). Drop them if still present.
async function dropScopelessUniqueKeys() {
  const { sequelize } = require("../config/database");
  for (const [table, key] of [
    ["user_permissions", "user_permissions_permissionId_userId_unique"],
    ["user_roles", "user_roles_roleId_userId_unique"],
  ]) {
    try {
      const [rows] = await sequelize.query(`SHOW INDEX FROM \`${table}\` WHERE Key_name = ?`, { replacements: [key] });
      if (rows.length) {
        await sequelize.query(`ALTER TABLE \`${table}\` DROP INDEX \`${key}\``);
        console.log(`🔑 ${table}: dropped ${key} (access can now be given per project)`);
      }
    } catch (e) {
      console.warn(`⚠️ ${table}: could not drop ${key}: ${e.message}`);
    }
  }
}

async function ensureProjectAccessPermissions() {
  await dropScopelessUniqueKeys();
  try {
    const { Permission, Role, RolePermission } = models();
    const [details, createdDetails] = await Permission.findOrCreate({
      where: { name: "project:view_details" },
      defaults: { name: "project:view_details", resource: "project", action: "view_details", group: "Projects", description: "Open the full details of a project (all tabs)" },
    });
    const [all, createdAll] = await Permission.findOrCreate({
      where: { name: "project:view_all" },
      defaults: { name: "project:view_all", resource: "project", action: "view_all", group: "Projects", description: "See every project (not only assigned ones)" },
    });
    const view = await Permission.findOne({ where: { name: "project:view" } });
    if (createdDetails && view) {
      const rows = await RolePermission.findAll({ where: { permissionId: view.id }, attributes: ["roleId"] });
      for (const r of rows) await RolePermission.findOrCreate({ where: { roleId: r.roleId, permissionId: details.id } });
      console.log(`🔐 project:view_details granted to ${rows.length} role(s) that had project:view`);
    }
    if (createdAll) {
      const roles = await Role.findAll({ where: { slug: ["super_admin", "admin"] } });
      for (const r of roles) await RolePermission.findOrCreate({ where: { roleId: r.id, permissionId: all.id } });
      console.log(`🔐 project:view_all granted to ${roles.map((r) => r.slug).join(", ") || "no role"}`);
    }
  } catch (e) {
    console.error("ensureProjectAccessPermissions failed:", e.message);
  }
}

module.exports = { accessibleProjectIds, visibleProjectIds, canListProjects, projectAccess, detailsMap, projectGuard, ensureProjectAccessPermissions, UUID_RE };
