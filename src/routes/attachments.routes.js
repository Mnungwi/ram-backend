const express = require("express");
const router = express.Router();
const ac = require("../controllers/attachmentController");
const upload = require("../middleware/attachmentUpload");
const { authenticate } = require("../middleware/auth");

// Ruhusa zinakaguliwa ndani ya controller kulingana na aina ya rekodi (entityType)
router.use(authenticate);

router.get("/counts", ac.counts);
router.get("/", ac.list);
router.post("/", (req, res, next) =>
  upload.array("files", 10)(req, res, (err) => {
    if (!err) return next();
    const msg =
      err.code === "LIMIT_FILE_SIZE" ? "A file is larger than 20MB" : err.code === "LIMIT_FILE_COUNT" ? "Maximum 10 files at a time" : err.message;
    return res.status(400).json({ success: false, message: msg });
  }),
  ac.upload,
);
router.get("/:id/download", ac.download);
router.patch("/:id", ac.update);
router.delete("/:id", ac.remove);

module.exports = router;
