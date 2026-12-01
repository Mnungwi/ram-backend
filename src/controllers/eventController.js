const { Op } = require("sequelize");
const {
  sequelize,
  Event,
  EventAssignee,
  EventLog,
  EventAttachmentRef,
  Attachment,
  User,
  Project,
  Notification,
} = require("../models/index");
const { EVENT_TYPES, EVENT_PRIORITIES, EVENT_STATUS, EVENT_VISIBILITY, EVENT_AUDIENCE } = require("../models/event.model");
const { TeamMember, ProjectStorekeeper } = require("../models/index");
const { permCache, canViewEvent, canManageEvent, canActOnEvent, isParticipant } = require("../utils/eventAccess");
const { resolveUserPermissions } = require("../utils/permissionResolver");
const { createNotification } = require("../utils/notify");
const { successResponse, errorResponse } = require("../utils/response");
const fs = require("fs");
const path = require("path");
const { ATTACHMENTS_DIR } = require("../config/uploadPaths");

/** Futa faili za attachments kwenye disk (baada ya kufuta rekodi zake) */
const unlinkFiles = (atts) => {
  for (const a of atts) fs.promises.unlink(path.join(ATTACHMENTS_DIR, path.basename(a.storedName))).catch(() => {});
};

// ============================================================================
// EVENTS & ACTIVITY LOG — kalenda, maelekezo, maoni (+ majibu), hatua
// zilizochukuliwa na viambatisho (vipya au vilivyopo tayari kwenye mfumo).
// ============================================================================

const USER_ATTRS = ["id", "firstName", "lastName", "email", "avatar"];
const ATT_ATTRS = ["id", "fileName", "mimeType", "fileSize", "category", "description", "entityType", "entityId", "projectId", "createdAt"];

const EVENT_INCLUDE = [
  { model: User, as: "createdBy", attributes: USER_ATTRS },
  { model: Project, as: "project", attributes: ["id", "name", "projectCode"] },
  { model: EventAssignee, as: "assignees", include: [{ model: User, as: "user", attributes: USER_ATTRS }] },
];

const s = (v, n) => (v === undefined || v === null ? null : String(v).trim().slice(0, n) || null);
const toDate = (v) => {
  if (!v) return null;
  const d = new Date(v);
  return isNaN(d.getTime()) ? undefined : d;
};
const userName = (u) => (u ? `${u.firstName || ""} ${u.lastName || ""}`.trim() : "Someone");
const eventLink = (e) => `/events?event=${e.id}`;

async function loadEvent(id) {
  return Event.findByPk(id, { include: EVENT_INCLUDE });
}

/** Thibitisha na safisha data ya event (create/update). Inarudisha { error } au { data } */
async function validateEvent(body, existing, userId) {
  const data = {};
  const has = (k) => body[k] !== undefined;

  if (!existing || has("title")) {
    data.title = s(body.title, 200);
    if (!data.title) return { error: "Title is required" };
  }
  if (has("type")) {
    if (!EVENT_TYPES.includes(body.type)) return { error: "Invalid event type" };
    data.type = body.type;
  }
  if (has("priority")) {
    if (!EVENT_PRIORITIES.includes(body.priority)) return { error: "Invalid priority" };
    data.priority = body.priority;
  }
  if (has("visibility")) {
    if (!EVENT_VISIBILITY.includes(body.visibility)) return { error: "Invalid visibility" };
    data.visibility = body.visibility;
  }
  if (has("audience")) {
    if (!EVENT_AUDIENCE.includes(body.audience)) return { error: "Invalid audience" };
    data.audience = body.audience;
  }
  if (has("description")) data.description = body.description ? String(body.description).slice(0, 20000) : null;
  if (has("location")) data.location = s(body.location, 200);
  if (has("color")) data.color = /^#[0-9a-f]{3,8}$/i.test(String(body.color || "")) ? body.color : null;
  if (has("allDay")) data.allDay = !!body.allDay;

  for (const k of ["startAt", "endAt", "dueAt"]) {
    if (!has(k)) continue;
    const d = toDate(body[k]);
    if (d === undefined) return { error: `Invalid ${k}` };
    data[k] = d;
  }
  if (!existing && !data.startAt) return { error: "Start date is required" };
  const start = data.startAt || existing?.startAt;
  const end = data.endAt !== undefined ? data.endAt : existing?.endAt;
  if (start && end && end < start) return { error: "End time cannot be before the start time" };

  if (has("projectId")) {
    const pid = body.projectId || null;
    if (pid) {
      const project = await Project.findByPk(pid, { attributes: ["id"] });
      if (!project) return { error: "Project not found" };
      const perms = await resolveUserPermissions(userId, pid);
      if (!perms.has("project:view")) return { error: "You do not have access to that project", status: 403 };
    }
    data.projectId = pid;
  }
  return { data };
}

