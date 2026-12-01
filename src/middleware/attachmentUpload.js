// Upload ya attachments (risiti, invoices, IPC, vouchers...) — inahifadhiwa
// PRIVATE (private_uploads/attachments), si kwenye uploads/ ya umma.
const multer = require("multer");
const path = require("path");
const { ATTACHMENTS_DIR } = require("../config/uploadPaths");

const ALLOWED = new Set([
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "text/csv",
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/heic",
  "application/zip",
  "application/x-zip-compressed",
]);
const ALLOWED_EXT = new Set([".pdf", ".doc", ".docx", ".xls", ".xlsx", ".csv", ".jpg", ".jpeg", ".png", ".gif", ".webp", ".heic", ".zip"]);

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, ATTACHMENTS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`);
  },
});

const fileFilter = (req, file, cb) => {
  const ext = path.extname(file.originalname).toLowerCase();
  if (ALLOWED.has(file.mimetype) || (file.mimetype === "application/octet-stream" && ALLOWED_EXT.has(ext))) {
    return cb(null, true);
  }
  const err = new Error(`File type not allowed: ${file.originalname}. Use PDF, Word, Excel, images or ZIP.`);
  err.status = 400;
  cb(err, false);
};

module.exports = multer({
  storage,
  fileFilter,
  limits: { fileSize: 20 * 1024 * 1024, files: 10 }, // 20MB kwa faili, hadi faili 10 kwa mara moja
});
