// ============================================================================
// SEED: IPC — Interim Payment Certificates + malipo ya mteja (receipts)
//
//   npm run seed:ipc                               → projects zote
//   npm run seed:ipc -- --project=ZAE-2026-001     → project moja (code au id)
//   npm run seed:ipc -- --vat=18 --retention=10    → VAT % na Retention % (default 18 / 10)
//   npm run seed:ipc -- --dry-run                  → jaribio (rollback)
//
// Inatengeneza mfululizo wa IPC wa kila mwezi kulingana na Contract Sum ya project:
//   IPC-01..03 Paid (malipo 1–2) · IPC-04 Partially Paid · IPC-05 Certified
//   IPC-06 Submitted · IPC-07 Draft  (idadi inategemea miezi iliyopita tangu kuanza)
// Hesabu (retention, advance recovery, VAT, net) zinatumia ipcController.compute —
// sawa kabisa na mfumo. Project ambayo tayari ina IPC inarukwa (haiguswi).
// ============================================================================
require("dotenv").config({ path: require("path").join(__dirname, "../../.env") });
const { Op } = require("sequelize");
const { sequelize, Project, User, PaymentCertificate, IPCReceipt } = require("../models/index");
const { compute } = require("../controllers/ipcController");
const { safeSync, isDeadlock } = require("./lib/catalogSeeders");

const arg = (name, def) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split("=").slice(1).join("=") : def;
};
const SEED = "[seed]";
const r2 = (n) => Math.round(n * 100) / 100;
const addDays = (d, n) => {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x.toISOString().slice(0, 10);
};
const today = () => new Date().toISOString().slice(0, 10);
const minDate = (a, b) => (a < b ? a : b);

// Mpango wa IPC: % ya contract sum kwa kipindi, materials on site, hali, na % iliyolipwa
const PLAN = [
  { desc: "Mobilisation, site clearance & setting out", pct: 6, mos: 0, status: "Certified", paid: [1] },
  { desc: "Excavation, foundations & substructure", pct: 11, mos: 1.5, status: "Certified", paid: [0.6, 0.4] },
  { desc: "Ground floor slab & columns", pct: 14, mos: 2, status: "Certified", paid: [1] },
  { desc: "First floor structure (beams & slab)", pct: 15, mos: 1, status: "Certified", paid: [0.6] },
  { desc: "Blockwork & roof structure", pct: 12, mos: 1.5, status: "Certified", paid: [] },
  { desc: "Roofing, plastering & first fix services", pct: 10, mos: 0, status: "Submitted", paid: [] },
  { desc: "Finishes (tiling, painting) — draft valuation", pct: 7, mos: 0, status: "Draft", paid: [] },
];
const CONSULTANTS = ["Eng. Ali Hassan (Consultant)", "Arch. Mwanaisha Said (Lead Consultant)", "QS Juma Khamis (Client QS)"];

function contractSumOf(p) {
  const fromValue = parseFloat(String(p.contractValue || "").replace(/[^0-9.]/g, ""));
  if (fromValue > 0) return fromValue;
  if (+p.totalBudget > 0) return +p.totalBudget;
  return 500000000;
}

