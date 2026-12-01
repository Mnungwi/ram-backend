// ============================================================================
// SEED: EVENTS & ACTIVITY LOG — mifano halisi ya kalenda
//
//   npm run seed:events                         → ZAE-2026-001 (+ project ya pili kama ipo, + za jumla)
//   npm run seed:events -- --project=ZAE-2026-001
//   npm run seed:events -- --reset              → futa events za seed kisha uziunde upya
//   npm run seed:events -- --dry-run            → jaribio (rollback)
//
// Inaonyesha kila kipengele: aina zote za event, hali zote (scheduled / in progress /
// completed / cancelled / overdue), assignees na majibu yao, participants, "project team"
// (timu yote au waliochaguliwa), maelekezo, maoni + majibu, hatua zilizochukuliwa,
// kiambatisho kipya (PDF) na kiambatisho kilichopo kinachorejelewa.
// Tarehe zote ni kulingana na leo. Event iliyopo (title + project) inarukwa.
// ============================================================================
require("dotenv").config({ path: require("path").join(__dirname, "../../.env") });
const fs = require("fs");
const path = require("path");
const { Op } = require("sequelize");
const {
  sequelize,
  Project,
  User,
  Attachment,
  Event,
  EventAssignee,
  EventLog,
  EventAttachmentRef,
  Notification,
} = require("../models/index");
const { ATTACHMENTS_DIR } = require("../config/uploadPaths");
const { safeSync } = require("./lib/catalogSeeders");

const arg = (name, def) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split("=").slice(1).join("=") : def;
};
const flag = (name) => process.argv.includes(`--${name}`);

/** Tarehe kulingana na leo: siku (+/-) na saa "HH:MM" */
const at = (days, hm = "09:00") => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  const [h, m] = hm.split(":").map(Number);
  d.setHours(h, m, 0, 0);
  return d;
};
/** Muda wa entry ya log: siku/saa baada ya kuanza kwa event (au tarehe kamili) */
const minutesAfter = (date, mins) => new Date(date.getTime() + mins * 60000);

// ── PDF ndogo halisi (bila library) kwa "kiambatisho kipya" ─────────────────
function tinyPdf(title, lines) {
  const esc = (s) => String(s).replace(/[\\()]/g, (c) => "\\" + c);
  const text = [
    "BT /F1 18 Tf 60 780 Td (" + esc(title) + ") Tj ET",
    ...lines.map((l, i) => `BT /F1 11 Tf 60 ${740 - i * 20} Td (${esc(l)}) Tj ET`),
  ].join("\n");
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  offsets.forEach((o) => (out += `${String(o).padStart(10, "0")} 00000 n \n`));
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out);
}

