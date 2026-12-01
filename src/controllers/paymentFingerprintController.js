// ══════════════════════════════════════════════════════════════
// Payment fingerprint verification
//
// 1. At payment time the recipient's fingerprint is captured (phone camera
//    photo, or USB scanner on a PC) together with WHICH finger was used.
//    Saving it marks the payment Paid.
// 2. If the recipient later disputes the payment, the SAME finger is
//    captured again and stored as a "verification" record next to the
//    original and the fingerprint matcher service (utils/fingerprintMatcher)
//    compares the two images automatically — camera or scanner, any mix —
//    and records MATCH / NO MATCH with a score. Only if the matcher is
//    unavailable does it fall back to a reviewer's side-by-side decision.
// ══════════════════════════════════════════════════════════════

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { sequelize, Payment, PaymentFingerprint, User } = require("../models/index");
const { FINGERS } = require("../models/paymentFingerprint.model");
const { FINGERPRINTS_DIR } = require("../config/uploadPaths");
const { successResponse, errorResponse } = require("../utils/response");
const { audit } = require("../utils/audit");
const { matchFingerprints, checkFingerprintQuality } = require("../utils/fingerprintMatcher");

const SOURCES = ["camera", "usb_scanner"];

const USER_ATTRS = ["id", "firstName", "lastName"];

const sha256File = (filePath) =>
  crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");

const discardUpload = (req) => {
  if (req.file) fs.unlink(req.file.path, () => {});
};

// Never send biometric template data or storage filenames to clients.
const present = (fp) => {
  const json = fp.toJSON();
  delete json.template;
  json.hasTemplate = !!fp.template;
  delete json.imageFilename;
  return json;
};

const findPayment = (req) =>
  Payment.findOne({ where: { id: req.params.paymentId, projectId: req.params.projectId } });

// Returns an error message, or null when the capture request is valid
const captureError = (req) => {
  const { finger, source } = req.body;
  if (!req.file) return "Fingerprint image is required";
  if (!FINGERS.includes(finger)) return `finger must be one of: ${FINGERS.join(", ")}`;
  if (!SOURCES.includes(source)) return `source must be one of: ${SOURCES.join(", ")}`;
  return null;
};

// Error response that also deletes the file multer already wrote
const reject = (req, res, message, status) => {
  discardUpload(req);
  return errorResponse(res, message, status);
};

// Returns a reason to reject an unusable capture (blurred photo, finger too
// small…), or null. If the matcher is down the capture is accepted — a
// payment must never be blocked by the matcher being unavailable.
const unusableCaptureReason = async (req) => {
  try {
    const q = await checkFingerprintQuality({ path: req.file.path, source: req.body.source });
    return q.ok ? null : q.reason;
  } catch {
    return null;
  }
};

const toInt = (v) => (v === undefined || v === null || v === "" ? null : parseInt(v, 10));

