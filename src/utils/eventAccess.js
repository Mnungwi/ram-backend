const { EventAssignee } = require("../models/index");
const { resolveUserPermissions } = require("./permissionResolver");

// ============================================================================
// Nani anaweza kuona / kusimamia event:
//   • Mwandaaji (createdBy) na assignees — daima.
//   • visibility = "team": wenye project:view kwenye project ya event
//     (event ya jumla isiyo na project → watumiaji wote walioingia).
//   • Kusimamia (edit/delete/maelekezo): mwandaaji au mwenye project:update.
// ============================================================================

/** Cache ya permissions kwa request moja (projectId → Set) */
function permCache(userId) {
  const cache = new Map();
  return async (projectId) => {
    const key = projectId || "__global";
    if (!cache.has(key)) cache.set(key, await resolveUserPermissions(userId, projectId || null));
    return cache.get(key);
  };
}

async function assigneeIds(event) {
  if (Array.isArray(event.assignees)) return event.assignees.map((a) => a.userId);
  const rows = await EventAssignee.findAll({ where: { eventId: event.id }, attributes: ["userId", "role"] });
  return rows.map((r) => r.userId);
}

async function isParticipant(userId, event) {
  if (event.createdById === userId) return true;
  return (await assigneeIds(event)).includes(userId);
}

/** Ana nafasi ya "assignee" (amepewa kazi)? */
async function isAssignee(userId, event) {
  const rows = Array.isArray(event.assignees)
    ? event.assignees
    : await EventAssignee.findAll({ where: { eventId: event.id }, attributes: ["userId", "role"] });
  return rows.some((r) => r.userId === userId && (r.role || "assignee") === "assignee");
}

async function canViewEvent(userId, event, perms = permCache(userId)) {
  if (await isParticipant(userId, event)) return true; // mwandaaji + assignees + participants + viewers waliochaguliwa
  if (event.visibility === "participants") return false;
  if (event.audience === "selected") return false; // timu: waliochaguliwa tu
  if (!event.projectId) return true;
  const { projectAccess } = require("./projectAccess");
  return (await projectAccess(userId, event.projectId)).canSee;
}

async function canManageEvent(userId, event, perms = permCache(userId)) {
  if (event.createdById === userId) return true;
  return (await perms(event.projectId)).has("project:update");
}

/** Kurekodi hatua / kubadilisha status: mwandaaji, assignee au msimamizi */
async function canActOnEvent(userId, event, perms = permCache(userId)) {
  if (event.createdById === userId || (await isAssignee(userId, event))) return true;
  return canManageEvent(userId, event, perms);
}

module.exports = { permCache, assigneeIds, isParticipant, isAssignee, canViewEvent, canManageEvent, canActOnEvent };