// ============================================================================
// MPANGO WA EVENTS. Watu: pm (Project Manager / mwandaaji), site (Site Engineer),
// mep (MEP Engineer / storekeeper), qs (Quantity Surveyor), fin (Finance Officer).
// log: [ { by, kind, body, after (dakika baada ya start; hasi = kabla), replies, refs, upload, to } ]
// ============================================================================
const MAIN_PLAN = [
  {
    title: "Weekly site coordination meeting",
    type: "meeting", start: [-5, "08:00"], end: [-5, "09:30"], location: "Site office — conference container",
    priority: "normal", status: "completed", visibility: "team", audience: "all",
    description: "Agenda:\n1. Progress against programme (Block A & B)\n2. Material deliveries this week\n3. Safety observations\n4. Coordination of MEP first fix with blockwork",
    members: { assignee: ["site", "mep", "qs"] }, responses: { site: "done", mep: "done", qs: "acknowledged" },
    log: [
      { by: "site", kind: "comment", body: "Block B formwork will be ready Thursday — need the pump booked for Friday.", after: 20,
        replies: [{ by: "pm", body: "Booked. Confirm cube moulds are on site.", after: 35 }, { by: "site", body: "12 moulds on site, checked.", after: 50 }] },
      { by: "pm", kind: "action", body: "Minutes issued to all attendees. Actions: (1) pump booking — done, (2) MEP sleeves before pour — Salim, (3) toolbox talk on working at height — Hassan.", after: 95, upload: "minutes" },
      { by: "pm", kind: "status", to: "completed", body: "Meeting held, minutes shared.", after: 100 },
    ],
  },
  {
    title: "Slab pour inspection — Block B, 1st floor",
    type: "inspection", start: [-1, "07:00"], end: [-1, "10:00"], due: [0, "12:00"], location: "Block B, grid lines 3–7",
    priority: "high", status: "in_progress", visibility: "team", audience: "selected",
    description: "Before the pour:\n• Check rebar size/spacing against drawing S-204 (rev C)\n• Cover blocks 25 mm minimum\n• MEP sleeves in place\n• Formwork props and levels\nRecord measurements and attach photos/checklist.",
    members: { assignee: ["site"], viewer: ["qs", "fin"] }, responses: { site: "acknowledged" },
    log: [
      { by: "pm", kind: "instruction", body: "Do not release the pour until the MEP sleeves are confirmed by Salim. Take at least 6 spacing measurements.", after: -60 },
      { by: "site", kind: "comment", body: "Found 3 bars at 210 mm instead of 150 mm near grid 5 — fixers are correcting now.", after: 45,
        replies: [{ by: "pm", body: "Good catch. Re-check after correction and record it as an action.", after: 55 }] },
      { by: "site", kind: "action", body: "Spacing corrected and re-checked at 6 points (148–152 mm). Cover OK. Inspection checklist attached; latest IPC linked for the measured quantities.", after: 140, upload: "checklist", refs: 1 },
    ],
  },
  {
    title: "Cement delivery — 600 bags (Twiga 42.5R)",
    type: "delivery", start: [1, "08:00"], end: [1, "11:00"], location: "Main store, gate 2",
    priority: "normal", status: "scheduled", visibility: "team", audience: "all",
    description: "Receive against the LPO, count every bag, check the delivery note and stack on pallets (max 10 high). Reject torn or hard bags.",
    members: { assignee: ["mep"] }, responses: { mep: "acknowledged" },
    log: [
      { by: "mep", kind: "comment", body: "Store cleared and pallets ready. Will need 4 casual labourers for offloading.", after: -900,
        replies: [{ by: "pm", body: "Approved — use the site fund, request already raised.", after: -880 }] },
    ],
  },
  {
    title: "Safety toolbox talk — working at height",
    type: "meeting", start: [0, "07:30"], end: [0, "08:00"], location: "Assembly point",
    priority: "high", status: "scheduled", visibility: "team", audience: "all",
    description: "All workers on scaffolds attend. Cover harness inspection, anchor points, edge protection and reporting near misses.",
    members: { assignee: ["site"] }, responses: { site: "pending" },
    log: [],
  },
  {
    title: "Rectify honeycombing on columns C4–C6",
    type: "task", start: [-6, "09:00"], due: [-2, "17:00"], location: "Block A, ground floor",
    priority: "urgent", status: "in_progress", visibility: "team", audience: "all",
    description: "Hack loose concrete, apply bonding agent and repair with non-shrink grout as per the consultant's instruction CI-017. Photos before and after.",
    members: { assignee: ["site"] }, responses: { site: "acknowledged" },
    log: [
      { by: "pm", kind: "instruction", body: "Consultant wants to see the hacked surface before grouting — call them first.", after: 30 },
      { by: "pm", kind: "comment", body: "This is now overdue. What is holding it up?", after: 5800,
        replies: [{ by: "site", body: "Grout delivery delayed to Monday. C4 is done, C5–C6 pending.", after: 5900 }] },
      { by: "site", kind: "action", body: "Column C4 repaired and cured. Consultant inspected and accepted.", after: 4300 },
    ],
  },
  {
    title: "MEP first-fix walkthrough",
    type: "site_visit", start: [3, "10:00"], end: [3, "12:00"], location: "Block A, all floors",
    priority: "normal", status: "scheduled", visibility: "team", audience: "all",
    description: "Walk through conduits, sleeves and drainage first fix with the services consultant before plastering starts.",
    members: { assignee: ["mep", "site"] }, responses: { mep: "acknowledged", site: "pending" },
    log: [{ by: "mep", kind: "comment", body: "I'll bring the marked-up drawings E-101 and P-102.", after: -1440 }],
  },
  {
    title: "Submit IPC valuation to the consultant",
    type: "deadline", start: [6, "09:00"], due: [6, "16:00"], location: "",
    priority: "high", status: "scheduled", visibility: "participants",
    description: "Measure work done this month, price against the BOQ and submit the IPC valuation with the measurement sheets.",
    members: { assignee: ["qs"], participant: ["fin"] }, responses: { qs: "acknowledged" },
    log: [
      { by: "pm", kind: "instruction", body: "Include the materials on site (cement and steel) — attach delivery notes.", after: -2880 },
      { by: "fin", kind: "comment", body: "Please share the draft by Thursday so I can update the cash-flow forecast.", after: -2000,
        replies: [{ by: "qs", body: "Will do — draft on Wednesday evening.", after: -1990 }] },
    ],
  },
  {
    title: "Client progress meeting",
    type: "meeting", start: [9, "10:00"], end: [9, "12:00"], location: "Client boardroom, Airport HQ",
    priority: "normal", status: "scheduled", visibility: "participants",
    description: "Monthly progress review with the client and consultant. Present programme, photos, IPC status and risks.",
    members: { participant: ["qs", "fin", "site"] },
    log: [{ by: "pm", kind: "comment", body: "Hassan — prepare a 2-minute photo slideshow of Block B progress.", after: -3000 }],
  },
  {
    title: "Scaffolding inspection (weekly)",
    type: "inspection", start: [-9, "08:00"], end: [-9, "09:00"], due: [-9, "12:00"], location: "Block A & B scaffolds",
    priority: "normal", status: "completed", visibility: "team", audience: "all",
    description: "Inspect ties, base plates, guardrails and toe boards. Tag every scaffold (green = OK, red = do not use).",
    members: { assignee: ["site"] }, responses: { site: "done" },
    log: [
      { by: "site", kind: "action", body: "All 6 scaffolds inspected. Scaffold B-3 missing 2 toe boards — fixed on the spot. All tagged green.", after: 55 },
      { by: "pm", kind: "status", to: "completed", body: "Inspection complete.", after: 70 },
    ],
  },
  {
    title: "Generator fuel delivery",
    type: "delivery", start: [-3, "14:00"], location: "Generator house",
    priority: "low", status: "cancelled", visibility: "team", audience: "all",
    description: "200 litres diesel for the site generator.",
    members: { assignee: ["mep"] },
    log: [{ by: "pm", kind: "status", to: "cancelled", body: "Grid power restored — delivery postponed to next week.", after: -120 }],
  },
];

