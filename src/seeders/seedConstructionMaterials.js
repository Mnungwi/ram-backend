// ============================================================================
// SEED: Materials zote za ujenzi (Products + Categories + Units)
//
//   npm run seed:materials                 → ongeza materials zisizokuwepo
//   npm run seed:materials -- --update     → pia sasisha bei/unit za zilizopo
//   npm run seed:materials -- --dry-run    → jaribio (rollback, hakuna kinachohifadhiwa)
//
// Catalog: src/seeders/data/constructionMaterials.js
// ============================================================================
require("dotenv").config({ path: require("path").join(__dirname, "../../.env") });
const { sequelize } = require("../models/index");
const { seedConstructionMaterials, safeSync } = require("./lib/catalogSeeders");

(async () => {
  const dryRun = process.argv.includes("--dry-run");
  const update = process.argv.includes("--update");
  try {
    console.log("🧱 Seeding construction materials...");
    await sequelize.authenticate();
    await safeSync(sequelize);
    // Retry kwa deadlock (migrations za models nyingine zinaweza kugongana na transaction hii)
    for (let attempt = 1; ; attempt++) {
      const t = await sequelize.transaction();
      try {
        await seedConstructionMaterials({ transaction: t, update, log: attempt > 1 ? () => {} : console.log });
        if (dryRun) await t.rollback();
        else await t.commit();
        break;
      } catch (e) {
        await t.rollback().catch(() => {});
        const deadlock = /deadlock|lock wait timeout/i.test(e?.parent?.message || e?.message || "");
        if (!deadlock || attempt >= 3) throw e;
        console.log(`⚠️  Database deadlock — retrying (${attempt + 1}/3)...`);
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    console.log(dryRun ? "🧪 DRY RUN — rolled back (nothing saved)." : "🎉 Construction materials seeded.");
    process.exit(0);
  } catch (err) {
    console.error("❌ Materials seed failed:", err);
    process.exit(1);
  }
})();