async function cleanAssigneeIds(raw) {
  const ids = [...new Set((Array.isArray(raw) ? raw : []).filter(Boolean).map(String))].slice(0, 100);
  if (!ids.length) return [];
  const users = await User.findAll({ where: { id: ids, isActive: true }, attributes: ["id"] });
  return users.map((u) => u.id);
}

/**
 * Watu wa event kwa nafasi zao: assignees (wamepewa kazi), participants (washiriki —
 * "Participants only"), viewers (wanatimu waliochaguliwa — "Project team" + "selected").
 * Mtu akiwa kwenye orodha zaidi ya moja, nafasi kubwa inashinda: assignee > participant > viewer.
 * Inarudisha Map(userId → role) au null kama hakuna orodha iliyotumwa.
 */
async function buildMembers(body, visibility, audience, current) {
  const sent = ["assigneeIds", "participantIds", "viewerIds"].some((k) => body[k] !== undefined);
  if (!sent && !current) return new Map();
  const keep = (role) => (current || []).filter((m) => m.role === role).map((m) => m.userId);
  const assignees = body.assigneeIds !== undefined ? await cleanAssigneeIds(body.assigneeIds) : keep("assignee");
  let participants = body.participantIds !== undefined ? await cleanAssigneeIds(body.participantIds) : keep("participant");
  let viewers = body.viewerIds !== undefined ? await cleanAssigneeIds(body.viewerIds) : keep("viewer");
  // Orodha isiyohusika na visibility ya sasa inaondolewa
  if (visibility !== "participants") participants = [];
  if (!(visibility === "team" && audience === "selected")) viewers = [];
  const map = new Map();
  for (const id of viewers) map.set(id, "viewer");
  for (const id of participants) map.set(id, "participant");
  for (const id of assignees) map.set(id, "assignee");
  return map;
}

/** Hifadhi watu wa event (diff dhidi ya waliopo). Inarudisha { added: [{userId, role}] } */
async function saveMembers(eventId, map, t) {
  const existing = await EventAssignee.findAll({ where: { eventId }, transaction: t });
  const added = [];
  for (const row of existing) {
    if (!map.has(row.userId)) await row.destroy({ transaction: t });
    else if (row.role !== map.get(row.userId)) {
      const role = map.get(row.userId);
      await row.update({ role, status: role === "assignee" ? row.status : "pending" }, { transaction: t });
      if (role === "assignee") added.push({ userId: row.userId, role });
    }
  }
  const have = new Set(existing.map((r) => r.userId));
  const fresh = [...map.entries()].filter(([id]) => !have.has(id)).map(([userId, role]) => ({ eventId, userId, role }));
  if (fresh.length) await EventAssignee.bulkCreate(fresh, { transaction: t });
  return { added: [...added, ...fresh.map((f) => ({ userId: f.userId, role: f.role }))] };
}

/** "Thu 8 Oct, 09:00" (au tarehe tu kwa event ya siku nzima) */
function fmtWhen(event) {
  const d = new Date(event.startAt);
  return event.allDay
    ? d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })
    : d.toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** Notifications kwa watu walioongezwa kwenye event, kulingana na nafasi zao */