const SECOND_PLAN = [
  {
    title: "Warehouse foundation setting-out",
    type: "site_visit", start: [2, "08:00"], end: [2, "13:00"], location: "Warehouse plot",
    priority: "high", status: "scheduled", visibility: "team", audience: "all",
    description: "Set out grid lines and foundation pads from the approved site plan. Surveyor to bring total station.",
    members: { assignee: ["site"], },
    responses: { site: "acknowledged" },
    log: [{ by: "pm", kind: "instruction", body: "Use benchmark BM-2 (the one by the gate), not BM-1 — it was disturbed.", after: -500 }],
  },
];

const GENERAL_PLAN = [
  {
    title: "Insurance renewal — Contractor's All Risk",
    type: "reminder", start: [12, "00:00"], allDay: true, priority: "high", status: "scheduled", visibility: "participants",
    description: "CAR policy expires at the end of the month. Collect three quotations and get approval.",
    members: { assignee: ["fin"], participant: ["pm"] }, responses: { fin: "acknowledged" },
    log: [{ by: "fin", kind: "comment", body: "Two quotations received so far (Jubilee, Britam). Waiting for the third.", after: -2000 }],
  },
  {
    title: "Month-end finance close",
    type: "task", start: [26, "09:00"], due: [27, "17:00"], priority: "normal", status: "scheduled", visibility: "team", audience: "all",
    description: "Reconcile site funds, supplier invoices and technician payments for all projects. Flag any unauthorised spending.",
    members: { assignee: ["fin"] },
    log: [],
  },
];

