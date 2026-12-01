// ============================================================================
// Logic ya pamoja ya ku-seed catalogs (materials za ujenzi + job rates).
// Inatumiwa na seedConstructionMaterials.js, seedConstructionJobs.js na seedFull.js.
//
// Sheria (idempotent):
//  • Kitu kilichopo (jina linalofanana, hata kama limeandikwa tofauti kidogo:
//    'Timber 2x4' == 'Timber 2"x4"') HAKITENGENEZWI tena.
//  • Kwa default vitu vilivyopo havibadilishwi. `update: true` husasisha bei/unit/category.
//  • Codes mpya zinaendeleza namba zilizopo za prefix (mf. CC-010 → CC-011).
// ============================================================================
const { Op } = require("sequelize");
const { Unit, Product, ProductCategory, JobRate } = require("../../models/index");
const MATERIALS = require("../data/constructionMaterials");
const JOBS = require("../data/constructionJobs");

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isDeadlock = (e) => /deadlock|lock wait timeout/i.test(e?.parent?.message || e?.message || "");

/**
 * Tengeneza tables ZINAZOKOSEKANA tu (sync bila `alter`). Seeders HAZIFANYI ALTER:
 * server.js ndiyo inayosimamia schema (sync({ alter: true })). Seeder ikifanya ALTER
 * wakati server inaanza, process mbili zinagongana (ER_LOCK_DEADLOCK) na server
 * inaanguka. Endesha backend angalau mara moja baada ya kubadilisha models.
 */
async function safeSync(sequelize) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await sequelize.sync();
    } catch (e) {
      if (!isDeadlock(e) || attempt >= 3) throw e;
      console.log(`⚠️  Deadlock during schema sync — retrying (${attempt + 1}/3)...`);
      await sleep(2000);
    }
  }
}

// Units zinazohitajika na catalogs ambazo huenda hazipo
const EXTRA_UNITS = {
  Points: { abbreviation: "Pts", category: "count", description: "Electrical / plumbing points" },
  Coils: { abbreviation: "Coils", category: "count" },
  "Lump Sum": { abbreviation: "LS", category: "other" },
  Trips: { abbreviation: "Trips", category: "count" },
  Hours: { abbreviation: "Hrs", category: "time" },
};

async function unitResolver(t) {
  const units = await Unit.findAll({ transaction: t });
  const byName = new Map(units.map((u) => [norm(u.name), u]));
  let created = 0;
  const get = async (name) => {
    const key = norm(name);
    if (byName.has(key)) return byName.get(key);
    const extra = EXTRA_UNITS[name] || { abbreviation: name, category: "other" };
    const u = await Unit.create({ name, ...extra, isActive: true }, { transaction: t });
    byName.set(key, u);
    created++;
    return u;
  };
  return { get, created: () => created };
}

/** Namba inayofuata kwa prefix (inaangalia codes zote zilizopo, mf. "CC-012"). */
async function codeAllocator(Model, t) {
  const rows = await Model.findAll({ attributes: ["code"], where: { code: { [Op.ne]: null } }, transaction: t });
  const used = new Set(rows.map((r) => r.code));
  const max = {};
  for (const r of rows) {
    const m = /^([A-Za-z]+)-(\d+)$/.exec(r.code || "");
    if (m) max[m[1]] = Math.max(max[m[1]] || 0, +m[2]);
  }
  return (prefix) => {
    let n = (max[prefix] || 0) + 1;
    let code;
    do code = `${prefix}-${String(n++).padStart(3, "0")}`;
    while (used.has(code));
    max[prefix] = n - 1;
    used.add(code);
    return code;
  };
}

// ─── MATERIALS ──────────────────────────────────────────────────────────────