async function notifyAdded(added, event, byUser, actorId) {
  const when = fmtWhen(event);
  const due = event.dueAt ? ` — due ${new Date(event.dueAt).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}` : "";
  const kind = event.type.replace("_", " ");
  for (const { userId, role } of added) {
    if (userId === actorId) continue;
    const title =
      role === "assignee" ? `New ${kind} assigned to you: ${event.title}`
      : role === "participant" ? `You were invited: ${event.title}`
      : `Shared with you: ${event.title}`;
    const message =
      role === "assignee" ? `${userName(byUser)} assigned you — ${when}${due}`
      : role === "participant" ? `${userName(byUser)} added you as a participant (${when})`
      : `${userName(byUser)} shared this ${kind} with you (${when})`;
    await createNotification({ userId, type: "event", entityType: "event", entityId: event.id, title, message, link: eventLink(event), createdById: actorId });
  }
}

async function addLog(eventId, userId, kind, body, meta, t) {
  return EventLog.create({ eventId, userId, kind, body: body || null, meta: meta || null }, t ? { transaction: t } : undefined);
}

async function notifyMany(userIds, payload, exceptUserId) {
  const ids = [...new Set(userIds)].filter((id) => id && id !== exceptUserId);
  await Promise.all(ids.map((userId) => createNotification({ ...payload, userId, type: "event", entityType: "event" })));
}

/**
 * Event mpya ya "Project team → Whole team": wajulishe wanatimu wote (TeamMember +
 * storekeepers wa project), au watumiaji wote kama ni event ya jumla. Washiriki
 * waliokwisha kupata notification yao (assignee/participant/viewer) hawarudiwi.
 */
async function notifyAudience(event, actorId, alreadyNotified = []) {
  try {
    if (event.visibility !== "team" || event.audience !== "all") return;
    let ids = [];
    if (event.projectId) {
      const [members, storekeepers] = await Promise.all([
        TeamMember.findAll({ where: { projectId: event.projectId, isActive: true }, attributes: ["userId"] }),
        ProjectStorekeeper.findAll({ where: { projectId: event.projectId, isActive: true }, attributes: ["userId"] }),
      ]);
      ids = [...members, ...storekeepers].map((m) => m.userId);
    } else {
      ids = (await User.findAll({ where: { isActive: true }, attributes: ["id"] })).map((u) => u.id);
    }
    const skip = new Set([actorId, ...alreadyNotified]);
    const recipients = [...new Set(ids)].filter((id) => !skip.has(id));
    if (!recipients.length) return;
    const by = event.createdBy || (await User.findByPk(actorId, { attributes: USER_ATTRS }));
    const when = fmtWhen(event);
    const where = event.location ? ` · ${event.location}` : "";
    const project = event.project ? ` (${event.project.projectCode || event.project.name})` : "";
    await Promise.all(
      recipients.map((userId) =>
        createNotification({
          userId,
          type: "event",
          entityType: "event",
          entityId: event.id,
          title: `New ${event.type.replace("_", " ")}: ${event.title}`,
          message: `${userName(by)} scheduled it for ${when}${where}${project}`,
          link: eventLink(event),
          createdById: actorId,
        }),
      ),
    );
  } catch (e) {
    console.error("event notifyAudience failed:", e.message);
  }
}

/** Washiriki wote (mwandaaji + assignees) — kwa notifications za maoni/hatua */
function participants(event) {
  // Viewers (walioshirikishwa kuona tu) hawapati kila notification ya maoni
  return [event.createdById, ...(event.assignees || []).filter((a) => a.role !== "viewer").map((a) => a.userId)];
}