async function pickPeople() {
  const byEmail = async (emails, fallbackName) => {
    for (const e of emails) {
      const u = await User.findOne({ where: { email: e, isActive: true } });
      if (u) return u;
    }
    const [first, last] = fallbackName.split(" ");
    return User.findOne({ where: { firstName: first, lastName: last, isActive: true } });
  };
  const people = {
    pm: await byEmail(["admin@ram.co.tz"], "Ali Mohamed"),
    site: await byEmail(["hassan@ram.co.tz", "hassan@farida.co.tz"], "Hassan Juma"),
    mep: await byEmail(["salim@ram.co.tz", "salim@farida.co.tz"], "Salim Ali"),
    qs: await byEmail(["msaid@ram.co.tz", "msaid@farida.co.tz"], "Mohamed Said"),
    fin: await byEmail(["fatma@ram.co.tz", "fatma@farida.co.tz"], "Fatma Salum"),
  };
  // Kama mtu hayupo, tumia watumiaji wengine walio hai
  const all = await User.findAll({ where: { isActive: true }, order: [["createdAt", "ASC"]] });
  if (!all.length) throw new Error("No active users — create users first");
  let i = 0;
  for (const k of Object.keys(people)) if (!people[k]) people[k] = all[i++ % all.length];
  return people;
}

async function makeUpload(kind, logId, eventId, projectId, uploaderId, created, t) {
  const docs = {
    minutes: { name: "Site-meeting-minutes.pdf", title: "Minutes — Weekly site coordination meeting", lines: ["1. Pump booked for Friday (PM)", "2. MEP sleeves before pour (Salim)", "3. Toolbox talk: working at height (Hassan)", "4. Next meeting: next Monday 08:00"], category: "Minutes" },
    checklist: { name: "Slab-inspection-checklist.pdf", title: "Slab pour inspection checklist — Block B", lines: ["Rebar spacing: 148-152 mm at 6 points  [OK]", "Cover blocks: 25 mm  [OK]", "MEP sleeves: confirmed by Salim  [OK]", "Formwork levels: within +/- 5 mm  [OK]", "Result: POUR APPROVED"], category: "Evidence / photo" },
  }[kind];
  if (!fs.existsSync(ATTACHMENTS_DIR)) fs.mkdirSync(ATTACHMENTS_DIR, { recursive: true });
  const buf = tinyPdf(docs.title, docs.lines);
  const stored = `${Date.now()}-seed-${Math.round(Math.random() * 1e9)}.pdf`;
  fs.writeFileSync(path.join(ATTACHMENTS_DIR, stored), buf);
  created.files.push(stored);
  await Attachment.create(
    { projectId, entityType: "event_log", entityId: logId, fileName: docs.name, storedName: stored, mimeType: "application/pdf", fileSize: buf.length, category: docs.category, uploadedById: uploaderId },
    { transaction: t },
  );
}

/** Weka createdAt ya entry (ili timeline ionekane halisi) */
async function stamp(table, id, date, t) {
  await sequelize.query(`UPDATE \`${table}\` SET createdAt = ?, updatedAt = ? WHERE id = ?`, { replacements: [date, date, id], transaction: t });
}

