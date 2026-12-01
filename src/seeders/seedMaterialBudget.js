// ============================================================================
// SEED: Add ALL construction materials to the Material Budget of project(s)
//
//   npm run seed:material-budget                               → projects zote
//   npm run seed:material-budget -- --project=ZAE-2026-001     → project moja (code au id)
//   npm run seed:material-budget -- --scale=2                  → quantities ×2 (jengo kubwa)
//   npm run seed:material-budget -- --update                   → sasisha qty/bei za zilizopo
//   npm run seed:material-budget -- --dry-run                  → jaribio (rollback)
//
// • Inahakikisha kwanza materials zote za catalog zipo (seedConstructionMaterials).
// • Kila material inapata: quantity (data/materialBudgetQuantities.js) × current
//   unit price (bei ya product) = total.
// • Materials zilizopo tayari kwenye budget ya project hazibadilishwi (isipokuwa --update).
// ============================================================================
require("dotenv").config({ path: require("path").join(__dirname, "../../.env") });
const { Op } = require("sequelize");
const { sequelize, Project, Product, User, MaterialBudget } = require("../models/index");
const { seedConstructionMaterials, safeSync, isDeadlock, norm } = require("./lib/catalogSeeders");
const CATALOG = require("./data/constructionMaterials");
const { OVERRIDES, DEFAULT_BY_UNIT, DEFAULT_QTY, MAX_LINE_TOTAL } = require("./data/materialBudgetQuantities");

const arg = (name) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split("=").slice(1).join("=") : null;
};
const SEED_NOTE = "[seed] All construction materials";
const overrideByNorm = new Map(Object.entries(OVERRIDES).map(([k, v]) => [norm(k), v]));

function quantityFor(name, unit, price, scale, catalogUnit) {
  const o = overrideByNorm.get(norm(name));
  // Override inatumika tu kama unit inalingana (mf. Nondo kwa Lengths vs Tonnes)
  let qty =
    o == null ? null : typeof o === "object" ? o[unit] ?? null : norm(unit) === norm(catalogUnit) ? o : null;
  if (qty == null) {
    qty = (DEFAULT_BY_UNIT[unit] ?? DEFAULT_QTY) * scale;
    // vitu vya bei kubwa visipewe quantity kubwa
    if (price > 0 && qty * price > MAX_LINE_TOTAL) qty = Math.max(1, Math.floor(MAX_LINE_TOTAL / price));
  } else {
    qty = qty * scale;
  }
  return Math.max(1, Math.round(qty * 100) / 100);
}

async function run(t, { projectWhere, scale, update, log }) {
  await seedConstructionMaterials({ transaction: t, log: () => {} });

  // Products zote za catalog (zinalinganishwa kwa jina lililosafishwa)
  const products = await Product.findAll({ where: { isActive: true }, include: ["uom"], transaction: t });
  const productByName = new Map(products.map((p) => [norm(p.name), p]));
  const lines = [];
  for (const group of CATALOG) {
    for (const [name, unitName, catalogPrice] of group.items) {
      const product = productByName.get(norm(name));
      if (!product) continue;
      const price = +product.unitPrice > 0 ? +product.unitPrice : catalogPrice;
      const unit = product.uom?.name || product.purchaseUnit || unitName;
      lines.push({ product, unit, price, category: group.category, catalogUnit: unitName });
    }
  }
  // ondoa marudio (product moja inaweza kulingana na majina mawili)
  const seen = new Set();
  const uniqueLines = lines.filter((l) => (seen.has(l.product.id) ? false : seen.add(l.product.id)));
  log(`📦 ${uniqueLines.length} construction materials ready`);

  const admin =
    (await User.unscoped().findOne({ where: { email: "admin@ram.co.tz" }, transaction: t })) ||
    (await User.unscoped().findOne({ order: [["createdAt", "ASC"]], transaction: t }));

  const projects = await Project.findAll({ where: projectWhere, order: [["createdAt", "ASC"]], transaction: t });
  if (!projects.length) log("⚠️  No matching projects found.");

  for (const project of projects) {
    const existing = await MaterialBudget.findAll({ where: { projectId: project.id }, transaction: t });
    const byProduct = new Map(existing.map((e) => [e.productId, e]));
    let created = 0;
    let updated = 0;
    let skipped = 0;
    let total = 0;

    for (const l of uniqueLines) {
      const qty = quantityFor(l.product.name, l.unit, l.price, scale, l.catalogUnit);
      const row = byProduct.get(l.product.id);
      if (row) {
        if (update) {
          await row.update({ quantity: qty, unitPrice: l.price, unit: l.unit }, { transaction: t });
          updated++;
          total += qty * l.price;
        } else {
          skipped++;
          total += +row.quantity * +row.unitPrice;
        }
        continue;
      }
      await MaterialBudget.create(
        {
          projectId: project.id,
          productId: l.product.id,
          unit: l.unit,
          quantity: qty,
          unitPrice: l.price,
          notes: `${SEED_NOTE} — ${l.category}`,
          createdById: admin?.id || null,
        },
        { transaction: t },
      );
      created++;
      total += qty * l.price;
    }
    if (process.argv.includes("--verbose")) {
      const top = uniqueLines
        .map((l) => ({ l, qty: quantityFor(l.product.name, l.unit, l.price, scale, l.catalogUnit) }))
        .sort((a, b) => b.qty * b.l.price - a.qty * a.l.price)
        .slice(0, 15);
      for (const { l, qty } of top) {
        log(`      ${l.product.name.padEnd(36)} ${String(qty).padStart(7)} ${l.unit.padEnd(14)} × ${l.price.toLocaleString().padStart(10)} = ${Math.round(qty * l.price).toLocaleString()}`);
      }
    }
    log(
      `🏗️  ${project.projectCode} — ${project.name}\n` +
        `    • ${created} added, ${skipped} already in budget` +
        (update ? `, ${updated} updated` : "") +
        `\n    • Material budget total ≈ ${Math.round(total).toLocaleString()} TZS`,
    );
  }
}

(async () => {
  const dryRun = process.argv.includes("--dry-run");
  const update = process.argv.includes("--update");
  const scale = parseFloat(arg("scale") || "1") || 1;
  const target = arg("project");
  const projectWhere = target ? { [Op.or]: [{ id: target }, { projectCode: target }] } : {};
  try {
    console.log(`🧮 Adding all construction materials to Material Budget (scale ×${scale})...`);
    await sequelize.authenticate();
    await safeSync(sequelize);
    for (let attempt = 1; ; attempt++) {
      const t = await sequelize.transaction();
      try {
        await run(t, { projectWhere, scale, update, log: attempt > 1 ? () => {} : console.log });
        if (dryRun) await t.rollback();
        else await t.commit();
        break;
      } catch (e) {
        await t.rollback().catch(() => {});
        if (!isDeadlock(e) || attempt >= 3) throw e;
        console.log(`⚠️  Database deadlock — retrying (${attempt + 1}/3)...`);
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    console.log(dryRun ? "🧪 DRY RUN — rolled back (nothing saved)." : "🎉 Material budget seeded.");
    process.exit(0);
  } catch (err) {
    console.error("❌ Material budget seed failed:", err);
    process.exit(1);
  }
})();