// GET /events?from=&to=&projectId=&mine=1&status=&type=&search=
exports.list = async (req, res, next) => {
  try {
    const { from, to, projectId, status, type, search, mine, assignedTo } = req.query;
    const where = {};
    const f = toDate(from);
    const tt = toDate(to);
    if (f && tt) {
      where[Op.or] = [
        { startAt: { [Op.between]: [f, tt] } },
        { endAt: { [Op.between]: [f, tt] } },
        { [Op.and]: [{ startAt: { [Op.lte]: f } }, { endAt: { [Op.gte]: tt } }] },
        { dueAt: { [Op.between]: [f, tt] } },
      ];
    }
    if (projectId === "none") where.projectId = null;
    else if (projectId) where.projectId = projectId;
    if (status) where.status = String(status).split(",").filter((x) => EVENT_STATUS.includes(x));
    if (type) where.type = String(type).split(",").filter((x) => EVENT_TYPES.includes(x));
    if (search) {
      const q = `%${String(search).trim().slice(0, 100)}%`;
      where[Op.and] = [{ [Op.or]: [{ title: { [Op.like]: q } }, { description: { [Op.like]: q } }, { location: { [Op.like]: q } }] }];
    }

    const rows = await Event.findAll({ where, include: EVENT_INCLUDE, order: [["startAt", "ASC"]], limit: 1000 });

    const perms = permCache(req.userId);
    const events = [];
    for (const e of rows) {
      if (!(await canViewEvent(req.userId, e, perms))) continue;
      if (mine === "1" && !(await isParticipant(req.userId, e))) continue;
      if (assignedTo && !e.assignees.some((a) => a.userId === assignedTo && a.role === "assignee")) continue;
      events.push(e);
    }

    // Idadi ya maoni/hatua kwa kila event (kwa badges kwenye kalenda)
    const counts = {};
    if (events.length) {
      const c = await EventLog.findAll({
        where: { eventId: events.map((e) => e.id), kind: ["comment", "action"] },
        attributes: ["eventId", "kind", [sequelize.fn("COUNT", sequelize.col("id")), "n"]],
        group: ["eventId", "kind"],
        raw: true,
      });
      for (const r of c) {
        counts[r.eventId] = counts[r.eventId] || { comments: 0, actions: 0 };
        counts[r.eventId][r.kind === "comment" ? "comments" : "actions"] = +r.n;
      }
    }
    return successResponse(res, {
      events: events.map((e) => ({ ...e.toJSON(), counts: counts[e.id] || { comments: 0, actions: 0 } })),
    });
  } catch (err) {
    next(err);
  }
};

// GET /events/:id — event + activity log kamili (maoni yaliyopangwa na majibu, viambatisho)
exports.get = async (req, res, next) => {
  try {
    const event = await loadEvent(req.params.id);
    if (!event) return errorResponse(res, "Event not found", 404);
    const perms = permCache(req.userId);
    if (!(await canViewEvent(req.userId, event, perms))) return errorResponse(res, "Access denied", 403);

    const logs = await EventLog.findAll({
      where: { eventId: event.id },
      include: [
        { model: User, as: "user", attributes: USER_ATTRS },
        { model: EventAttachmentRef, as: "refs", include: [{ model: Attachment, as: "attachment", attributes: ATT_ATTRS }] },
      ],
      order: [["createdAt", "ASC"]],
    });
    const logIds = logs.map((l) => l.id);
    const uploads = await Attachment.findAll({
      where: {
        [Op.or]: [
          { entityType: "event", entityId: event.id },
          ...(logIds.length ? [{ entityType: "event_log", entityId: logIds }] : []),
        ],
      },
      attributes: ATT_ATTRS,
      include: [{ model: User, as: "uploadedBy", attributes: ["id", "firstName", "lastName"] }],
      order: [["createdAt", "ASC"]],
    });

    const byLog = {};
    for (const a of uploads.filter((u) => u.entityType === "event_log")) (byLog[a.entityId] = byLog[a.entityId] || []).push(a.toJSON());

    const items = logs.map((l) => {
      const j = l.toJSON();
      j.attachments = (byLog[l.id] || []).map((a) => ({ ...a, source: "new" }));
      j.references = (j.refs || [])
        .filter((r) => r.attachment)
        .map((r) => ({ ...r.attachment, refId: r.id, source: "reference" }));
      delete j.refs;
      j.replies = [];
      return j;
    });
    // Panga majibu chini ya maoni husika
    const map = Object.fromEntries(items.map((i) => [i.id, i]));
    const timeline = [];
    for (const i of items) {
      if (i.parentId && map[i.parentId]) map[i.parentId].replies.push(i);
      else timeline.push(i);
    }

    const me = req.userId;
    const myRow = event.assignees.find((a) => a.userId === me) || null;
    const myAssignment = myRow && myRow.role === "assignee" ? myRow : null;
    return successResponse(res, {
      event,
      timeline,
      attachments: uploads.filter((u) => u.entityType === "event"),
      access: {
        canManage: await canManageEvent(me, event, perms),
        canAct: await canActOnEvent(me, event, perms),
        isAssignee: !!myAssignment,
        myRole: myRow?.role || (event.createdById === me ? "organiser" : null),
        myStatus: myAssignment?.status || null,
      },
    });
  } catch (err) {
    next(err);
  }
};

