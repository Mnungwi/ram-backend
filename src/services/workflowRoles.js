// Applies the workflow step matrix (config/workflowRoles.js) to the roles of an
// EXISTING database — exactly once. Afterwards the roles belong to the client:
// changes made in Administration → Roles are never overwritten.
const { sequelize } = require("../config/database");
const { WORKFLOW_ROLE_MATRIX } = require("../config/workflowRoles");

const MARKER = "2026-10-workflow-role-matrix";

async function ensureMigrationTable() {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS app_migrations (
      name VARCHAR(150) NOT NULL PRIMARY KEY,
      ranAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
}

async function applyWorkflowRoleMatrixOnce() {
  await ensureMigrationTable();
  const [done] = await sequelize.query("SELECT 1 FROM app_migrations WHERE name = ?", { replacements: [MARKER] });
  if (done.length) return;

  const [cols] = await sequelize.query("SHOW COLUMNS FROM role_permissions");
  const hasTs = cols.some((c) => c.Field === "createdAt");
  const hasId = cols.some((c) => c.Field === "id");
  const log = [];

  await sequelize.transaction(async (t) => {
    for (const [slug, { add = [], remove = [] }] of Object.entries(WORKFLOW_ROLE_MATRIX)) {
      const [[role]] = await sequelize.query("SELECT id FROM roles WHERE slug = ?", { replacements: [slug], transaction: t });
      if (!role) continue;
      for (const name of add) {
        const [[perm]] = await sequelize.query("SELECT id FROM permissions WHERE name = ?", { replacements: [name], transaction: t });
        if (!perm) continue;
        const [exists] = await sequelize.query("SELECT 1 FROM role_permissions WHERE roleId = ? AND permissionId = ?", { replacements: [role.id, perm.id], transaction: t });
        if (exists.length) continue;
        const fields = ["roleId", "permissionId"], vals = ["?", "?"], repl = [role.id, perm.id];
        if (hasId) { fields.unshift("id"); vals.unshift("UUID()"); }
        if (hasTs) { fields.push("createdAt", "updatedAt"); vals.push("NOW()", "NOW()"); }
        await sequelize.query(`INSERT INTO role_permissions (${fields.join(",")}) VALUES (${vals.join(",")})`, { replacements: repl, transaction: t });
        log.push(`+ ${slug} ${name}`);
      }
      for (const name of remove) {
        const [r] = await sequelize.query(
          "DELETE rp FROM role_permissions rp JOIN permissions p ON p.id = rp.permissionId WHERE rp.roleId = ? AND p.name = ?",
          { replacements: [role.id, name], transaction: t });
        if (r?.affectedRows) log.push(`- ${slug} ${name}`);
      }
    }
    await sequelize.query("INSERT INTO app_migrations (name) VALUES (?)", { replacements: [MARKER], transaction: t });
  });
  console.log(`🔐 Workflow role matrix applied (${log.length} change(s))${log.length ? ":\n   " + log.join("\n   ") : ""}`);
}

module.exports = { applyWorkflowRoleMatrixOnce };
