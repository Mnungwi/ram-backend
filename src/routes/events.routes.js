const express = require("express");
const router = express.Router();
const ec = require("../controllers/eventController");
const { authenticate } = require("../middleware/auth");

// Events & activity log — ruhusa zinakaguliwa ndani ya controller (utils/eventAccess)
router.use(authenticate);

router.get("/users", ec.assignableUsers);
router.get("/attachment-picker", ec.attachmentPicker);
router.get("/", ec.list);
router.post("/", ec.create);
router.get("/:id", ec.get);
router.put("/:id", ec.update);
router.delete("/:id", ec.remove);
router.patch("/:id/status", ec.setStatus);
router.post("/:id/respond", ec.respond);
router.post("/:id/logs", ec.addLog);
router.put("/:id/logs/:logId", ec.updateLog);
router.delete("/:id/logs/:logId", ec.deleteLog);

module.exports = router;
