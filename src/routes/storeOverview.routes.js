const express = require("express");
const sc = require("../controllers/storeOverviewController");
const { authenticate, authorize } = require("../middleware/auth");
const { PERMISSIONS: P } = require("../config/permissions");

// Company-wide Store pages (admin /store) — read-only lists and links
const router = express.Router();
router.use(authenticate, authorize(P.STORE_VIEW));
router.get("/overview", sc.overview);
router.get("/items", sc.items);
router.get("/movements", sc.movements);
router.get("/pending", sc.pending);

module.exports = router;
