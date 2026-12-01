// ============================================================================
// FULL SEEDER — data kamili ya mfumo (master data + kila project)
//
//   npm run seed:full                         → projects zote
//   npm run seed:full -- --project=ZAE-2026-001   → project moja (code au id)
//   npm run seed:full -- --dry-run            → jaribio: kila kitu kinafanyika
//                                                ndani ya transaction kisha rollback
//
// Inaweza kuendeshwa mara nyingi (idempotent):
//  • Master data (units, products, suppliers, technicians, job rates, categories)
//    → findOrCreate kwa jina/code, haitengenezi nakala.
//  • Data ya project (material budget, requisition, LPO, invoices, malipo ya
//    mafundi kwa job, expenses, funding, activity budgets) → inaruka project
//    ambayo tayari ina data ya seed (alama "[seed]" kwenye notes za LPO).
//
// Material budget imepangwa kuonyesha hali zote za alert:
//   chini ya 75% (OK) · 75–100% (Warning) · zaidi ya 100% (Exceeded)
// ============================================================================
require("dotenv").config({ path: require("path").join(__dirname, "../../.env") });
const { Op } = require("sequelize");
const {
  sequelize,
  User,
  Project,
  Activity,
  Unit,
  Product,
  ProductCategory,
  Supplier,
  Technician,
  TechnicianCategory,
  ProjectTechnician,
  Requisition,
  RequisitionItem,
  LocalPurchaseOrder,
  LPOItem,
  Invoice,
  InvoicePayment,
  Payment,
  Expense,
  ExpenseCategory,
  Budget,
  FundingSource,
  MaterialBudget,
} = require("../models/index");
const { seedConstructionMaterials, seedConstructionJobs, safeSync } = require("./lib/catalogSeeders");

const SEED = "[seed]";
const arg = (name) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split("=").slice(1).join("=") : null;
};

const round2 = (n) => Math.round(n * 100) / 100;
const addDays = (dateStr, days) => {
  const d = new Date(dateStr);
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
};
const clampDate = (d, min, max) => (d < min ? min : d > max ? max : d);
const today = () => new Date().toISOString().slice(0, 10);

// ─── MASTER DATA ────────────────────────────────────────────────────────────

const UNITS = [
  { name: "Bags", abbreviation: "Bags", category: "weight" },
  { name: "Loads", abbreviation: "Loads", category: "count" },
  { name: "Tonnes", abbreviation: "T", category: "weight" },
  { name: "Pieces", abbreviation: "Pcs", category: "count" },
  { name: "Kilograms", abbreviation: "Kg", category: "weight" },
  { name: "Sheets", abbreviation: "Sheets", category: "count" },
  { name: "Litres", abbreviation: "L", category: "volume" },
  { name: "Cubic Metres", abbreviation: "m3", category: "volume" },
  { name: "Square Metres", abbreviation: "m2", category: "area" },
  { name: "Metres", abbreviation: "m", category: "length" },
  { name: "Lengths", abbreviation: "Lgth", category: "count" },
  { name: "Days", abbreviation: "Days", category: "time" },
  { name: "Points", abbreviation: "Pts", category: "count" },
];