async function seedProject(project, ctx, t) {
  const existing = await PaymentCertificate.count({ where: { projectId: project.id }, transaction: t });
  if (existing) {
    ctx.log(`⏭️  ${project.projectCode} — already has ${existing} IPC(s), skipped`);
    return;
  }

  const contract = contractSumOf(project);
  const start = project.startDate || addDays(today(), -240);
  const end = minDate(project.endDate || today(), today());
  // IPC moja kila siku 30, ya kwanza siku 45 baada ya kuanza
  const dates = PLAN.map((_, i) => addDays(start, 45 + i * 30)).filter((d) => d <= end);
  const count = Math.max(3, dates.length); // angalau IPC 3
  const plan = PLAN.slice(0, count);

  let created = 0;
  let receiptsCount = 0;
  let totals = { net: 0, received: 0, retention: 0 };

  for (let i = 0; i < plan.length; i++) {
    const p = plan[i];
    const periodTo = dates[i] || addDays(start, 45 + i * 30);
    const periodFrom = i === 0 ? start : addDays(dates[i - 1] || periodTo, 1);
    const workDone = r2((contract * p.pct) / 100);
    const materialsOnSite = r2((contract * p.mos) / 100);
    const certified = p.status === "Certified";

    const c = compute({
      workDone,
      materialsOnSite,
      retentionPct: ctx.retention,
      retentionRelease: 0,
      advanceRecovery: r2(workDone * 0.1), // urejeshaji wa advance payment (10% ya kazi)
      otherDeductions: 0,
      vatPct: ctx.vat,
    });
    const { gross, subtotal, ...figures } = c;

    const submittedDate = addDays(periodTo, 3);
    const certifiedDate = certified ? addDays(periodTo, 14) : null;

    const ipc = await PaymentCertificate.create(
      {
        projectId: project.id,
        ipcNo: `IPC-${String(i + 1).padStart(2, "0")}`,
        description: p.desc,
        periodFrom,
        periodTo,
        submittedDate,
        certifiedDate,
        certifiedBy: certified ? CONSULTANTS[i % CONSULTANTS.length] : null,
        ...figures,
        status: p.status,
        notes: `${SEED} Interim valuation no. ${i + 1}`,
        createdById: ctx.admin?.id || null,
      },
      { transaction: t },
    );
    created++;
    if (certified) {
      totals.net += c.netAmount;
      totals.retention += c.retentionAmount;
    }

    // Malipo ya mteja (receipts)
    let received = 0;
    for (let k = 0; k < p.paid.length; k++) {
      const share = p.paid[k];
      // receipt ya mwisho ya IPC iliyolipwa yote inafunga balance kamili (bila senti kubaki)
      const fullyPaid = p.paid.reduce((s, x) => s + x, 0) >= 0.999;
      const amount = fullyPaid && k === p.paid.length - 1 ? r2(c.netAmount - received) : r2(c.netAmount * share);
      const date = minDate(addDays(certifiedDate, 14 + k * 21), today());
      await IPCReceipt.create(
        {
          ipcId: ipc.id,
          amount,
          date,
          method: k % 2 === 0 ? "Bank transfer" : "Cheque",
          reference: `${k % 2 === 0 ? "TT" : "CHQ"}-${project.projectCode}-${String(i + 1).padStart(2, "0")}${k + 1}`,
          notes: `${SEED} Payment against ${ipc.ipcNo}`,
          createdById: ctx.admin?.id || null,
        },
        { transaction: t },
      );
      received = r2(received + amount);
      receiptsCount++;
    }
    totals.received += received;

    // Status kulingana na malipo (kama mfumo unavyofanya)
    if (certified && received > 0) {
      await ipc.update({ status: received + 0.005 >= c.netAmount ? "Paid" : "Partially Paid" }, { transaction: t });
    }
  }

  ctx.log(
    `🏗️  ${project.projectCode} — ${project.name}\n` +
      `    • Contract sum ${Math.round(contract).toLocaleString()} TZS · ${created} IPCs · ${receiptsCount} client receipts\n` +
      `    • Net certified ${Math.round(totals.net).toLocaleString()} · received ${Math.round(totals.received).toLocaleString()}` +
      ` · retention held ${Math.round(totals.retention).toLocaleString()} TZS`,
  );
}

(async () => {
  const dryRun = process.argv.includes("--dry-run");
  const target = arg("project", null);
  const vat = parseFloat(arg("vat", "18"));
  const retention = parseFloat(arg("retention", "10"));
  try {
    console.log(`🧾 Seeding IPCs (retention ${retention}%, VAT ${vat}%)...`);
    await sequelize.authenticate();
    await safeSync(sequelize);

    for (let attempt = 1; ; attempt++) {
      const t = await sequelize.transaction();
      const log = attempt > 1 ? () => {} : console.log;
      try {
        const admin =
          (await User.unscoped().findOne({ where: { email: "admin@ram.co.tz" }, transaction: t })) ||
          (await User.unscoped().findOne({ order: [["createdAt", "ASC"]], transaction: t }));
        const where = target ? { [Op.or]: [{ id: target }, { projectCode: target }] } : {};
        const projects = await Project.findAll({ where, order: [["createdAt", "ASC"]], transaction: t });
        if (!projects.length) log(target ? `⚠️  Project "${target}" not found.` : "⚠️  No projects found.");
        for (const p of projects) await seedProject(p, { admin, vat, retention, log }, t);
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
    console.log(dryRun ? "🧪 DRY RUN — rolled back (nothing saved)." : "🎉 IPCs seeded.");
    process.exit(0);
  } catch (err) {
    console.error("❌ IPC seed failed:", err);
    process.exit(1);
  }
})();
