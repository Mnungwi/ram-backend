// Administration → SMS Settings: provider + keys, sender ID, which SMS are
// sent, "require a code at login", a test SMS and the log of every SMS.
const express = require("express");
const { authenticate, authorize } = require("../middleware/auth");
const { PERMISSIONS: P } = require("../config/permissions");
const { successResponse, errorResponse, paginatedResponse, getPagination } = require("../utils/response");
const { sequelize } = require("../config/database");
const settings = require("../services/systemSettings");
const { sendSms, config, CATEGORIES, ensureLogTable } = require("../utils/sms");
const { audit } = require("../utils/audit");

const router = express.Router();
router.use(authenticate);

const SECRET = ["sms_beem_secret", "sms_at_api_key", "sms_nextsms_password", "sms_twilio_token", "sms_beem_api_key"];
const PLAIN = ["sms_provider", "sms_sender_id", "sms_country_code", "sms_at_username", "sms_nextsms_username", "sms_twilio_sid", "sms_twilio_from", "sms_otp_login"];
const MASK = "••••••";
const mask = (v) => (v ? `${MASK}${String(v).slice(-4)}` : "");

// GET /api/system/sms
router.get("/", authorize(P.SETTINGS_VIEW), async (req, res, next) => {
  try {
    const s = await settings.getAll();
    const c = await config();
    await ensureLogTable();
    const [[stats]] = await sequelize.query(
      "SELECT SUM(status='sent') AS sent, SUM(status='failed') AS failed FROM sms_logs WHERE createdAt >= NOW() - INTERVAL 30 DAY");
    const values = {};
    for (const k of PLAIN) values[k] = s[k] ?? "";
    for (const k of SECRET) values[k] = mask(s[k]);
    values.sms_provider ||= c.provider || "";
    values.sms_country_code ||= c.countryCode;
    values.sms_otp_login = c.otpLogin ? "true" : "false";
    return successResponse(res, {
      values,
      categories: Object.entries(CATEGORIES).map(([key, cat]) => ({ key, label: cat.label, enabled: c.categories[key] })),
      configured: !!c.provider,
      stats: { sent: Number(stats?.sent) || 0, failed: Number(stats?.failed) || 0 },
    });
  } catch (err) { next(err); }
});

// PUT /api/system/sms   { values: {...}, categories: { otp: true, … } }
router.put("/", authorize(P.SETTINGS_UPDATE), async (req, res, next) => {
  try {
    const { values = {}, categories = {} } = req.body || {};
    const out = {};
    for (const k of PLAIN) if (k in values) out[k] = String(values[k] ?? "").trim();
    // a masked secret coming back unchanged keeps the stored one
    for (const k of SECRET) if (k in values && !String(values[k] || "").startsWith(MASK)) out[k] = String(values[k] ?? "").trim();
    if (out.sms_provider && !["beem", "africastalking", "nextsms", "twilio", ""].includes(out.sms_provider)) {
      return errorResponse(res, "Unknown SMS provider", 400);
    }
    for (const [k, on] of Object.entries(categories)) if (CATEGORIES[k]) out[`sms_cat_${k}`] = on ? "true" : "false";
    await settings.setMany(out);
    await audit({ req, userId: req.userId, action: "sms_settings.update", resource: "settings", newValues: Object.keys(out) });
    return successResponse(res, {}, "SMS settings saved");
  } catch (err) { next(err); }
});

// POST /api/system/sms/test   { phone, message? }
router.post("/test", authorize(P.SETTINGS_UPDATE), async (req, res, next) => {
  try {
    const { phone, message } = req.body || {};
    if (!phone) return errorResponse(res, "Enter a phone number", 400);
    const { getBrandName } = require("../utils/branding");
    const brand = await getBrandName().catch(() => "");
    const r = await sendSms(phone, message || `${brand}: this is a test SMS from the system. If you received it, SMS is working.`, { category: "test", force: true, userId: req.userId });
    if (!r.ok) return errorResponse(res, `SMS not sent: ${r.error}`, 400);
    return successResponse(res, { provider: r.provider }, `Test SMS sent via ${r.provider}`);
  } catch (err) { next(err); }
});

// GET /api/system/sms/logs?status=&search=&page=
router.get("/logs", authorize(P.SETTINGS_VIEW), async (req, res, next) => {
  try {
    await ensureLogTable();
    const { page, limit, offset } = getPagination(req.query);
    const where = []; const rep = [];
    if (req.query.status) { where.push("l.status = ?"); rep.push(req.query.status); }
    if (req.query.search) { where.push("(l.phone LIKE ? OR l.message LIKE ?)"); rep.push(`%${req.query.search}%`, `%${req.query.search}%`); }
    const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const [[{ n }]] = await sequelize.query(`SELECT COUNT(*) AS n FROM sms_logs l ${w}`, { replacements: rep });
    const [rows] = await sequelize.query(
      `SELECT l.*, CONCAT(u.firstName, ' ', u.lastName) AS userName FROM sms_logs l LEFT JOIN users u ON u.id = l.userId ${w} ORDER BY l.createdAt DESC LIMIT ? OFFSET ?`,
      { replacements: [...rep, limit, offset] });
    // never show an OTP code in the log
    for (const r of rows) if (r.category === "otp") r.message = String(r.message || "").replace(/\b\d{4,8}\b/g, "••••••");
    return paginatedResponse(res, rows, Number(n), page, limit);
  } catch (err) { next(err); }
});

module.exports = router;