// Materials za Material Budget. `match` = maneno ya kutafuta product iliyopo;
// isipopatikana inatengenezwa kwa `code`.
// usedPct = asilimia itakayonunuliwa kwa LPO za seed (kuonyesha hali za alert).
const MATERIALS = [
  { code: "SEED-MAT-01", name: "Saruji (Cement) 50kg", match: ["cement", "saruji"], category: "Cement & Concrete", unit: "Bags", price: 28000, qty: 1200, usedPct: 50, lpo: "A" },
  { code: "SEED-MAT-02", name: "Mchanga (Sand)", match: ["mchanga", "river sand", "pit sand"], category: "Cement & Concrete", unit: "Loads", price: 180000, qty: 80, usedPct: 80, lpo: "B" },
  { code: "SEED-MAT-03", name: "Kokoto (Aggregates)", match: ["kokoto", "aggregate", "gravel"], category: "Cement & Concrete", unit: "Loads", price: 250000, qty: 60, usedPct: 50, lpo: "B" },
  { code: "SEED-MAT-04", name: "Nondo mm12 (Rebar Y12)", match: ["mm12", "y12", "12mm"], category: "Steel & Metal", unit: "Tonnes", price: 1200000, qty: 15, usedPct: 107, lpo: "C" },
  { code: "SEED-MAT-05", name: "Nondo mm16 (Rebar Y16)", match: ["mm16", "y16", "16mm"], category: "Steel & Metal", unit: "Tonnes", price: 1250000, qty: 10, usedPct: 78, lpo: "C" },
  { code: "SEED-MAT-06", name: "Tofali za 8 inch (Blocks)", match: ["8 inch", "8inch", "block"], category: "Cement & Concrete", unit: "Pieces", price: 450, qty: 25000, usedPct: 48, lpo: "A" },
  { code: "SEED-MAT-07", name: "Binding Wire", match: ["binding wire"], category: "Steel & Metal", unit: "Kilograms", price: 8000, qty: 400, usedPct: 38, lpo: "A" },
  { code: "SEED-MAT-08", name: "Mbao 2x4 (Timber)", match: ["2x4", "timber"], category: "Timber & Wood", unit: "Pieces", price: 6500, qty: 1500, usedPct: 0 },
  { code: "SEED-MAT-09", name: "Bati (Iron Sheets) G28", match: ["iron sheet", "bati"], category: "Roofing", unit: "Sheets", price: 32000, qty: 600, usedPct: 0 },
  { code: "SEED-MAT-10", name: "Rangi ya Ndani (Emulsion Paint)", match: ["emulsion", "paint", "rangi"], category: "Finishes", unit: "Litres", price: 9500, qty: 800, usedPct: 0 },
];

const SUPPLIERS = [
  { name: "Zanzibar Cement Distributors Ltd", category: "Cement & Concrete", phone: "0777111201", email: "sales@zcd.co.tz", address: "Mwanakwerekwe, Zanzibar" },
  { name: "Unguja Sand & Aggregates", category: "Aggregates", phone: "0777111202", email: "info@ungujasand.co.tz", address: "Fumba, Zanzibar" },
  { name: "Steel Masters Tanzania", category: "Steel & Metal", phone: "0777111203", email: "orders@steelmasters.co.tz", address: "Darajani, Zanzibar" },
  { name: "Isles Hardware & Timber", category: "Hardware", phone: "0777111204", email: "hello@isleshardware.co.tz", address: "Mombasa Road, Zanzibar" },
];

const TECH_CATEGORIES = ["Fundi Ujenzi", "Fundi Chuma", "Fundi Mbao", "Fundi Umeme", "Fundi Maji", "Fundi Rangi", "Vibarua"];

const TECHNICIANS = [
  { name: "Juma Ally Hassan", category: "Fundi Ujenzi", phone: "0712345001" },
  { name: "Said Omar Khamis", category: "Fundi Ujenzi", phone: "0712345002" },
  { name: "Omar Said Kombo", category: "Fundi Chuma", phone: "0712345031" },
  { name: "Salim Hassan Omar", category: "Fundi Mbao", phone: "0712345041" },
  { name: "Hassan Ali Makame", category: "Fundi Umeme", phone: "0712345021" },
  { name: "Khalid Hassan Mwinyi", category: "Fundi Maji", phone: "0712345011" },
  { name: "Mwinyi Haji Bakari", category: "Fundi Rangi", phone: "0712345101" },
  { name: "Ramadhan Said Ali", category: "Vibarua", phone: "0712345081" },
];

// Job rates zote za ujenzi ziko kwenye data/constructionJobs.js (seedConstructionJobs)

const EXPENSE_CATEGORIES = ["Transport", "Fuel", "Site Allowances", "Equipment Hire", "Office & Stationery", "Security"];