async function seedConstructionMaterials({ transaction: t, update = false, log = console.log } = {}) {
  const units = await unitResolver(t);
  const nextCode = await codeAllocator(Product, t);

  const existing = await Product.findAll({ transaction: t });
  const byName = new Map(existing.map((p) => [norm(p.name), p]));

  const cats = await ProductCategory.findAll({ transaction: t });
  const catByName = new Map(cats.map((c) => [norm(c.name), c]));

  const stats = { categoriesCreated: 0, created: 0, updated: 0, skipped: 0, total: 0 };

  for (const group of MATERIALS) {
    let cat = catByName.get(norm(group.category));
    if (!cat) {
      cat = await ProductCategory.create({ name: group.category, description: group.description || null, isActive: true }, { transaction: t });
      catByName.set(norm(group.category), cat);
      stats.categoriesCreated++;
    }
    let groupCreated = 0;
    for (const [name, unitName, price] of group.items) {
      stats.total++;
      const unit = await units.get(unitName);
      const found = byName.get(norm(name));
      if (found) {
        if (update) {
          await found.update(
            { unitPrice: price, unitId: unit.id, purchaseUnit: unitName, issueUnit: unitName, categoryId: found.categoryId || cat.id },
            { transaction: t },
          );
          stats.updated++;
        } else {
          // jaza tu taarifa zilizokosekana
          const patch = {};
          if (!found.unitId) patch.unitId = unit.id;
          if (!found.categoryId) patch.categoryId = cat.id;
          if (!+found.unitPrice) patch.unitPrice = price;
          if (Object.keys(patch).length) await found.update(patch, { transaction: t });
          stats.skipped++;
        }
        continue;
      }
      const p = await Product.create(
        {
          code: nextCode(group.prefix),
          name,
          categoryId: cat.id,
          unitId: unit.id,
          purchaseUnit: unitName,
          issueUnit: unitName,
          conversionFactor: 1,
          unitPrice: price,
          isActive: true,
        },
        { transaction: t },
      );
      byName.set(norm(name), p);
      stats.created++;
      groupCreated++;
    }
    log(`  · ${group.category.padEnd(28)} ${String(group.items.length).padStart(3)} items  (+${groupCreated} new)`);
  }
  log(
    `  ✅ Materials: ${stats.total} in catalog — ${stats.created} created, ${stats.skipped} already existed` +
      (update ? `, ${stats.updated} updated` : "") +
      ` · ${stats.categoriesCreated} new categories · ${units.created()} new units`,
  );
  return stats;
}

// ─── JOB RATES ──────────────────────────────────────────────────────────────

async function seedConstructionJobs({ transaction: t, update = false, log = console.log } = {}) {
  const units = await unitResolver(t);
  const nextCode = await codeAllocator(JobRate, t);

  const existing = await JobRate.findAll({ transaction: t });
  const byTitle = new Map(existing.map((j) => [norm(j.title), j]));

  const stats = { created: 0, updated: 0, skipped: 0, total: 0 };
  const map = {}; // title → JobRate (kwa matumizi ya seedFull)

  for (const group of JOBS) {
    let groupCreated = 0;
    for (const [title, unitName, price, description] of group.items) {
      stats.total++;
      const unit = await units.get(unitName);
      let job = byTitle.get(norm(title));
      if (job) {
        if (update) {
          await job.update(
            { unitPrice: price, unitId: unit.id, unit: unit.name, category: group.category, description: description ?? job.description },
            { transaction: t },
          );
          stats.updated++;
        } else {
          stats.skipped++;
        }
      } else {
        job = await JobRate.create(
          {
            code: nextCode(group.prefix),
            title,
            category: group.category,
            unitId: unit.id,
            unit: unit.name,
            unitPrice: price,
            description: description || null,
            isActive: true,
          },
          { transaction: t },
        );
        byTitle.set(norm(title), job);
        stats.created++;
        groupCreated++;
      }
      map[title] = job;
    }
    log(`  · ${group.category.padEnd(30)} ${String(group.items.length).padStart(3)} jobs  (+${groupCreated} new)`);
  }
  log(
    `  ✅ Job rates: ${stats.total} in catalog — ${stats.created} created, ${stats.skipped} already existed` +
      (update ? `, ${stats.updated} updated` : "") +
      ` · ${units.created()} new units`,
  );
  return { stats, map };
}

module.exports = { seedConstructionMaterials, seedConstructionJobs, norm, safeSync, isDeadlock };
