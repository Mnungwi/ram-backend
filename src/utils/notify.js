// ══════════════════════════════════════════════════════════════
// utils/notify.js — create in-app notifications
//
// createNotification({ userId, type, title, message, link, entityType,
//                      entityId, createdById })  -> Notification | null
//
// notifyUsersWithPermission(permissionName, payload, { excludeUserId })
//   -> resolves every active user's effective permissions and creates one
//      notification per user who holds `permissionName`. Best-effort — it
//      never throws, so a failure here can't break the action that
//      triggered it (e.g. registering a letter).
// ══════════════════════════════════════════════════════════════

const { Notification, User } = require("../models/index");
const { resolveUserPermissions } = require("./permissionResolver");

async function createNotification(payload = {}) {
  try {
    if (!payload.userId || !payload.title) return null;
    const n = await Notification.create({
      userId: payload.userId,
      type: payload.type || "info",
      title: payload.title,
      message: payload.message || null,
      link: payload.link || null,
      entityType: payload.entityType || null,
      entityId: payload.entityId || null,
      createdById: payload.createdById || null,
    });
    // the same notice by SMS, when that kind of SMS is switched on
    // (Administration → SMS Settings) and the user has a phone number
    if (payload.sms !== false) smsForNotification(payload).catch(() => {});
    return n;
  } catch (err) {
    console.error("notify.js: createNotification failed —", err.message);
    return null;
  }
}

async function smsForNotification(payload) {
  const { sendSms, smsEnabled, categoryForNotification } = require("./sms");
  const category = payload.smsCategory || categoryForNotification(payload.type || "");
  if (!(await smsEnabled(category))) return;
  const user = await User.findByPk(payload.userId, { attributes: ["id", "phone", "isActive"] });
  if (!user?.phone || user.isActive === false) return;
  const { getBrandName } = require("./branding");
  const brand = await getBrandName().catch(() => "");
  const base = (process.env.APP_URL || "").replace(/\/$/, "");
  const link = payload.link && base ? ` ${base}${payload.link}` : "";
  const text = [brand && `${brand}:`, payload.title + (/[.!?]$/.test(payload.title) ? "" : "."), payload.message || ""].filter(Boolean).join(" ");
  await sendSms(user.phone, text.slice(0, 380) + link, { category, userId: user.id });
}

async function notifyUsersWithPermission(permissionName, payload = {}, opts = {}) {
  try {
    const excludeUserId = opts.excludeUserId || null;
    const users = await User.findAll({
      where: { isActive: true },
      attributes: ["id"],
    });

    const recipients = [];
    for (const u of users) {
      if (excludeUserId && u.id === excludeUserId) continue;
      const perms = await resolveUserPermissions(u.id);
      if (perms.has(permissionName)) recipients.push(u.id);
    }

    await Promise.all(
      recipients.map((userId) => createNotification({ ...payload, userId })),
    );
    return recipients.length;
  } catch (err) {
    console.error("notify.js: notifyUsersWithPermission failed —", err.message);
    return 0;
  }
}

module.exports = { createNotification, notifyUsersWithPermission };