// POST /projects/:projectId/finance/payments/:paymentId/fingerprint
// Capture recipient's fingerprint at payment time → payment becomes Paid.
exports.capturePaymentFingerprint = async (req, res, next) => {
  try {
    const invalid = captureError(req);
    if (invalid) return reject(req, res, invalid, 400);

    const payment = await findPayment(req);
    if (!payment) return reject(req, res, "Payment not found", 404);
    if (payment.status === "Paid")
      return reject(req, res, "Payment is already marked as paid", 409);
    if (!payment.paidToId)
      return reject(req, res, "Payment has no recipient (paidTo) to verify", 400);

    const existing = await PaymentFingerprint.count({ where: { paymentId: payment.id, purpose: "payment" } });
    if (existing) return reject(req, res, "A payment fingerprint was already captured", 409);

    const unusable = await unusableCaptureReason(req);
    if (unusable) return reject(req, res, unusable, 422);

    const imageHash = sha256File(req.file.path);
    const fp = await sequelize.transaction(async (t) => {
      const created = await PaymentFingerprint.create(
        {
          paymentId: payment.id,
          technicianId: payment.paidToId,
          purpose: "payment",
          finger: req.body.finger,
          source: req.body.source,
          imageFilename: req.file.filename,
          imageHash,
          template: req.body.template || null,
          quality: toInt(req.body.quality),
          capturedById: req.userId,
        },
        { transaction: t },
      );
      await payment.update(
        {
          status: "Paid",
          biometricVerified: true,
          biometricHash: imageHash,
          signedAt: new Date(),
          signedById: req.userId,
        },
        { transaction: t },
      );
      return created;
    });

    await audit({
      userId: req.userId,
      action: "payment_fingerprint_captured",
      resource: "payment",
      resourceId: payment.id,
      newValues: { finger: fp.finger, source: fp.source, status: "Paid" },
      projectId: payment.projectId,
      req,
    });

    smsTechnicianPaid(payment.id).catch(() => {});
    return successResponse(res, { fingerprint: present(fp), payment }, "Fingerprint captured, payment marked as paid", 201);
  } catch (err) {
    discardUpload(req);
    next(err);
  }
};

// GET /projects/:projectId/finance/payments/:paymentId/fingerprints
exports.listFingerprints = async (req, res, next) => {
  try {
    const payment = await findPayment(req);
    if (!payment) return errorResponse(res, "Payment not found", 404);

    const rows = await PaymentFingerprint.findAll({
      where: { paymentId: payment.id },
      include: [
        { model: User, as: "capturedBy", attributes: USER_ATTRS },
        { model: User, as: "reviewedBy", attributes: USER_ATTRS },
      ],
      order: [["createdAt", "ASC"]],
    });
    const original = rows.find((r) => r.purpose === "payment") || null;

    return successResponse(res, {
      // Which finger must be scanned when verifying
      requiredFinger: original?.finger || null,
      original: original ? present(original) : null,
      verifications: rows.filter((r) => r.purpose === "verification").map(present),
    });
  } catch (err) {
    next(err);
  }
};

// GET /projects/:projectId/finance/payments/:paymentId/fingerprints/:fingerprintId/image
// Accepts ?token= (see middleware/auth.js) so it can be used in an <img src>.
exports.getFingerprintImage = async (req, res, next) => {
  try {
    const fp = await PaymentFingerprint.findOne({
      where: { id: req.params.fingerprintId, paymentId: req.params.paymentId },
    });
    if (!fp) return errorResponse(res, "Fingerprint not found", 404);

    const filePath = path.join(FINGERPRINTS_DIR, path.basename(fp.imageFilename));
    if (!fs.existsSync(filePath)) return errorResponse(res, "Fingerprint image file is missing", 404);

    res.set("Cache-Control", "private, no-store");
    return res.sendFile(filePath);
  } catch (err) {
    next(err);
  }
};