async function seedEvent(plan, project, people, ctx, t) {
  const exists = await Event.findOne({ where: { title: plan.title, projectId: project ? project.id : null }, transaction: t });
  if (exists) {
    ctx.skipped++;
    return;
  }
  const start = at(...plan.start);
  const organiser = people.pm;
  const e = await Event.create(
    {
      projectId: project ? project.id : null,
      title: plan.title,
      type: plan.type,
      description: plan.description || null,
      location: plan.location || null,
      startAt: plan.allDay ? at(plan.start[0], "00:00") : start,
      endAt: plan.end ? at(...plan.end) : plan.allDay ? at(plan.start[0], "23:59") : null,
      allDay: !!plan.allDay,
      dueAt: plan.due ? at(...plan.due) : null,
      priority: plan.priority || "normal",
      status: plan.status || "scheduled",
      visibility: plan.visibility || "team",
      audience: plan.visibility === "team" ? plan.audience || "all" : "all",
      createdById: organiser.id,
      completedAt: plan.status === "completed" ? minutesAfter(start, 120) : null,
    },
    { transaction: t },
  );
  const createdAt = minutesAfter(start, -60 * 24 * 3); // iliundwa siku 3 kabla
  await stamp("events", e.id, createdAt, t);

  // Watu kwa nafasi zao (nafasi kubwa inashinda)
  const roles = new Map();
  for (const role of ["viewer", "participant", "assignee"]) {
    for (const key of plan.members?.[role] || []) {
      const u = people[key];
      if (u && u.id !== organiser.id) roles.set(u.id, role);
    }
  }
  for (const [userId, role] of roles) {
    const key = Object.keys(people).find((k) => people[k].id === userId);
    const status = role === "assignee" ? plan.responses?.[key] || "pending" : "pending";
    await EventAssignee.create({ eventId: e.id, userId, role, status, respondedAt: status !== "pending" ? minutesAfter(createdAt, 90) : null }, { transaction: t });
  }

  const sys = await EventLog.create({ eventId: e.id, userId: organiser.id, kind: "system", body: "created this event", meta: { action: "created", seed: true } }, { transaction: t });
  await stamp("event_logs", sys.id, createdAt, t);

  // Activity log
  let prevStatus = "scheduled";
  for (const entry of plan.log || []) {
    const by = people[entry.by] || organiser;
    const when = minutesAfter(start, entry.after || 0);
    const meta = entry.kind === "status" ? { from: prevStatus === entry.to ? "in_progress" : prevStatus, to: entry.to } : null;
    if (entry.kind === "status") prevStatus = entry.to;
    if (entry.kind === "action" && prevStatus === "scheduled") prevStatus = "in_progress";
    const log = await EventLog.create({ eventId: e.id, userId: by.id, kind: entry.kind, body: entry.body || null, meta }, { transaction: t });
    await stamp("event_logs", log.id, when, t);
    ctx.logs++;

    if (entry.upload) {
      await makeUpload(entry.upload, log.id, e.id, project?.id || null, by.id, ctx.created, t);
      ctx.uploads++;
    }
    if (entry.refs && ctx.refAttachments.length) {
      for (const a of ctx.refAttachments.slice(0, entry.refs)) {
        await EventAttachmentRef.create({ eventId: e.id, logId: log.id, attachmentId: a.id, createdById: by.id }, { transaction: t });
        ctx.refs++;
      }
    }
    for (const r of entry.replies || []) {
      const ru = people[r.by] || organiser;
      const reply = await EventLog.create({ eventId: e.id, userId: ru.id, kind: "comment", parentId: log.id, body: r.body }, { transaction: t });
      await stamp("event_logs", reply.id, minutesAfter(start, r.after || 0), t);
      ctx.logs++;
    }
  }
  ctx.events++;
  ctx.log(`   ✓ ${plan.title} (${plan.status}${plan.visibility === "participants" ? ", participants only" : plan.audience === "selected" ? ", selected team" : ""})`);
}

/**
 * Notifications za mfano (kengele ya juu) kwa events za seed ambazo bado hazina:
 *  • kila mshiriki: "assigned to you" / "You were invited" / "Shared with you"
 *  • mwandaaji: maoni, majibu na hatua za watu wengine
 * Za zamani (zaidi ya siku 2) zinawekwa kama zimesomwa.
 */
