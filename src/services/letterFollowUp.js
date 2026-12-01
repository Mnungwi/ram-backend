// ══════════════════════════════════════════════════════════════
// Urgent-letter follow-up
//
// An urgent letter can carry a due date (e.g. "IPC must be paid / replied
// to by 15 Oct"). Once that date has passed and nobody has recorded the
// action taken (POST /letters/:id/action-taken), this job:
//   1. notifies everyone involved with the letter (author, sender, signer,
//      person it was forwarded to, who sent it, the project manager);
//   2. puts an urgent "Follow up" deadline event on the calendar, assigned to
//      those people (created once, then reused);
//   3. repeats the reminder every REMIND_EVERY_DAYS until action is recorded,
//      logging each reminder on the event.
// Runs shortly after the server starts and then every hour.
// ══════════════════════════════════════════════════════════════

const { Op } = require("sequelize");

const REMIND_EVERY_DAYS = 3;
const RUN_EVERY_MS = 60 * 60 * 1000;

const ymd = (d) => {
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
};
const fmtDate = (d) => new Date(d + (String(d).length === 10 ? "T00:00:00" : "")).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

async function recipientsFor(letter) {
  const { Project, User } = require("../models/index");
  const ids = new Set(
    [letter.createdById, letter.senderId, letter.approvedById, letter.forwardedToId, letter.forwardedById, letter.sentById].filter(Boolean),
  );
  if (letter.projectId) {
    const p = await Project.findByPk(letter.projectId, { attributes: ["id", "projectManagerId"] }).catch(() => null);
    if (p?.projectManagerId) ids.add(p.projectManagerId);
  }
  if (!ids.size) return [];
  // only real, active users
  const users = await User.findAll({ where: { id: [...ids], isActive: true }, attributes: ["id"] });
  return users.map((u) => u.id);
}

async function ensureEvent(letter, people, daysOver) {
  const { Event, EventAssignee, EventLog } = require("../models/index");
  let event = letter.followUpEventId ? await Event.findByPk(letter.followUpEventId) : null;
  const ref = letter.letterNo || "letter";
  if (!event) {
    const start = new Date(`${letter.dueDate}T08:00:00`);
    const description =
      `Urgent letter ${ref} — "${letter.subject}" — was due on ${fmtDate(letter.dueDate)} and no action has been recorded yet.\n\n` +
      `Follow up now: confirm the response / payment (e.g. IPC paid, reply received) and record it on the letter with ` +
      `"Mark action taken". This reminder repeats every ${REMIND_EVERY_DAYS} days until then.`;
    event = await Event.create({
      projectId: letter.projectId || null,
      title: `Follow up: ${ref} — ${letter.subject}`.slice(0, 200),
      type: "deadline",
      description,
      startAt: start,
      allDay: true,
      dueAt: new Date(`${letter.dueDate}T23:59:00`),
      priority: "urgent",
      status: "in_progress",
      visibility: "participants",
      audience: "all",
      color: "#dc2626",
      createdById: letter.createdById || people[0] || null,
    });
    if (people.length) {
      await EventAssignee.bulkCreate(people.map((userId) => ({ eventId: event.id, userId, role: "assignee" })), { ignoreDuplicates: true });
    }
    await EventLog.create({
      eventId: event.id,
      userId: null,
      kind: "system",
      body: `Created automatically — urgent letter ${ref} passed its due date (${fmtDate(letter.dueDate)}) with no action recorded.`,
      meta: { letterId: letter.id },
    });
  } else {
    if (event.status === "completed" || event.status === "cancelled") await event.update({ status: "in_progress", completedAt: null });
    await EventLog.create({
      eventId: event.id,
      userId: null,
      kind: "system",
      body: `Reminder ${letter.followUpAlertCount + 1}: still no action on letter ${ref} — ${daysOver} day(s) past the due date.`,
      meta: { letterId: letter.id },
    });
  }
  return event;
}

/** One pass over all overdue urgent letters. Returns how many were alerted. */
async function runLetterFollowUps() {
  const { OfficialLetter } = require("../models/letter.model");
  const { createNotification } = require("../utils/notify");
  const today = ymd(new Date());
  const remindBefore = new Date(Date.now() - REMIND_EVERY_DAYS * 86400000);

  const letters = await OfficialLetter.findAll({
    where: {
      priority: "urgent",
      followUpStatus: "pending",
      dueDate: { [Op.ne]: null, [Op.lte]: today },
      status: { [Op.ne]: "Archived" },
      [Op.or]: [{ followUpAlertedAt: null }, { followUpAlertedAt: { [Op.lte]: remindBefore } }],
    },
  });

  let alerted = 0;
  for (const letter of letters) {
    try {
      const people = await recipientsFor(letter);
      const daysOver = Math.max(0, Math.round((new Date(today) - new Date(letter.dueDate)) / 86400000));
      const event = await ensureEvent(letter, people, daysOver);
      const ref = letter.letterNo || "Letter";
      const first = !letter.followUpAlertedAt;
      for (const userId of people) {
        await createNotification({
          userId,
          type: "letter_followup",
          title: first ? `Urgent letter due — follow up: ${ref}` : `Still no action on urgent letter ${ref}`,
          message:
            `"${letter.subject}" was due ${fmtDate(letter.dueDate)}` +
            (daysOver ? ` (${daysOver} day${daysOver === 1 ? "" : "s"} ago)` : " (today)") +
            ` and no action has been recorded. Follow up and mark the action taken.`,
          link: `/letters/${letter.id}`,
          entityType: "letter",
          entityId: letter.id,
        });
      }
      await letter.update({
        followUpEventId: event.id,
        followUpAlertedAt: new Date(),
        followUpAlertCount: (letter.followUpAlertCount || 0) + 1,
      });
      alerted++;
    } catch (e) {
      console.error(`letterFollowUp: ${letter.letterNo || letter.id} failed —`, e.message);
    }
  }
  if (alerted) console.log(`📮 letter follow-up: alerted ${alerted} overdue urgent letter(s)`);
  return alerted;
}

/** Action recorded on the letter → complete its follow-up event */
async function closeFollowUpEvent(letter, userId, note) {
  if (!letter.followUpEventId) return;
  try {
    const { Event, EventLog } = require("../models/index");
    const event = await Event.findByPk(letter.followUpEventId);
    if (!event) return;
    await EventLog.create({ eventId: event.id, userId, kind: "action", body: `Action taken on letter ${letter.letterNo || ""}: ${note}` });
    if (event.status !== "completed") {
      await event.update({ status: "completed", completedAt: new Date() });
      await EventLog.create({ eventId: event.id, userId, kind: "status", body: null, meta: { from: event.previous("status") || "in_progress", to: "completed" } });
    }
  } catch (e) {
    console.error("letterFollowUp: closing event failed —", e.message);
  }
}

let timer = null;
function startLetterFollowUpJob() {
  if (timer || process.env.LETTER_FOLLOWUP_JOB === "false") return;
  const run = () => runLetterFollowUps().catch((e) => console.error("letterFollowUp:", e.message));
  setTimeout(run, 30_000).unref?.();
  timer = setInterval(run, RUN_EVERY_MS);
  timer.unref?.();
}

module.exports = { runLetterFollowUps, startLetterFollowUpJob, closeFollowUpEvent, REMIND_EVERY_DAYS };