// POST /events
exports.create = async (req, res, next) => {
  try {
    const v = await validateEvent(req.body || {}, null, req.userId);
    if (v.error) return errorResponse(res, v.error, v.status || 400);
    const members = await buildMembers(req.body, v.data.visibility || "team", v.data.audience || "all", null);
    if ((v.data.visibility === "team" && v.data.audience === "selected") && ![...members.values()].length) {
      return errorResponse(res, "Choose the team members who can see this event", 400);
    }

    let added = [];
    const event = await sequelize.transaction(async (t) => {
      const e = await Event.create({ ...v.data, createdById: req.userId, status: "scheduled" }, { transaction: t });
      added = (await saveMembers(e.id, members, t)).added;
      await addLog(e.id, req.userId, "system", "created this event", { action: "created" }, t);
      return e;
    });

    const full = await loadEvent(event.id);
    await notifyAdded(added, full, full.createdBy, req.userId);
    await notifyAudience(full, req.userId, added.map((a) => a.userId));
    return successResponse(res, { event: full }, "Event created", 201);
  } catch (err) {
    next(err);
  }
};

// PUT /events/:id
exports.update = async (req, res, next) => {
  try {
    const event = await loadEvent(req.params.id);
    if (!event) return errorResponse(res, "Event not found", 404);
    if (!(await canManageEvent(req.userId, event))) return errorResponse(res, "Only the organiser can edit this event", 403);

    const v = await validateEvent(req.body || {}, event, req.userId);
    if (v.error) return errorResponse(res, v.error, v.status || 400);

    const before = { startAt: event.startAt?.getTime(), dueAt: event.dueAt?.getTime() };
    const visibility = v.data.visibility || event.visibility;
    const audience = v.data.audience || event.audience;
    const members = await buildMembers(req.body, visibility, audience, event.assignees.map((a) => ({ userId: a.userId, role: a.role })));
    if (visibility === "team" && audience === "selected" && ![...members.values()].length) {
      return errorResponse(res, "Choose the team members who can see this event", 400);
    }
    let added = [];

    await sequelize.transaction(async (t) => {
      await event.update(v.data, { transaction: t });
      added = (await saveMembers(event.id, members, t)).added;
      const moved = (v.data.startAt && v.data.startAt.getTime() !== before.startAt) || (v.data.dueAt !== undefined && (v.data.dueAt?.getTime() || null) !== (before.dueAt || null));
      await addLog(event.id, req.userId, "system", moved ? "rescheduled this event" : "updated the event details", { action: moved ? "rescheduled" : "updated" }, t);
    });

    const full = await loadEvent(event.id);
    if (added.length) {
      const me = await User.findByPk(req.userId, { attributes: USER_ATTRS });
      await notifyAdded(added, full, me, req.userId);
    }
    return successResponse(res, { event: full }, "Event updated");
  } catch (err) {
    next(err);
  }
};

