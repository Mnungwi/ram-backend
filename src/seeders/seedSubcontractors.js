// ============================================================
// SEED: Subcontractors per project
//   npm run seed:subcontractors                 → ongeza subcontractors kwa kila project (zilizopo zinarukwa)
//   npm run seed:subcontractors -- --reset      → futa za seed kisha uziunde upya
//   npm run seed:subcontractors -- --dry-run    → jaribio tu (rollback)
//   npm run seed:subcontractors -- --project=ZAE-2026-001   → project moja (code au id)
//
// Contract values are sized from each project's totalBudget and the dates
// fall inside the project's period, so the numbers look realistic. Seeded
// rows are tagged in `notes` with SEED_TAG so --reset only removes them.
// ============================================================
require("dotenv").config();
const { Op } = require("sequelize");
const { sequelize } = require("../config/database");
const { Project, User, Subcontractor } = require("../models/index");

const SEED_TAG = "[seed:subcontractors]";
const flag = (name) => process.argv.includes(`--${name}`);
const opt = (name) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split("=").slice(1).join("=") : null;
};

// share = part of the project budget; start/end = fraction of the project period
const POOL = [
  { companyName: "Zanzibar Power Installations Ltd", contactPerson: "Hassan Ali Makame", phone: "+255 777 410 221", email: "info@zpi.co.tz", address: "Mwanakwerekwe, Zanzibar", tradeScope: "Electrical", share: 0.08, start: 0.35, end: 0.9, notes: "Wiring, DB boards, lighting and earthing." },
  { companyName: "Bluewater Plumbing & Drainage", contactPerson: "Khalid Hassan Mwinyi", phone: "+255 773 552 908", email: "projects@bluewater.co.tz", address: "Amani, Zanzibar", tradeScope: "Plumbing", share: 0.05, start: 0.3, end: 0.85, notes: "Water supply, sanitary fittings and drainage." },
  { companyName: "Steelcraft Fabricators", contactPerson: "Omar Said Kombo", phone: "+255 715 330 117", email: "steelcraft@gmail.com", address: "Darajani, Zanzibar", tradeScope: "Steel Works", share: 0.07, start: 0.15, end: 0.55, notes: "Structural steel, roof trusses and handrails." },
  { companyName: "Coolbreeze HVAC Services", contactPerson: "Nassor Omar Haji", phone: "+255 776 984 412", email: "service@coolbreeze.co.tz", address: "Kiembe Samaki, Zanzibar", tradeScope: "HVAC / Air Conditioning", share: 0.06, start: 0.55, end: 0.95, notes: "Split and ducted AC supply, installation and commissioning." },
  { companyName: "Isles Aluminium & Glass", contactPerson: "Seif Hamad Bakar", phone: "+255 774 216 093", email: "sales@islesglass.co.tz", address: "Mombasa, Zanzibar", tradeScope: "Aluminium & Glazing", share: 0.045, start: 0.6, end: 0.95, notes: "Windows, curtain wall and shopfronts." },
  { companyName: "Unguja Roofing Solutions", contactPerson: "Bakari Juma Nassor", phone: "+255 772 640 785", email: "roofing@unguja.co.tz", address: "Fuoni, Zanzibar", tradeScope: "Roofing", share: 0.04, start: 0.45, end: 0.7, notes: "IT4 sheets, insulation, gutters and flashing." },
  { companyName: "Pemba Tiles & Finishes", contactPerson: "Salim Hassan Omar", phone: "+255 777 118 560", email: "finishes@pembatiles.co.tz", address: "Chake Chake, Pemba", tradeScope: "Tiling & Finishes", share: 0.035, start: 0.65, end: 0.97, notes: "Floor and wall tiling, skirting and screeds." },
  { companyName: "SafeGuard Fire Systems", contactPerson: "Ali Mohamed Issa", phone: "+255 713 905 344", email: "fire@safeguard.co.tz", address: "Malindi, Zanzibar", tradeScope: "Fire Protection", share: 0.025, start: 0.7, end: 0.98, notes: "Fire alarm, hose reels and extinguishers." },
  { companyName: "Coral Coast Paints", contactPerson: "Khamis Ali Salehe", phone: "+255 778 302 671", email: "coralpaints@gmail.com", address: "Michenzani, Zanzibar", tradeScope: "Painting", share: 0.02, start: 0.8, end: 1.0, notes: "Internal and external painting." },
  { companyName: "GreenScape Landscaping", contactPerson: "Musa Khamis Said", phone: "+255 716 774 289", email: "greenscape@gmail.com", address: "Bububu, Zanzibar", tradeScope: "Landscaping & External Works", share: 0.02, start: 0.85, end: 1.0, notes: "Paving, kerbs, planting and site drainage." },
];

