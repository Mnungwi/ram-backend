// Delete a project together with everything that belongs to it — in ONE
// transaction (all or nothing).
//
// Many tables point at a project (or at its activities, requisitions,
// payments…) with foreign keys that BLOCK deletion (NO ACTION / RESTRICT),
// and some only carry a projectId without any foreign key. A plain
// project.destroy() therefore failed with "Referenced resource not found"
// as soon as a project had budgets, payments, LPOs, documents…
//
// The foreign-key graph is read from the database itself, so this keeps
// working when tables are added:
//   • every table with a projectId column → its rows of this project go,
//     children first (recursively along the foreign keys);
//   • a foreign key declared ON DELETE SET NULL is respected — those rows
//     stay, unlinked (official letters, audit log, store history: the
//     company's records outlive the project).
const { sequelize } = require("../config/database");

let graphCache = null;

async function loadGraph(t) {
  if (graphCache) return graphCache;
  const [fks] = await sequelize.query(
    `SELECT k.TABLE_NAME AS child, k.COLUMN_NAME AS col, k.REFERENCED_TABLE_NAME AS parent,
            k.REFERENCED_COLUMN_NAME AS parentCol, r.DELETE_RULE AS rule
       FROM information_schema.KEY_COLUMN_USAGE k
       JOIN information_schema.REFERENTIAL_CONSTRAINTS r
         ON r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA
      WHERE k.TABLE_SCHEMA = DATABASE() AND k.REFERENCED_TABLE_NAME IS NOT NULL`,
    { transaction: t },
  );
  const [cols] = await sequelize.query(
    `SELECT TABLE_NAME AS tbl, COLUMN_NAME AS col FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME IN ('id', 'projectId')`,
    { transaction: t },
  );
  const hasId = new Set(cols.filter((c) => c.col === "id").map((c) => c.tbl));
  const withProjectId = cols.filter((c) => c.col === "projectId").map((c) => c.tbl);
  const childrenOf = {};
  for (const fk of fks) (childrenOf[fk.parent] ||= []).push(fk);
  graphCache = { childrenOf, hasId, withProjectId, fks };
  return graphCache;
}

const q = (name) => "`" + String(name).replace(/`/g, "``") + "`";

/**
 * @returns {Promise<Record<string, number>>} rows deleted per table
 */
async function deleteProjectCascade(projectId, t) {
  const g = await loadGraph(t);
  const counts = {};

  // rows of `table` whose `col` is in `values`: their own children first, then them
  const del = async (table, col, values, path) => {
    if (!values.length || path.includes(table)) return;
    if (g.hasId.has(table)) {
      const ids = [];
      for (let i = 0; i < values.length; i += 500) {
        const [rows] = await sequelize.query(`SELECT id FROM ${q(table)} WHERE ${q(col)} IN (?)`,
          { replacements: [values.slice(i, i + 500)], transaction: t });
        ids.push(...rows.map((r) => r.id));
      }
      for (const fk of g.childrenOf[table] || []) {
        if (fk.rule === "SET NULL" || fk.parentCol !== "id" || fk.child === table) continue;
        await del(fk.child, fk.col, ids, [...path, table]);
      }
    }
    let n = 0;
    for (let i = 0; i < values.length; i += 500) {
      const [res] = await sequelize.query(`DELETE FROM ${q(table)} WHERE ${q(col)} IN (?)`,
        { replacements: [values.slice(i, i + 500)], transaction: t });
      n += res?.affectedRows || 0;
    }
    if (n) counts[table] = (counts[table] || 0) + n;
  };

  // tables whose link to projects is SET NULL keep their rows (letters, audit, store history)
  const keep = new Set(g.fks.filter((fk) => fk.parent === "projects" && fk.col === "projectId" && fk.rule === "SET NULL").map((fk) => fk.child));
  for (const table of g.withProjectId) {
    if (table === "projects" || keep.has(table)) continue;
    await del(table, "projectId", [projectId], ["projects"]);
  }
  await del("projects", "id", [projectId], []);
  return counts;
}

module.exports = { deleteProjectCascade };