const STANDARD_ACTIVITIES = [
  { name: "Site Clearance & Setting Out", days: [0, 20], status: "Completed", progress: 100 },
  { name: "Excavation & Foundation", days: [15, 60], status: "Completed", progress: 100 },
  { name: "Substructure (Ground Slab)", days: [55, 90], status: "In Progress", progress: 70 },
  { name: "Superstructure (Columns, Beams, Slabs)", days: [85, 170], status: "In Progress", progress: 35 },
  { name: "Blockwork & Plastering", days: [120, 220], status: "In Progress", progress: 20 },
  { name: "Roofing", days: [200, 250], status: "Pending", progress: 0 },
  { name: "Finishes & External Works", days: [240, 330], status: "Pending", progress: 0 },
];

// ─── HELPERS ────────────────────────────────────────────────────────────────

async function seedUnits(t) {
  const map = {};
  for (const u of UNITS) {
    const [row] = await Unit.findOrCreate({ where: { name: u.name }, defaults: u, transaction: t });
    map[u.name] = row;
  }
  console.log(`  ✅ Units: ${UNITS.length} ensured`);
  return map;
}

async function findProduct(m, usedIds, t) {
  const byCode = await Product.findOne({ where: { code: m.code }, transaction: t });
  if (byCode) return byCode;
  for (const word of m.match) {
    const p = await Product.findOne({
      where: { name: { [Op.like]: `%${word}%` }, isActive: true, id: { [Op.notIn]: [...usedIds, "-"] } },
      order: [["createdAt", "ASC"]],
      transaction: t,
    });
    if (p) return p;
  }
  return null;
}

async function seedMaterials(unitMap, t) {
  const out = [];
  const usedIds = new Set();
  let created = 0;
  for (const m of MATERIALS) {
    let product = await findProduct(m, usedIds, t);
    if (!product) {
      const [cat] = await ProductCategory.findOrCreate({ where: { name: m.category }, defaults: { name: m.category }, transaction: t });
      product = await Product.create({
        code: m.code,
        name: m.name,
        categoryId: cat.id,
        unitId: unitMap[m.unit]?.id || null,
        purchaseUnit: m.unit,
        issueUnit: m.unit,
        unitPrice: m.price,
        isActive: true,
      }, { transaction: t });
      created++;
    } else if (!product.unitPrice) {
      await product.update({ unitPrice: m.price }, { transaction: t });
    }
    usedIds.add(product.id);
    console.log(`     · ${m.name.padEnd(32)} → ${product.name}${product.code ? ` (${product.code})` : ""}`);
    out.push({ ...m, product });
  }
  console.log(`  ✅ Materials: ${MATERIALS.length} linked (${created} new products created)`);
  return out;
}

async function seedSuppliers(t) {
  const list = [];
  for (const s of SUPPLIERS) {
    const [row] = await Supplier.findOrCreate({ where: { name: s.name }, defaults: { ...s, isActive: true }, transaction: t });
    list.push(row);
  }
  console.log(`  ✅ Suppliers: ${SUPPLIERS.length} ensured`);
  return list;
}

async function seedTechnicians(t) {
  const cats = {};
  for (const name of TECH_CATEGORIES) {
    const [c] = await TechnicianCategory.findOrCreate({ where: { name }, defaults: { name }, transaction: t });
    cats[name] = c;
  }
  const techs = [];
  for (const tc of TECHNICIANS) {
    let row = await Technician.findOne({ where: { name: tc.name }, transaction: t });
    if (!row) row = await Technician.create({ name: tc.name, phone: tc.phone, categoryId: cats[tc.category]?.id || null, isActive: true }, { transaction: t });
    techs.push(row);
  }
  console.log(`  ✅ Technicians: ${techs.length} ensured (${TECH_CATEGORIES.length} categories)`);
  return techs;
}

async function seedExpenseCategories(t) {
  const map = {};
  for (const name of EXPENSE_CATEGORIES) {
    const [row] = await ExpenseCategory.findOrCreate({ where: { name }, defaults: { name, isActive: true }, transaction: t });
    map[name] = row;
  }
  console.log(`  ✅ Expense categories: ${EXPENSE_CATEGORIES.length} ensured`);
  return map;
}

