// ══════════════════════════════════════════════════════════════
// middleware/fingerprintUpload.js
// Fingerprint image (phone camera photo or USB scanner capture) for payment
// verification. Stored in FINGERPRINTS_DIR (private_uploads/fingerprints),
// which is never mounted by express.static — see config/uploadPaths.js.
// ══════════════════════════════════════════════════════════════

const multer = require("multer");
const path = require("path");
const { FINGERPRINTS_DIR } = require("../config/uploadPaths");

const ALLOWED = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/bmp": ".bmp",
  "image/x-ms-bmp": ".bmp",
};

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, FINGERPRINTS_DIR),
  filename: (req, file, cb) => {
    const unique = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    cb(null, `${unique}${ALLOWED[file.mimetype] || path.extname(file.originalname)}`);
  },
});

const fileFilter = (req, file, cb) => {
  if (ALLOWED[file.mimetype]) cb(null, true);
  else cb(new Error(`Only JPG, PNG or BMP fingerprint images are allowed (got ${file.mimetype})`), false);
};

module.exports = multer({ storage, fileFilter, limits: { fileSize: 8 * 1024 * 1024 } });