// POST /projects/:projectId/finance/payments/:paymentId/fingerprints/verify
// Re-capture the same finger for a dispute and store it next to the original.
exports.verifyFingerprint = async (req, res, next) => {
  try {
    const invalid = captureError(req);
    if (invalid) return reject(req, res, invalid, 400);

    const payment = await findPayment(req);
    if (!payment) return reject(req, res, "Payment not found", 404);

    const original = await PaymentFingerprint.findOne({ where: { paymentId: payment.id, purpose: "payment" } });
    if (!original)
      return reject(req, res, "No fingerprint was captured when this payment was made", 404);
    if (req.body.finger !== original.finger)
      return reject(req, res, `Wrong finger: this payment was confirmed with the ${original.finger.replace("_", " ")}`, 400);

    const unusable = await unusableCaptureReason(req);
    if (unusable) return reject(req, res, unusable, 422);

    // Automatic comparison. If the matcher is down, the record is still saved
    // (matched = null) so a reviewer can decide from the two images.
    let matchScore = null;
    let matched = null;
    let matcherError = null;
    try {
      const result = await matchFingerprints(
        { path: path.join(FINGERPRINTS_DIR, path.basename(original.imageFilename)), source: original.source },
        { path: req.file.path, source: req.body.source },
      );
      matchScore = result.score;
      matched = result.matched;
    } catch (e) {
      matcherError =
        e.unusableSample === "probe"
          ? "the fingerprint saved when this payment was made is not clear enough to compare (blurred or no visible ridges)"
          : e.message;
    }

    const fp = await PaymentFingerprint.create({
      paymentId: payment.id,
      technicianId: payment.paidToId,
      purpose: "verification",
      finger: req.body.finger,
      source: req.body.source,
      imageFilename: req.file.filename,
      imageHash: sha256File(req.file.path),
      template: req.body.template || null,
      quality: toInt(req.body.quality),
      matchScore,
      matched,
      reviewedAt: matched === null ? null : new Date(),
      capturedById: req.userId,
    });

    await audit({
      userId: req.userId,
      action: "payment_fingerprint_verification",
      resource: "payment",
      resourceId: payment.id,
      newValues: { finger: fp.finger, source: fp.source, matchScore, matched },
      projectId: payment.projectId,
      req,
    });

    const msg =
      matched === null
        ? `Automatic matching unavailable (${matcherError}) — compare the two fingerprints and record a decision`
        : matched
          ? `Fingerprint MATCHES the payment record (score ${matchScore})`
          : `Fingerprint does NOT match the payment record (score ${matchScore})`;
    return successResponse(res, { fingerprint: present(fp), original: present(original) }, msg, 201);
  } catch (err) {
    discardUpload(req);
    next(err);
  }
};

// PUT /projects/:projectId/finance/payments/:paymentId/fingerprints/:fingerprintId/decision
// Reviewer's side-by-side decision for a verification capture.
exports.recordDecision = async (req, res, next) => {
  try {
    const { matched, notes } = req.body;
    if (typeof matched !== "boolean") return errorResponse(res, "matched must be true or false", 400);

    const fp = await PaymentFingerprint.findOne({
      where: { id: req.params.fingerprintId, paymentId: req.params.paymentId, purpose: "verification" },
    });
    if (!fp) return errorResponse(res, "Verification record not found", 404);

    await fp.update({ matched, reviewNotes: notes || null, reviewedById: req.userId, reviewedAt: new Date() });

    await audit({
      userId: req.userId,
      action: "payment_fingerprint_decision",
      resource: "payment",
      resourceId: req.params.paymentId,
      newValues: { fingerprintId: fp.id, matched, notes },
      projectId: req.params.projectId,
      req,
    });

    return successResponse(res, { fingerprint: present(fp) }, matched ? "Recorded as a match" : "Recorded as NOT a match");
  } catch (err) {
    next(err);
  }
};

// "You have been paid" SMS to the technician (SMS Settings → category "payments")
async function smsTechnicianPaid(paymentId) {
  const { Payment, Technician, Project } = require("../models/index");
  const { sendSms } = require("../utils/sms");
  const { getBrandName } = require("../utils/branding");
  const p = await Payment.findByPk(paymentId, {
    include: [{ model: Technician, as: "paidTo", attributes: ["id", "name", "phone"] }, { model: Project, as: "project", attributes: ["name", "projectCode"] }],
  }).catch(() => null);
  const t = p?.paidTo;
  if (!t?.phone) return;
  const who = t.name || "";
  const brand = await getBrandName().catch(() => "");
  const amount = Number(p.amount || 0).toLocaleString("en-US");
  const text = `${brand}: ${who ? `Dear ${who}, ` : ""}you have been paid TZS ${amount}` +
    `${p.description ? ` for ${String(p.description).slice(0, 80)}` : ""}${p.project ? ` (${p.project.projectCode || p.project.name})` : ""}. Thank you.`;
  await sendSms(t.phone, text, { category: "payments" });
}