async function nextNumber(Model, field, prefix, t) {
  const year = new Date().getFullYear();
  let n = (await Model.count({ transaction: t })) + 1;
  // Mfumo unatumia count+1 — hakikisha namba haijatumika tayari
  for (;;) {
    const no = `${prefix}-${year}-${String(n).padStart(3, "0")}`;
    if (!(await Model.findOne({ where: { [field]: no }, transaction: t }))) return no;
    n++;
  }
}

// ─── PROJECT DATA ───────────────────────────────────────────────────────────

async function ensureActivities(project, t) {
  let acts = await Activity.findAll({ where: { projectId: project.id }, order: [["startDate", "ASC"]], transaction: t });
  if (acts.length) return acts;
  const start = project.startDate;
  const end = project.endDate;
  for (const a of STANDARD_ACTIVITIES) {
    await Activity.create({
      projectId: project.id,
      name: a.name,
      status: a.status,
      progress: a.progress,
      startDate: clampDate(addDays(start, a.days[0]), start, end),
      dueDate: clampDate(addDays(start, a.days[1]), start, end),
    }, { transaction: t });
  }
  acts = await Activity.findAll({ where: { projectId: project.id }, order: [["startDate", "ASC"]], transaction: t });
  console.log(`    • ${acts.length} activities created`);
  return acts;
}

