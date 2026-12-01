// System Admin — the role above Super Admin, held by the system's owner
// (SYSTEM_ADMIN_EMAIL, default mahfudhomar08@gmail.com) on every client.
//   • has every permission (synced on each start)
//   • is the ONLY one who can give or take away the Super Admin / System
//     Admin roles — Super Admins and Admins cannot create Super Admins
//   • nobody else can edit, deactivate, delete, reset the password of, or
//     change the permissions of a System Admin; his account and role are
//     hidden from everybody else's lists
const crypto = require("crypto");
const { sequelize } = require("../config/database");

const SYSTEM_ADMIN_SLUG = "system_admin";
const PROTECTED_ROLE_SLUGS = ["system_admin", "super_admin"];
const SYSTEM_ADMIN_EMAIL = (process.env.SYSTEM_ADMIN_EMAIL || "mahfudhomar08@gmail.com").trim().toLowerCase();

const cache = new Map(); // userId → { v, t }
async function isSystemAdmin(userId) {
  if (!userId) return false;
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.t < 30_000) return hit.v;
  const [rows] = await sequelize.query(
    "SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.roleId WHERE ur.userId = ? AND ur.projectId IS NULL AND r.slug = ? LIMIT 1",
    { replacements: [userId, SYSTEM_ADMIN_SLUG] });
  const v = rows.length > 0;
  cache.set(userId, { v, t: Date.now() });
  return v;
}

/** slugs of the protected roles among these role ids */
async function protectedSlugs(roleIds) {
  if (!roleIds?.length) return [];
  const [rows] = await sequelize.query("SELECT slug FROM roles WHERE id IN (?) AND slug IN (?)", { replacements: [roleIds, PROTECTED_ROLE_SLUGS] });
  return rows.map((r) => r.slug);
}

/** the protected roles the user holds in this scope (global when projectId is null) */
async function heldProtected(userId, projectId = null) {
  const [rows] = await sequelize.query(
    `SELECT r.slug FROM user_roles ur JOIN roles r ON r.id = ur.roleId
      WHERE ur.userId = ? AND ${projectId ? "ur.projectId = ?" : "ur.projectId IS NULL"} AND r.slug IN (?)`,
    { replacements: projectId ? [userId, projectId, PROTECTED_ROLE_SLUGS] : [userId, PROTECTED_ROLE_SLUGS] });
  return rows.map((r) => r.slug);
}

/**
 * Error message (string) when `actorId` may NOT give `targetUserId` these
 * roles, else null. Only a System Admin may add or remove a protected role.
 */
async function checkRoleChange(actorId, targetUserId, newRoleIds, projectId = null) {
  if (await isSystemAdmin(actorId)) return null;
  if (targetUserId && (await isSystemAdmin(targetUserId))) return "Only the System Admin can change the System Admin.";
  const wanted = (await protectedSlugs(newRoleIds || [])).sort().join(",");
  const had = targetUserId ? (await heldProtected(targetUserId, projectId)).sort().join(",") : "";
  if (wanted !== had) return "Only the System Admin can give or remove the Super Admin role.";
  return null;
}

/** Error message when `actorId` may not manage `targetUserId` at all (edit, deactivate, delete, password, permissions) */
async function checkTarget(actorId, targetUserId) {
  if (!(await isSystemAdmin(targetUserId))) return null;
  if (await isSystemAdmin(actorId)) return null;
  return "Only the System Admin can change this account.";
}

let idsCache = { v: [], t: 0 };
/** ids of every System Admin account (cached 60 s) */
async function systemAdminIds() {
  if (Date.now() - idsCache.t < 60_000) return idsCache.v;
  const [rows] = await sequelize.query(
    "SELECT DISTINCT ur.userId FROM user_roles ur JOIN roles r ON r.id = ur.roleId WHERE r.slug = ?", { replacements: [SYSTEM_ADMIN_SLUG] });
  idsCache = { v: rows.map((r) => r.userId), t: Date.now() };
  return idsCache.v;
}

/** user ids `actorId` must not see — the System Admin(s), unless he is one */
async function hiddenUserIds(actorId) {
  if (await isSystemAdmin(actorId)) return [];
  return systemAdminIds();
}