// DELETE /events/:id
exports.remove = async (req, res, next) => {
  try {
    const event = await loadEvent(req.params.id);
    if (!event) return errorResponse(res, "Event not found", 404);
    if (!(await canManageEvent(req.userId, event))) return errorResponse(res, "Only the organiser can delete this event", 403);
    const logs = await EventLog.findAll({ where: { eventId: event.id }, attributes: ["id"] });
    // Viambatisho vipya vya event/log vinafutwa (hook ya afterDestroy inafuta faili pia)
    const atts = await Attachment.findAll({
      where: { [Op.or]: [{ entityType: "event", entityId: event.id }, ...(logs.length ? [{ entityType: "event_log", entityId: logs.map((l) => l.id) }] : [])] },
    });
    await sequelize.transaction(async (t) => {
      await Notification.destroy({ where: { entityType: "event", entityId: event.id }, transaction: t });
      await EventAttachmentRef.destroy({ where: { eventId: event.id }, transaction: t });
      await EventLog.destroy({ where: { eventId: event.id }, transaction: t });
      await EventAssignee.destroy({ where: { eventId: event.id }, transaction: t });
      for (const a of atts) await a.destroy({ transaction: t });
      await event.destroy({ transaction: t });
    });
    unlinkFiles(atts);
    return successResponse(res, null, "Event deleted");
  } catch (err) {
    next(err);
  }
};

// PATCH /events/:id/status  { status, note }
exports.setStatus = async (req, res, next) => {
  try {
    const event = await loadEvent(req.params.id);
    if (!event) return errorResponse(res, "Event not found", 404);
    const { status, note } = req.body || {};
    if (!EVENT_STATUS.includes(status)) return errorResponse(res, "Invalid status", 400);
    if (!(await canActOnEvent(req.userId, event))) return errorResponse(res, "Access denied", 403);
    if (status === "cancelled" && !(await canManageEvent(req.userId, event))) return errorResponse(res, "Only the organiser can cancel this event", 403);
    if (status === event.status) return errorResponse(res, `Event is already ${status.replace("_", " ")}`, 400);

    const from = event.status;
    await event.update({ status, completedAt: status === "completed" ? new Date() : null });
    await addLog(event.id, req.userId, "status", note ? String(note).slice(0, 5000) : null, { from, to: status });
    const me = await User.findByPk(req.userId, { attributes: USER_ATTRS });
    await notifyMany(participants(event), {
      title: `${event.title}: ${status.replace("_", " ")}`,
      message: `${userName(me)} changed the status from ${from.replace("_", " ")} to ${status.replace("_", " ")}`,
      link: eventLink(event),
      entityId: event.id,
      createdById: req.userId,
    }, req.userId);
    return successResponse(res, { event: await loadEvent(event.id) }, "Status updated");
  } catch (err) {
    next(err);
  }
};

// POST /events/:id/respond  { status: acknowledged | done }  — assignee anajibu
exports.respond = async (req, res, next) => {
  try {
    const event = await loadEvent(req.params.id);
    if (!event) return errorResponse(res, "Event not found", 404);
    const mine = event.assignees.find((a) => a.userId === req.userId && a.role === "assignee");
    if (!mine) return errorResponse(res, "You are not assigned to this event", 403);
    const { status } = req.body || {};
    if (!["pending", "acknowledged", "done"].includes(status)) return errorResponse(res, "Invalid response", 400);
    await mine.update({ status, respondedAt: new Date() });
    const label = { pending: "marked as pending", acknowledged: "acknowledged the assignment", done: "marked their part as done" }[status];
    await addLog(event.id, req.userId, "system", label, { action: "respond", status });
    if (event.createdById && event.createdById !== req.userId) {
      const me = await User.findByPk(req.userId, { attributes: USER_ATTRS });
      await createNotification({ userId: event.createdById, type: "event", entityType: "event", entityId: event.id, title: `${event.title}`, message: `${userName(me)} ${label}`, link: eventLink(event), createdById: req.userId });
    }
    return successResponse(res, { event: await loadEvent(event.id) }, "Response saved");
  } catch (err) {
    next(err);
  }
};

/** Thibitisha viambatisho vilivyopo vinavyorejelewa (mtumiaji lazima aweze kuviona) */
async function validateRefs(req, ids) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).filter(Boolean))].slice(0, 20);
  if (!list.length) return { ids: [] };
  const { canViewAttachment } = require("./attachmentController");
  const rows = await Attachment.findAll({ where: { id: list } });
  if (rows.length !== list.length) return { error: "One of the referenced attachments no longer exists" };
  for (const a of rows) {
    if (!(await canViewAttachment(req, a))) return { error: `You cannot reference "${a.fileName}"` };
  }
  return { ids: rows.map((r) => r.id) };
}

