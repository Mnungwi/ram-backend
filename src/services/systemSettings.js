// Private system settings (key → value) — SMS provider credentials and
// switches. NOT website_settings: that table is served to the public website
// (/api/public/settings), so secrets must never go there.
const { sequelize } = require("../config/database");

let ready = null;
function ensureTable() {
  ready ||= sequelize.query(`
    CREATE TABLE IF NOT EXISTS system_settings (
      \`key\` VARCHAR(100) NOT NULL PRIMARY KEY,
      \`value\` TEXT NULL,
      updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`).catch((e) => { ready = null; throw e; });
  return ready;
}

let cache = null;
let cachedAt = 0;

/** all settings as { key: value } (cached 30 s) */
async function getAll() {
  if (cache && Date.now() - cachedAt < 30_000) return cache;
  await ensureTable();
  const [rows] = await sequelize.query("SELECT `key`, `value` FROM system_settings");
  cache = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  cachedAt = Date.now();
  return cache;
}

async function setMany(values) {
  await ensureTable();
  for (const [key, value] of Object.entries(values)) {
    await sequelize.query(
      "INSERT INTO system_settings (`key`, `value`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `value` = VALUES(`value`)",
      { replacements: [key, value === null || value === undefined ? null : String(value)] },
    );
  }
  cache = null;
}

module.exports = { getAll, setMany, ensureTable };
