const express = require("express");
const wc = require("../controllers/workflowSettingsController");
const { authenticate, authorize } = require("../middleware/auth");
const { PERMISSIONS: P } = require("../config/permissions");

// Administration → Workflow Settings (same people who manage Roles)
const router = express.Router();
router.use(authenticate);

router.get("/", authorize(P.ROLE_VIEW), wc.getSettings);
router.put("/steps", authorize(P.ROLE_UPDATE), wc.saveSteps);
router.post("/levels", authorize(P.ROLE_UPDATE), wc.createLevel);
router.put("/levels/:id", authorize(P.ROLE_UPDATE), wc.updateLevel);
router.delete("/levels/:id", authorize(P.ROLE_UPDATE), wc.deleteLevel);

module.exports = router;