async function seedProject(project, ctx, t) {
  console.log(`\n🏗️  ${project.projectCode} — ${project.name}`);

  const already = await LocalPurchaseOrder.findOne({ where: { projectId: project.id, notes: { [Op.like]: `%${SEED}%` } }, transaction: t });
  if (already) {
    console.log("    ⏭️  Already seeded (found seed LPO) — skipping");
    return;
  }

  const { admin, materials, suppliers, technicians, jobs, expCats } = ctx;
  const activities = await ensureActivities(project, t);
  const act = (i) => activities[Math.min(i, activities.length - 1)];
  // Tarehe za miamala: ndani ya muda wa project, si baada ya leo
  const txStart = project.startDate;
  const txEnd = project.endDate < today() ? project.endDate : today();
  const txDate = (offset) => clampDate(addDays(txStart, offset), txStart, txEnd);

  {
    // ── Technicians kwenye project ──
    for (const tech of technicians) {
      await ProjectTechnician.findOrCreate({
        where: { projectId: project.id, technicianId: tech.id },
        defaults: { projectId: project.id, technicianId: tech.id, assignedById: admin.id, isActive: true },
        transaction: t,
      });
    }

    // ── Material Budget ──
    for (const m of materials) {
      await MaterialBudget.findOrCreate({
        where: { projectId: project.id, productId: m.product.id },
        defaults: {
          projectId: project.id,
          productId: m.product.id,
          unit: m.unit,
          quantity: m.qty,
          unitPrice: m.price,
          notes: `${SEED} Planned from BOQ`,
          createdById: admin.id,
        },
        transaction: t,
      });
    }
    console.log(`    • Material budget: ${materials.length} materials`);

    // ── Requisition (kwa LPO A) ──
    const groupA = materials.filter((m) => m.lpo === "A");
    const rnNo = await nextNumber(Requisition, "requisitionNo", "RN", t);
    const rn = await Requisition.create(
      {
        requisitionNo: rnNo,
        projectId: project.id,
        siteLocation: project.location || "Main site",
        requestedById: admin.id,
        designation: "Site Engineer",
        date: txDate(20),
        status: "approved",
        notes: `${SEED} Materials for foundation & blockwork`,
        submittedAt: new Date(txDate(20)),
        approvedAt: new Date(txDate(21)),
        approvedById: admin.id,
      },
      { transaction: t },
    );
    const rnItems = {};
    let sn = 1;
    for (const m of groupA) {
      const qty = round2((m.qty * m.usedPct) / 100);
      const item = await RequisitionItem.create(
        { requisitionId: rn.id, productId: m.product.id, serialNo: sn++, description: m.product.name, unit: m.unit, quantityOrdered: qty, unitPrice: m.price },
        { transaction: t },
      );
      rnItems[m.code] = item;
    }

    // ── LPOs: A (kutoka RN, received), B (received), C (approved — inavuka budget ya Y12) ──
    const lpoPlan = [
      { key: "A", supplier: suppliers[0], status: "received", day: 25, activity: act(1), requisitionId: rn.id },
      { key: "B", supplier: suppliers[1], status: "received", day: 40, activity: act(2) },
      { key: "C", supplier: suppliers[2], status: "approved", day: 70, activity: act(3) },
    ];
    const lpos = [];
    for (const plan of lpoPlan) {
      const group = materials.filter((m) => m.lpo === plan.key);
      const lines = group.map((m, i) => {
        const qty = round2((m.qty * m.usedPct) / 100);
        return {
          serialNo: i + 1,
          productId: m.product.id,
          requisitionItemId: rnItems[m.code]?.id || null,
          description: m.product.name,
          unit: m.unit,
          quantity: qty,
          unitPrice: m.price,
          amount: round2(qty * m.price),
          quantityReceived: plan.status === "received" ? qty : 0,
        };
      });
      const subtotal = round2(lines.reduce((s, l) => s + l.amount, 0));
      const tax = round2(subtotal * 0.18);
      const date = txDate(plan.day);
      const lpo = await LocalPurchaseOrder.create(
        {
          lpoNo: await nextNumber(LocalPurchaseOrder, "lpoNo", "LPO", t),
          projectId: project.id,
          activityId: plan.activity.id,
          requisitionId: plan.requisitionId || null,
          supplierId: plan.supplier.id,
          preparedById: admin.id,
          approvedById: admin.id,
          date,
          deliveryDate: addDays(date, 7),
          deliveryAddress: project.location || "Project site",
          subtotal,
          tax,
          taxRate: 18,
          total: round2(subtotal + tax),
          status: plan.status,
          paymentTerms: "30 days after delivery",
          notes: `${SEED} Seeded purchase order`,
          submittedAt: new Date(date),
          approvedAt: new Date(date),
          receivedAt: plan.status === "received" ? new Date(addDays(date, 7)) : null,
        },
        { transaction: t },
      );
      for (const l of lines) await LPOItem.create({ ...l, lpoId: lpo.id }, { transaction: t });
      lpos.push(lpo);
    }
    console.log(`    • Requisition ${rn.requisitionNo} + ${lpos.length} LPOs (${lpos.map((l) => l.lpoNo).join(", ")})`);

    // ── Invoices za suppliers (A = imelipwa yote, B = sehemu, C = inasubiri approval) ──
    const invPlan = [
      { lpo: lpos[0], status: "Paid", paidPct: 100 },
      { lpo: lpos[1], status: "Partially Paid", paidPct: 40 },
      { lpo: lpos[2], status: "Pending Approval", paidPct: 0 },
    ];
    let invN = 1;
    for (const ip of invPlan) {
      const date = addDays(ip.lpo.date, 10);
      const inv = await Invoice.create(
        {
          projectId: project.id,
          activityId: ip.lpo.activityId,
          supplierId: ip.lpo.supplierId,
          lpoId: ip.lpo.id,
          invoiceNo: `INV-${project.projectCode}-${String(invN++).padStart(2, "0")}`,
          description: `Supply of materials — ${ip.lpo.lpoNo}`,
          amount: ip.lpo.total,
          currency: "TZS",
          date: clampDate(date, txStart, txEnd),
          dueDate: addDays(date, 30),
          status: ip.status,
          createdById: admin.id,
          approvedById: ip.status === "Pending Approval" ? null : admin.id,
          approvedAt: ip.status === "Pending Approval" ? null : new Date(date),
          paidById: ip.status === "Paid" ? admin.id : null,
          paidAt: ip.status === "Paid" ? new Date(addDays(date, 14)) : null,
          notes: SEED,
        },
        { transaction: t },
      );
      if (ip.paidPct > 0) {
        const total = parseFloat(ip.lpo.total);
        const parts = ip.paidPct === 100 ? [0.6, 0.4] : [ip.paidPct / 100];
        let k = 0;
        for (const frac of parts) {
          await InvoicePayment.create(
            {
              invoiceId: inv.id,
              amount: round2(total * frac),
              date: clampDate(addDays(date, 7 + k * 14), txStart, txEnd),
              notes: `${SEED} Bank transfer`,
              createdById: admin.id,
            },
            { transaction: t },
          );
          k++;
        }
      }
    }
    console.log("    • 3 supplier invoices (Paid / Partially Paid / Pending Approval)");

    // ── Malipo ya mafundi kwa job (quantity × rate) ──
    const tech = (name) => technicians.find((x) => x.name === name) || technicians[0];
    const payPlan = [
      { tech: "Juma Ally Hassan", job: "Kujenga tofali (Block laying)", qty: 4200, act: 4, day: 95, status: "Approved", note: "Ground floor walls — Block A" },
      { tech: "Said Omar Khamis", job: "Kujenga tofali (Block laying)", qty: 3600, act: 4, day: 102, status: "Approved", note: "Ground floor walls — Block B" },
      { tech: "Juma Ally Hassan", job: "Kupiga plasta (Plastering — internal)", qty: 380, act: 4, day: 118, status: "Pending Approval", note: "Internal plaster, ground floor" },
      { tech: "Omar Said Kombo", job: "Kufunga nondo (Steel fixing)", qty: 6.5, act: 3, day: 75, status: "Approved", note: "Columns & beams, first lift" },
      { tech: "Omar Said Kombo", job: "Kufunga nondo (Steel fixing)", qty: 4.8, act: 3, day: 110, status: "Open", note: "First floor slab" },
      { tech: "Salim Hassan Omar", job: "Formwork (Shuttering)", qty: 260, act: 3, day: 80, status: "Approved", note: "Slab & beam shuttering" },
      { tech: "Ramadhan Said Ali", job: "Kuchimba msingi (Excavation — manual)", qty: 145, act: 1, day: 22, status: "Approved", note: "Foundation trenches" },
      { tech: "Ramadhan Said Ali", job: "Kibarua (General labour — daily)", qty: 12, act: 2, day: 50, status: "Open", note: "Site cleaning & material handling" },
      { tech: "Hassan Ali Makame", job: "Wiring — taa/soketi (Electrical points)", qty: 18, act: 4, day: 125, status: "Open", note: "Conduit & first-fix points" },
      { tech: "Khalid Hassan Mwinyi", job: "Mabomba ya maji (Plumbing pipework)", qty: 120, act: 4, day: 128, status: "Pending Approval", note: "Water supply pipework" },
    ];
    for (const p of payPlan) {
      const job = jobs[p.job];
      if (!job) throw new Error(`Job "${p.job}" not found in constructionJobs catalog`);
      const rate = parseFloat(job.unitPrice);
      const date = txDate(p.day);
      await Payment.create(
        {
          projectId: project.id,
          activityId: act(p.act).id,
          paidToId: tech(p.tech).id,
          jobRateId: job.id,
          quantity: p.qty,
          unitRate: rate,
          unit: job.unit,
          description: `${job.title} — ${p.note}`,
          amount: round2(p.qty * rate),
          currency: "TZS",
          date,
          dueDate: addDays(date, 7),
          status: p.status,
          createdById: admin.id,
          approvedById: p.status === "Approved" ? admin.id : null,
          approvedAt: p.status === "Approved" ? new Date(date) : null,
        },
        { transaction: t },
      );
    }
    console.log(`    • ${payPlan.length} technician payments by job rate`);

    // ── Expenses ──
    const expPlan = [
      { cat: "Transport", desc: "Truck hire — delivery of sand", amount: 450000, act: 2, day: 41 },
      { cat: "Fuel", desc: "Diesel for concrete mixer & generator", amount: 820000, act: 3, day: 72 },
      { cat: "Equipment Hire", desc: "Poker vibrator & mixer hire (2 weeks)", amount: 1200000, act: 3, day: 78 },
      { cat: "Site Allowances", desc: "Overtime meals — slab casting day", amount: 180000, act: 3, day: 80 },
      { cat: "Security", desc: "Night security — monthly", amount: 600000, act: 2, day: 60 },
      { cat: "Office & Stationery", desc: "Site office stationery & printing", amount: 95000, act: 1, day: 30 },
    ];
    for (const e of expPlan) {
      await Expense.create(
        {
          projectId: project.id,
          activityId: act(e.act).id,
          categoryId: expCats[e.cat].id,
          description: e.desc,
          amount: e.amount,
          date: txDate(e.day),
          createdById: admin.id,
          notes: SEED,
        },
        { transaction: t },
      );
    }
    console.log(`    • ${expPlan.length} expenses`);

    // ── Activity budgets (kwa activities zisizo na budget) ──
    const total = parseFloat(project.totalBudget) || 0;
    const per = total > 0 ? round2((total * 0.6) / activities.length) : 25000000;
    let nb = 0;
    for (const a of activities) {
      const [, created] = await Budget.findOrCreate({
        where: { projectId: project.id, activityId: a.id },
        defaults: { projectId: project.id, activityId: a.id, category: a.name, budgetAmount: per, notes: SEED },
        transaction: t,
      });
      if (created) nb++;
    }
    console.log(`    • ${nb} activity budgets`);

    // ── Funding sources ──
    if (!(await FundingSource.count({ where: { projectId: project.id }, transaction: t }))) {
      const base = total > 0 ? total : 500000000;
      await FundingSource.bulkCreate(
        [
          { projectId: project.id, name: "Client Advance Payment", type: "Client", amount: round2(base * 0.3), status: "Closed", notes: SEED },
          { projectId: project.id, name: "Interim Payment Certificates", type: "Client", amount: round2(base * 0.5), status: "Partial", notes: SEED },
          { projectId: project.id, name: "Bank Overdraft Facility", type: "Loan", amount: round2(base * 0.1), status: "Active", notes: SEED },
        ],
        { transaction: t },
      );
      console.log("    • 3 funding sources");
    }
  }

  console.log("    ✅ Done");
}