async function ensureNotifications(projects, people, ctx) {
  const titles = [...MAIN_PLAN, ...SECOND_PLAN, ...GENERAL_PLAN].map((p) => p.title);
  const events = await Event.findAll({
    where: { title: titles, [Op.or]: [{ projectId: projects.map((p) => p.id) }, { projectId: null }] },
    include: [{ model: EventAssignee, as: "assignees" }],
  });
  const name = (u) => (u ? `${u.firstName} ${u.lastName}` : "Someone");
  const users = Object.fromEntries((await User.findAll({ attributes: ["id", "firstName", "lastName"] })).map((u) => [u.id, u]));
  const twoDaysAgo = Date.now() - 2 * 86400000;
  let n = 0;
  for (const e of events) {
    const has = await Notification.count({ where: { entityType: "event", entityId: e.id } });
    if (has) continue;
    const link = `/events?event=${e.id}`;
    const by = users[e.createdById];
    const kind = e.type.replace("_", " ");
    const when = new Date(e.startAt).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    const rows = [];
    for (const a of e.assignees) {
      const title =
        a.role === "assignee" ? `New ${kind} assigned to you: ${e.title}` : a.role === "participant" ? `You were invited: ${e.title}` : `Shared with you: ${e.title}`;
      const message =
        a.role === "assignee" ? `${name(by)} assigned you on ${when}` : a.role === "participant" ? `${name(by)} added you as a participant (${when})` : `${name(by)} shared this ${kind} with you (${when})`;
      rows.push({ userId: a.userId, title, message, at: new Date(new Date(e.createdAt).getTime() + 60000) });
    }
    // Shughuli za wengine kwenye event → mwandaaji
    const logs = await EventLog.findAll({ where: { eventId: e.id, kind: ["comment", "action"], userId: { [Op.ne]: e.createdById } } });
    for (const l of logs) {
      const what = l.parentId ? "replied to a comment" : l.kind === "action" ? "recorded an action taken" : "commented";
      rows.push({ userId: e.createdById, title: e.title, message: `${name(users[l.userId])} ${what}: ${String(l.body || "").slice(0, 140)}`, at: l.createdAt });
    }
    for (const r of rows) {
      if (!r.userId) continue;
      const at = new Date(Math.min(new Date(r.at).getTime(), Date.now() - 60000));
      const notif = await Notification.create({
        userId: r.userId, type: "event", entityType: "event", entityId: e.id, title: r.title.slice(0, 200), message: r.message, link,
        isRead: at.getTime() < twoDaysAgo, readAt: at.getTime() < twoDaysAgo ? at : null, createdById: e.createdById,
      });
      await sequelize.query("UPDATE `notifications` SET createdAt = ?, updatedAt = ? WHERE id = ?", { replacements: [at, at, notif.id] });
      n++;
    }
  }
  ctx.notifications = n;
  if (n) ctx.log(`🔔 ${n} notification(s) created for seeded events`);
}

async function resetSeeded(projects, ctx) {
  const titles = [...MAIN_PLAN, ...SECOND_PLAN, ...GENERAL_PLAN].map((p) => p.title);
  const events = await Event.findAll({
    where: { title: titles, [Op.or]: [{ projectId: projects.map((p) => p.id) }, { projectId: null }] },
  });
  if (!events.length) return;
  const ids = events.map((e) => e.id);
  const logs = await EventLog.findAll({ where: { eventId: ids }, attributes: ["id"] });
  const atts = await Attachment.findAll({ where: { [Op.or]: [{ entityType: "event", entityId: ids }, ...(logs.length ? [{ entityType: "event_log", entityId: logs.map((l) => l.id) }] : [])] } });
  await sequelize.transaction(async (t) => {
    await Notification.destroy({ where: { entityType: "event", entityId: ids }, transaction: t });
    await EventAttachmentRef.destroy({ where: { eventId: ids }, transaction: t });
    await Attachment.destroy({ where: { id: atts.map((a) => a.id) }, transaction: t });
    await EventLog.destroy({ where: { eventId: ids }, transaction: t });
    await EventAssignee.destroy({ where: { eventId: ids }, transaction: t });
    await Event.destroy({ where: { id: ids }, transaction: t });
  });
  for (const a of atts) fs.promises.unlink(path.join(ATTACHMENTS_DIR, path.basename(a.storedName))).catch(() => {});
  ctx.log(`🧹 Removed ${events.length} seeded event(s) and ${atts.length} file(s)`);
}

