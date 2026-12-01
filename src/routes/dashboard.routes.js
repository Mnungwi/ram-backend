const express = require("express");
const router = express.Router();
const { authenticate } = require("../middleware/auth");
const dashboardCtrl = require("../controllers/dashboardController");

// Each section inside is gated by the caller's own permissions
router.get("/summary", authenticate, dashboardCtrl.getSummary);
router.get("/approvals", authenticate, dashboardCtrl.getMyApprovals);

module.exports = router;