/** route param guard: a System Admin is "not found" for everybody else */
async function userParamGuard(req, res, next, userId) {
  try {
    if ((await hiddenUserIds(req.userId)).includes(userId)) {
      return res.status(404).json({ success: false, message: "User not found" });
    }
    next();
  } catch (err) { next(err); }
}

/** on start: the role (with every permission) and the owner's account */
async function ensureSystemAdmin() {
  try {
    const [[role0]] = await sequelize.query("SELECT id FROM roles WHERE slug = ?", { replacements: [SYSTEM_ADMIN_SLUG] });
    let roleId = role0?.id;
    if (!roleId) {
      roleId = crypto.randomUUID();
      await sequelize.query(
        "INSERT INTO roles (id, name, slug, description, isSystem, isActive, color, createdAt, updatedAt) VALUES (?, 'System Admin', ?, 'Owner of the system — the only one who can create Super Admins.', 1, 1, '#0f172a', NOW(), NOW())",
        { replacements: [roleId, SYSTEM_ADMIN_SLUG] });
    }
    // every permission, including ones added later
    const [rpCols] = await sequelize.query("SHOW COLUMNS FROM role_permissions");
    const rp = new Set(rpCols.map((c) => c.Field));
    const f = ["roleId", "permissionId"], v = ["?", "p.id"];
    if (rp.has("id")) { f.unshift("id"); v.unshift("UUID()"); }
    if (rp.has("createdAt")) { f.push("createdAt", "updatedAt"); v.push("NOW()", "NOW()"); }
    await sequelize.query(
      `INSERT INTO role_permissions (${f.join(",")}) SELECT ${v.join(",")} FROM permissions p
        WHERE NOT EXISTS (SELECT 1 FROM role_permissions x WHERE x.roleId = ? AND x.permissionId = p.id)`,
      { replacements: [roleId, roleId] });

    // the owner's account (created with an unusable password if missing — set one with the reset script)
    let [[user]] = await sequelize.query("SELECT id FROM users WHERE LOWER(email) = ?", { replacements: [SYSTEM_ADMIN_EMAIL] });
    if (!user) {
      const bcrypt = require("bcryptjs");
      const id = crypto.randomUUID();
      await sequelize.query(
        "INSERT INTO users (id, firstName, lastName, email, password, isActive, createdAt, updatedAt) VALUES (?, 'System', 'Admin', ?, ?, 1, NOW(), NOW())",
        { replacements: [id, SYSTEM_ADMIN_EMAIL, await bcrypt.hash(crypto.randomBytes(24).toString("hex"), 12)] });
      user = { id };
      console.log(`👑 System Admin account created: ${SYSTEM_ADMIN_EMAIL} (set its password with the reset script)`);
    }
    const [has] = await sequelize.query("SELECT 1 FROM user_roles WHERE userId = ? AND roleId = ? AND projectId IS NULL", { replacements: [user.id, roleId] });
    if (!has.length) {
      const [urCols] = await sequelize.query("SHOW COLUMNS FROM user_roles");
      const ur = new Set(urCols.map((c) => c.Field));
      const uf = ["userId", "roleId", "projectId"], uv = ["?", "?", "NULL"];
      if (ur.has("id")) { uf.unshift("id"); uv.unshift("UUID()"); }
      if (ur.has("createdAt")) { uf.push("createdAt", "updatedAt"); uv.push("NOW()", "NOW()"); }
      await sequelize.query(`INSERT INTO user_roles (${uf.join(",")}) VALUES (${uv.join(",")})`, { replacements: [user.id, roleId] });
      await sequelize.query("UPDATE users SET isActive = 1 WHERE id = ?", { replacements: [user.id] });
      console.log(`👑 ${SYSTEM_ADMIN_EMAIL} is the System Admin`);
    }
    cache.clear();
    idsCache = { v: [], t: 0 };
  } catch (err) {
    console.error("ensureSystemAdmin failed —", err.message);
  }
}

module.exports = { SYSTEM_ADMIN_SLUG, PROTECTED_ROLE_SLUGS, SYSTEM_ADMIN_EMAIL, isSystemAdmin, checkRoleChange, checkTarget, ensureSystemAdmin, systemAdminIds, hiddenUserIds, userParamGuard };
