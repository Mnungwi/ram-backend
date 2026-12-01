// Public website texts (labels, headings, buttons, messages, SEO fallbacks) —
// every word the website shows that is not already a content record lives in
// the `website_texts` table, EN + SW, editable from Admin → Website Content →
// Website Texts. The website ships with no hardcoded copy.
//
// On startup: create the table if missing and add any keys from the seed file
// that this database doesn't have yet. Existing rows are NEVER overwritten, so
// a client's edits survive upgrades; new keys added in later releases appear
// automatically with their default wording.
const { sequelize } = require("../config/database");
const SEED = require("../seeders/data/website-texts.json");

// website_settings content that used to be hardcoded in the website code
const SETTING_DEFAULTS = {
  footer_related_links_json: JSON.stringify([
    { label: "Engineers Registration Board", url: "https://www.erb.go.tz/" },
    { label: "Contractors Registration Board", url: "https://www.crb.go.tz/" },
    { label: "Tanroads", url: "https://www.tanroads.go.tz/" },
    { label: "Tanzania Buildings Agency", url: "https://www.tba.go.tz/" },
  ]),
};

async function ensureWebsiteTexts() {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS website_texts (
      \`key\` VARCHAR(150) NOT NULL PRIMARY KEY,
      en TEXT NULL,
      sw TEXT NULL,
      createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  const [existing] = await sequelize.query("SELECT `key` FROM website_texts");
  const have = new Set(existing.map((r) => r.key));
  const missing = SEED.filter((r) => !have.has(r.key));
  for (const r of missing) {
    await sequelize.query(
      "INSERT IGNORE INTO website_texts (`key`, en, sw, createdAt, updatedAt) VALUES (?, ?, ?, NOW(), NOW())",
      { replacements: [r.key, r.en ?? "", r.sw ?? ""] },
    );
  }
  if (missing.length) console.log(`📝 website_texts: added ${missing.length} default text(s)`);

  for (const [key, value] of Object.entries(SETTING_DEFAULTS)) {
    await sequelize.query(
      "INSERT IGNORE INTO website_settings (`key`, `value`, createdAt, updatedAt) VALUES (?, ?, NOW(), NOW())",
      { replacements: [key, value] },
    );
  }
}

/** { key: { en, sw } } */
async function getWebsiteTexts() {
  const [rows] = await sequelize.query("SELECT `key`, en, sw FROM website_texts ORDER BY `key`");
  const dict = {};
  for (const r of rows) dict[r.key] = { en: r.en || "", sw: r.sw || "" };
  return dict;
}

/** rows: [{ key, en, sw }] — upsert, keys limited to a safe charset */
async function saveWebsiteTexts(rows) {
  let saved = 0;
  for (const r of rows || []) {
    const key = String(r?.key || "").trim();
    if (!/^[a-z0-9_.-]{1,150}$/i.test(key)) continue;
    await sequelize.query(
      `INSERT INTO website_texts (\`key\`, en, sw, createdAt, updatedAt) VALUES (?, ?, ?, NOW(), NOW())
       ON DUPLICATE KEY UPDATE en = VALUES(en), sw = VALUES(sw), updatedAt = NOW()`,
      { replacements: [key, String(r.en ?? ""), String(r.sw ?? "")] },
    );
    saved++;
  }
  return saved;
}

module.exports = { ensureWebsiteTexts, getWebsiteTexts, saveWebsiteTexts };
