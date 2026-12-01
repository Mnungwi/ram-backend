// Permissions added to config/permissions.js after a client's database was
// set up never reached that database (the seeder only runs on a fresh
// install) — e.g. "supplier:delete" did not exist, so nobody could delete a
// supplier. On every start: create the missing permissions and give each NEW
// one to the roles that config/permissions.js lists it for. Existing role
// assignments (edited in Administration → Roles) are never touched.
const { sequelize } = require("../config/database");
const { PERMISSIONS, ROLE_PERMISSIONS } = require("../config/permissions");

async function ensurePermissions() {
  try {
    const [rows] = await sequelize.query("SELECT name FROM permissions");
    const have = new Set(rows.map((r) => r.name));
    const missing = [...new Set(Object.values(PERMISSIONS))].filter((n) => !have.has(n));
    if (!missing.length) return;
    const [cols] = await sequelize.query("SHOW COLUMNS FROM permissions");
    const colSet = new Set(cols.map((c) => c.Field));
    const [rpCols] = await sequelize.query("SHOW COLUMNS FROM role_permissions");
    const rpSet = new Set(rpCols.map((c) => c.Field));
    await sequelize.transaction(async (t) => {
      for (const name of missing) {
        const [resource, action] = name.split(":");
        const f = ["id", "name"], v = ["UUID()", "?"], r = [name];
        if (colSet.has("resource")) { f.push("resource"); v.push("?"); r.push(resource); }
        if (colSet.has("action")) { f.push("action"); v.push("?"); r.push(action); }
        if (colSet.has("group")) { f.push("`group`"); v.push("?"); r.push(resource); }
        if (colSet.has("description")) { f.push("description"); v.push("?"); r.push(`${action} on ${resource}`); }
        if (colSet.has("createdAt")) { f.push("createdAt", "updatedAt"); v.push("NOW()", "NOW()"); }
        await sequelize.query(`INSERT INTO permissions (${f.join(",")}) VALUES (${v.join(",")})`, { replacements: r, transaction: t });
        const [[perm]] = await sequelize.query("SELECT id FROM permissions WHERE name = ?", { replacements: [name], transaction: t });
        for (const [slug, list] of Object.entries(ROLE_PERMISSIONS)) {
          if (!list.includes(name)) continue;
          const [[role]] = await sequelize.query("SELECT id FROM roles WHERE slug = ?", { replacements: [slug], transaction: t });
          if (!role) continue;
          const rf = ["roleId", "permissionId"], rv = ["?", "?"];
          if (rpSet.has("id")) { rf.unshift("id"); rv.unshift("UUID()"); }
          if (rpSet.has("createdAt")) { rf.push("createdAt", "updatedAt"); rv.push("NOW()", "NOW()"); }
          await sequelize.query(`INSERT INTO role_permissions (${rf.join(",")}) VALUES (${rv.join(",")})`,
            { replacements: [role.id, perm.id], transaction: t });
        }
      }
    });
    console.log(`🔐 New permission(s) added: ${missing.join(", ")}`);
  } catch (err) {
    console.error("ensurePermissions failed —", err.message);
  }
}

module.exports = { ensurePermissions };
