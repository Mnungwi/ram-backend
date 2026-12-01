// Permanently delete a user (Super Admin only).
//
// The user's own links go with him: roles, permissions, notifications,
// project team / storekeeper assignments. Business records he is named on
// are kept:
//   • columns declared ON DELETE SET NULL ("approved by", "uploaded by"…)
//     simply lose his name;
//   • columns that BLOCK deletion are the company's history (requisitions he
//     requested, LPOs he prepared, store movements, fingerprints he
//     captured…) — those must be handed to another user first
//     (transferToUserId), never deleted.
// The foreign keys are read from the database itself.
const { sequelize } = require("../config/database");

// his own assignments — removed together with him
const PERSONAL = new Set(["team_members.userId", "project_storekeepers.userId"]);

const LABELS = {
  "requisitions.requestedById": "requisitions he requested",
  "requisition_comments.userId": "requisition comments",
  "lpo_comments.userId": "LPO comments",
  "local_purchase_orders.preparedById": "LPOs he prepared",
  "store_transactions.performedById": "store movements",
  "payment_fingerprints.capturedById": "payment fingerprints he captured",
  "technician_receipts.issuedById": "technician receipts he issued",
  "site_fund_requests.storekeeperUserId": "site fund requests (storekeeper)",
  "site_fund_disbursements.storekeeperUserId": "site fund disbursements (storekeeper)",
};

const q = (n) => "`" + String(n).replace(/`/g, "``") + "`";

async function userForeignKeys(t) {
  const [rows] = await sequelize.query(
    `SELECT k.TABLE_NAME AS tbl, k.COLUMN_NAME AS col, r.DELETE_RULE AS rule
       FROM information_schema.KEY_COLUMN_USAGE k
       JOIN information_schema.REFERENTIAL_CONSTRAINTS r
         ON r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA
      WHERE k.TABLE_SCHEMA = DATABASE() AND k.REFERENCED_TABLE_NAME = 'users' AND k.REFERENCED_COLUMN_NAME = 'id'`,
    { transaction: t },
  );
  return rows;
}

/** what keeps this user (history that must be transferred) */
async function deleteCheck(userId, t) {
  const fks = await userForeignKeys(t);
  const history = [];
  for (const fk of fks) {
    const key = `${fk.tbl}.${fk.col}`;
    if (fk.rule === "CASCADE" || fk.rule === "SET NULL" || PERSONAL.has(key) || fk.tbl === "users") continue;
    const [[{ n }]] = await sequelize.query(`SELECT COUNT(*) AS n FROM ${q(fk.tbl)} WHERE ${q(fk.col)} = ?`, { replacements: [userId], transaction: t });
    if (Number(n)) history.push({ key, table: fk.tbl, column: fk.col, count: Number(n), label: LABELS[key] || fk.tbl.replace(/_/g, " ") });
  }
  return { history, fks };
}

/**
 * @returns {Promise<{ transferred: object[] }>}
 */
async function deleteUserPermanently(userId, transferToUserId, t) {
  const { history, fks } = await deleteCheck(userId, t);
  if (history.length && !transferToUserId) {
    const err = new Error("This user has records that must be handed to another user first.");
    err.status = 409; err.history = history;
    throw err;
  }
  for (const h of history) {
    await sequelize.query(`UPDATE ${q(h.table)} SET ${q(h.column)} = ? WHERE ${q(h.column)} = ?`, { replacements: [transferToUserId, userId], transaction: t });
  }
  for (const fk of fks) {
    if (PERSONAL.has(`${fk.tbl}.${fk.col}`)) {
      await sequelize.query(`DELETE FROM ${q(fk.tbl)} WHERE ${q(fk.col)} = ?`, { replacements: [userId], transaction: t });
    }
  }
  // roles, permissions, notifications: ON DELETE CASCADE · names on records: SET NULL
  await sequelize.query("DELETE FROM users WHERE id = ?", { replacements: [userId], transaction: t });
  return { transferred: history };
}

module.exports = { deleteCheck, deleteUserPermanently };