// ─── MAIN ───────────────────────────────────────────────────────────────────

(async () => {
  try {
    console.log("🌱 FULL SEED — starting");
    await sequelize.authenticate();
    await safeSync(sequelize);
    console.log("✅ Tables synced\n");

    const dryRun = process.argv.includes("--dry-run");
    // Kila kitu kiko ndani ya transaction moja: kosa lolote → hakuna kinachobaki nusu
    const t = await sequelize.transaction();
    try {
      const admin =
        (await User.unscoped().findOne({ where: { email: "admin@ram.co.tz" }, transaction: t })) ||
        (await User.unscoped().findOne({ order: [["createdAt", "ASC"]], transaction: t }));
      if (!admin) throw new Error("No users found — run `npm run seed` first (roles, permissions, admin).");

      console.log("📦 Master data");
      const unitMap = await seedUnits(t);
      await seedConstructionMaterials({ transaction: t });
      const materials = await seedMaterials(unitMap, t);
      const suppliers = await seedSuppliers(t);
      const technicians = await seedTechnicians(t);
      const { map: jobs } = await seedConstructionJobs({ transaction: t });
      const expCats = await seedExpenseCategories(t);

      const target = arg("project");
      const where = target ? { [Op.or]: [{ id: target }, { projectCode: target }] } : {};
      const projects = await Project.findAll({ where, order: [["createdAt", "ASC"]], transaction: t });
      if (!projects.length) {
        console.log(target ? `\n⚠️  Project "${target}" not found.` : "\n⚠️  No projects found — create a project first.");
      }

      const ctx = { admin, materials, suppliers, technicians, jobs, expCats };
      for (const p of projects) await seedProject(p, ctx, t);

      if (dryRun) {
        await t.rollback();
        console.log("\n🧪 DRY RUN — everything ran successfully and was rolled back (nothing saved).");
      } else {
        await t.commit();
        console.log("\n🎉 FULL SEED complete!");
      }
    } catch (e) {
      await t.rollback();
      throw e;
    }
    process.exit(0);
  } catch (err) {
    console.error("❌ Full seed failed:", err);
    process.exit(1);
  }
})();