(async () => {
  const dryRun = flag("dry-run");
  const ctx = { events: 0, logs: 0, uploads: 0, refs: 0, skipped: 0, created: { files: [] }, refAttachments: [], log: (m) => console.log(m) };
  try {
    await sequelize.authenticate();
    await safeSync(sequelize);
    const qi = sequelize.getQueryInterface();
    const [ev, ea] = await Promise.all([qi.describeTable("events"), qi.describeTable("event_assignees")]);
    if (!ev.audience || !ea.role) {
      throw new Error("Events tables are missing new columns — start the backend once (it updates the schema), then run this seeder again.");
    }

    const people = await pickPeople();
    console.log(`👥 Organiser: ${people.pm.firstName} ${people.pm.lastName} · site: ${people.site.firstName} · MEP/store: ${people.mep.firstName} · QS: ${people.qs.firstName} · finance: ${people.fin.firstName}`);

    const code = arg("project", "ZAE-2026-001");
    const main = await Project.findOne({ where: { [Op.or]: [{ projectCode: code }, { id: code }] } });
    if (!main) throw new Error(`Project "${code}" not found`);
    const second = await Project.findOne({ where: { id: { [Op.ne]: main.id } }, order: [["createdAt", "ASC"]] });

    if (flag("reset")) await resetSeeded([main, second].filter(Boolean), ctx);

    // Kiambatisho kilichopo kwenye project (kwa mfano wa "link existing")
    ctx.refAttachments = await Attachment.findAll({
      where: { projectId: main.id, entityType: { [Op.notIn]: ["event", "event_log"] } },
      order: [["createdAt", "DESC"]],
      limit: 1,
    });

    const t = await sequelize.transaction();
    try {
      console.log(`📅 ${main.projectCode} — ${main.name}`);
      for (const p of MAIN_PLAN) await seedEvent(p, main, people, ctx, t);
      if (second) {
        console.log(`📅 ${second.projectCode} — ${second.name}`);
        for (const p of SECOND_PLAN) await seedEvent(p, second, people, ctx, t);
      }
      console.log("📅 General (no project)");
      for (const p of GENERAL_PLAN) await seedEvent(p, null, people, ctx, t);

      if (dryRun) {
        await t.rollback();
        for (const f of ctx.created.files) fs.promises.unlink(path.join(ATTACHMENTS_DIR, f)).catch(() => {});
        console.log("🧪 Dry run — rolled back");
      } else {
        await t.commit();
        await ensureNotifications([main, second].filter(Boolean), people, ctx);
      }
    } catch (e) {
      await t.rollback();
      for (const f of ctx.created.files) fs.promises.unlink(path.join(ATTACHMENTS_DIR, f)).catch(() => {});
      throw e;
    }

    console.log(
      `\n✅ Events: ${ctx.events} created, ${ctx.skipped} already existed · ${ctx.logs} log entries · ${ctx.uploads} uploaded PDF(s) · ${ctx.refs} linked existing file(s)` +
        (ctx.refAttachments.length ? "" : "\n   (no existing attachment found in the project to link — upload one on an IPC/invoice to see linked files)"),
    );
    process.exit(0);
  } catch (err) {
    console.error("❌ Event seeder failed:", err.message);
    process.exit(1);
  }
})();