// POST /events/:id/logs  { kind, body, parentId?, attachmentIds? }
exports.addLog = async (req, res, next) => {
  try {
    const event = await loadEvent(req.params.id);
    if (!event) return errorResponse(res, "Event not found", 404);
    const perms = permCache(req.userId);
    if (!(await canViewEvent(req.userId, event, perms))) return errorResponse(res, "Access denied", 403);

    let { kind, body, parentId, attachmentIds } = req.body || {};
    kind = kind || "comment";
    if (!["comment", "instruction", "action"].includes(kind)) return errorResponse(res, "Invalid entry type", 400);
    body = String(body || "").trim();
    const hasFiles = req.body?.hasFiles === true;
    if (!body && !(attachmentIds || []).length && !hasFiles) return errorResponse(res, "Write something first", 400);
    if (body.length > 20000) return errorResponse(res, "Text is too long", 400);

    if (kind === "instruction" && !(await canManageEvent(req.userId, event, perms))) {
      return errorResponse(res, "Only the organiser can add instructions", 403);
    }
    if (kind === "action" && !(await canActOnEvent(req.userId, event, perms))) {
      return errorResponse(res, "Only the organiser or assignees can record actions taken", 403);
    }

    let parent = null;
    if (parentId) {
      parent = await EventLog.findOne({ where: { id: parentId, eventId: event.id } });
      if (!parent) return errorResponse(res, "The comment you are replying to was not found", 404);
      if (parent.parentId) parent = await EventLog.findByPk(parent.parentId); // jibu la jibu → chini ya maoni ya juu
      kind = "comment";
    }

    const refs = await validateRefs(req, attachmentIds);
    if (refs.error) return errorResponse(res, refs.error, 400);

    const log = await sequelize.transaction(async (t) => {
      const l = await EventLog.create({ eventId: event.id, userId: req.userId, kind, body: body || null, parentId: parent?.id || null }, { transaction: t });
      if (refs.ids.length) {
        await EventAttachmentRef.bulkCreate(refs.ids.map((attachmentId) => ({ eventId: event.id, logId: l.id, attachmentId, createdById: req.userId })), { transaction: t });
      }
      return l;
    });

    if (kind === "action" && event.status === "scheduled") await event.update({ status: "in_progress" });

    const me = await User.findByPk(req.userId, { attributes: USER_ATTRS });
    const recipients = parent ? [...participants(event), parent.userId] : participants(event);
    const what = parent ? "replied to a comment" : { comment: "commented", instruction: "added an instruction", action: "recorded an action taken" }[kind];
    await notifyMany(recipients, {
      title: `${event.title}`,
      message: `${userName(me)} ${what}${body ? `: ${body.replace(/<[^>]+>/g, " ").slice(0, 140)}` : ""}`,
      link: eventLink(event),
      entityId: event.id,
      createdById: req.userId,
    }, req.userId);

    const full = await EventLog.findByPk(log.id, { include: [{ model: User, as: "user", attributes: USER_ATTRS }] });
    return successResponse(res, { log: full }, "Saved", 201);
  } catch (err) {
    next(err);
  }
};

// PUT /events/:id/logs/:logId  { body }
exports.updateLog = async (req, res, next) => {
  try {
    const log = await EventLog.findOne({ where: { id: req.params.logId, eventId: req.params.id } });
    if (!log) return errorResponse(res, "Entry not found", 404);
    if (log.userId !== req.userId || ["system", "status"].includes(log.kind)) return errorResponse(res, "You can only edit your own entries", 403);
    const body = String(req.body?.body || "").trim();
    if (!body) return errorResponse(res, "Text cannot be empty", 400);
    await log.update({ body: body.slice(0, 20000), editedAt: new Date() });
    return successResponse(res, { log }, "Updated");
  } catch (err) {
    next(err);
  }
};