const round = (n, to = 100000) => Math.round(n / to) * to;
const addDays = (d, days) => {
  const x = new Date(d);
  x.setDate(x.getDate() + Math.round(days));
  return x.toISOString().slice(0, 10);
};

function planFor(project, index) {
  const budget = Number(project.totalBudget) || 500000000;
  const start = new Date(project.startDate || new Date());
  const end = new Date(project.endDate || addDays(start, 365));
  const span = Math.max(30, (end - start) / 86400000);
  const today = new Date().toISOString().slice(0, 10);
  // Smaller projects get fewer trades; rotate so projects differ
  const count = budget >= 300000000 ? 7 : 5;
  return Array.from({ length: count }, (_, i) => POOL[(index * 3 + i) % POOL.length]).map((p) => {
    const startDate = addDays(start, span * p.start);
    const endDate = addDays(start, span * p.end);
    return {
      projectId: project.id,
      companyName: p.companyName,
      contactPerson: p.contactPerson,
      phone: p.phone,
      email: p.email,
      address: p.address,
      tradeScope: p.tradeScope,
      contractValue: Math.max(5000000, round(budget * p.share)),
      startDate,
      endDate,
      status: endDate < today ? "completed" : "active",
      notes: `${p.notes} ${SEED_TAG}`,
    };
  });
}

(async () => {
  const dry = flag("dry-run");
  const t = await sequelize.transaction();
  try {
    await sequelize.authenticate();
    const only = opt("project");
    const where = only ? { [Op.or]: [{ id: only }, { projectCode: only }] } : {};
    const projects = await Project.findAll({ where, order: [["createdAt", "ASC"]], transaction: t });
    if (!projects.length) throw new Error(only ? `Project not found: ${only}` : "No projects found — seed projects first");
    const admin = await User.findOne({ where: { email: "admin@ram.co.tz" }, transaction: t });

    if (flag("reset")) {
      const removed = await Subcontractor.destroy({
        where: { notes: { [Op.like]: `%${SEED_TAG}%` }, ...(only ? { projectId: projects.map((p) => p.id) } : {}) },
        transaction: t,
      });
      console.log(`🗑  removed ${removed} seeded subcontractor(s)`);
    }

    let created = 0, skipped = 0;
    for (const [i, project] of projects.entries()) {
      const rows = planFor(project, i);
      let made = 0;
      for (const row of rows) {
        const exists = await Subcontractor.findOne({ where: { projectId: project.id, companyName: row.companyName }, transaction: t });
        if (exists) { skipped++; continue; }
        await Subcontractor.create({ ...row, createdById: admin?.id || null }, { transaction: t });
        made++;
      }
      created += made;
      const total = rows.reduce((s, r) => s + r.contractValue, 0);
      console.log(`🏗  ${project.projectCode} ${project.name.slice(0, 45).padEnd(45)}  +${made} (≈ ${(total / 1e6).toFixed(1)}M TZS in contracts)`);
    }

    if (dry) {
      await t.rollback();
      console.log(`\n🧪 dry run — would create ${created}, skip ${skipped} (nothing saved)`);
    } else {
      await t.commit();
      console.log(`\n✅ created ${created} subcontractor(s), skipped ${skipped} already present`);
    }
    process.exit(0);
  } catch (err) {
    await t.rollback().catch(() => {});
    console.error("❌", err.message);
    process.exit(1);
  }
})();