// DELETE /events/:id/logs/:logId
exports.deleteLog = async (req, res, next) => {
  try {
    const event = await loadEvent(req.params.id);
    if (!event) return errorResponse(res, "Event not found", 404);
    const log = await EventLog.findOne({ where: { id: req.params.logId, eventId: event.id } });
    if (!log) return errorResponse(res, "Entry not found", 404);
    if (["system", "status"].includes(log.kind)) return errorResponse(res, "History entries cannot be deleted", 400);
    if (log.userId !== req.userId && !(await canManageEvent(req.userId, event))) return errorResponse(res, "Access denied", 403);

    const ids = [log.id, ...(await EventLog.findAll({ where: { parentId: log.id }, attributes: ["id"] })).map((r) => r.id)];
    const atts = await Attachment.findAll({ where: { entityType: "event_log", entityId: ids } });
    await sequelize.transaction(async (t) => {
      await EventAttachmentRef.destroy({ where: { logId: ids }, transaction: t });
      for (const a of atts) await a.destroy({ transaction: t });
      await EventLog.destroy({ where: { id: ids }, transaction: t });
    });
    unlinkFiles(atts);
    return successResponse(res, null, "Deleted");
  } catch (err) {
    next(err);
  }
};

// GET /events/attachment-picker?eventId=&projectId=&search=
// Viambatisho vilivyopo ambavyo mtumiaji anaweza kuviona — kwa "reference to existing"
exports.attachmentPicker = async (req, res, next) => {
  try {
    const { canViewAttachment, ENTITY_LABELS } = require("./attachmentController");
    let projectId = req.query.projectId || null;
    if (req.query.eventId) {
      const ev = await Event.findByPk(req.query.eventId, { attributes: ["id", "projectId"] });
      if (ev) projectId = ev.projectId;
    }
    const where = { entityType: { [Op.notIn]: ["event", "event_log"] } };
    if (projectId) where.projectId = projectId;
    if (req.query.search) {
      const q = `%${String(req.query.search).trim().slice(0, 100)}%`;
      where[Op.or] = [{ fileName: { [Op.like]: q } }, { description: { [Op.like]: q } }, { category: { [Op.like]: q } }];
    }
    const rows = await Attachment.findAll({
      where,
      attributes: ATT_ATTRS,
      include: [
        { model: User, as: "uploadedBy", attributes: ["id", "firstName", "lastName"] },
      ],
      order: [["createdAt", "DESC"]],
      limit: 300,
    });
    const out = [];
    for (const a of rows) {
      if (out.length >= 100) break;
      if (await canViewAttachment(req, a)) out.push({ ...a.toJSON(), sourceLabel: ENTITY_LABELS[a.entityType] || a.entityType });
    }
    return successResponse(res, { attachments: out });
  } catch (err) {
    next(err);
  }
};

// GET /events/users?projectId= — watumiaji (na nani yuko kwenye timu ya project)
exports.assignableUsers = async (req, res, next) => {
  try {
    const hidden = await require("../utils/systemAdmin").hiddenUserIds(req.userId);
    const users = (await User.findAll({ where: { isActive: true }, attributes: ["id", "firstName", "lastName", "email", "avatar", "jobTitle"], order: [["firstName", "ASC"]] }))
      .filter((u) => !hidden.includes(u.id));
    const team = {};
    const pid = req.query.projectId;
    if (pid) {
      const [members, storekeepers] = await Promise.all([
        TeamMember.findAll({ where: { projectId: pid, isActive: true }, attributes: ["userId", "role"] }),
        ProjectStorekeeper.findAll({ where: { projectId: pid, isActive: true }, attributes: ["userId"] }),
      ]);
      for (const m of members) team[m.userId] = m.role || "Team member";
      for (const s of storekeepers) team[s.userId] = team[s.userId] || "Storekeeper";
    }
    return successResponse(res, {
      users: users.map((u) => ({ ...u.toJSON(), inTeam: !!team[u.id], teamRole: team[u.id] || null })),
    });
  } catch (err) {
    next(err);
  }
};
