const express = require("express");
const { letterViewAccess } = require("../utils/letterViewToken");
const { workflowGuard, relevanceGuard } = require("../utils/workflow");
const router = express.Router();
const lc = require("../controllers/letter.controller");
const upload = require("../middleware/letterUpload");
const { authenticate } = require("../middleware/auth"); // rekebisha jina la middleware kama tofauti

// Jumla (si za project moja)
router.get("/letters", authenticate, lc.listLetters);
router.get("/letters/inbox", authenticate, lc.getInboxLetters);
router.get("/letters/stats", authenticate, lc.getLetterStats);
// Must stay above "/letters/:letterId" — otherwise Express would match
// "next-reference" as a letterId and hand it to getLetter instead.
router.get("/letters/next-reference", authenticate, lc.peekNextLetterNo);
router.post("/letters", authenticate, upload.any(), lc.createLetter);

// Za project maalum
router.get("/projects/:projectId/letters", authenticate, lc.listLetters);
router.get("/projects/:projectId/letters/inbox", authenticate, lc.getInboxLetters);
router.get("/projects/:projectId/letters/stats", authenticate, lc.getLetterStats);
router.post("/projects/:projectId/letters", authenticate, upload.any(), lc.createLetter);

router.get("/letters/:letterId", authenticate, relevanceGuard("letter"), lc.getLetter);
// opened by <iframe src>/new tab (no Authorization header) → a short-lived ?vt= token for
// this one letter, or a normal login of someone involved with the letter
router.get("/letters/:letterId/preview", letterViewAccess(), lc.previewLetter);
router.get("/letters/:letterId/pdf", authenticate, relevanceGuard("letter"), lc.downloadLetterPdf);
router.put("/letters/:letterId", authenticate, workflowGuard("letter", "edit"), upload.any(), lc.updateLetter);
router.post("/letters/:letterId/attachment", authenticate, workflowGuard("letter", "edit"), upload.any(), lc.updateAttachment);
router.delete("/letters/:letterId", authenticate, workflowGuard("letter", "delete"), lc.deleteLetter);

router.post("/letters/:letterId/submit", authenticate, workflowGuard("letter", "submit"), lc.submitLetter);
router.post("/letters/:letterId/approve", authenticate, workflowGuard("letter", "sign"), lc.approveLetter);
router.post("/letters/:letterId/sign", authenticate, workflowGuard("letter", "sign"), lc.approveLetter); // alias — same action, clearer name for the sign workflow
router.post("/letters/:letterId/forward", authenticate, workflowGuard("letter", "forward"), lc.forwardLetter);
// who this letter can be forwarded to for signature (only people allowed to sign it)
router.get("/letters/:letterId/signers", authenticate, workflowGuard("letter", "forward"), lc.listSigners);
router.post("/letters/:letterId/comments", authenticate, relevanceGuard("letter", "comment"), lc.addLetterComment);
router.post("/letters/:letterId/send", authenticate, workflowGuard("letter", "send"), lc.sendLetter);
router.post("/letters/:letterId/archive", authenticate, workflowGuard("letter", "archive"), lc.archiveLetter);
// Urgent-letter follow-up + dispatch record (allowed after the letter was sent)
router.put("/letters/:letterId/follow-up", authenticate, workflowGuard("letter", "track"), lc.setFollowUp);
router.post("/letters/:letterId/action-taken", authenticate, workflowGuard("letter", "track"), lc.markActionTaken);
router.post("/letters/:letterId/reopen-follow-up", authenticate, workflowGuard("letter", "track"), lc.reopenFollowUp);
router.put("/letters/:letterId/dispatch", authenticate, workflowGuard("letter", "track"), lc.recordDispatch);
router.get("/letters/:letterId/attachment/file", letterViewAccess(), lc.downloadAttachment);

module.exports = router;

// ══════════════════════════════════════════════════════════════
// USICHOSAHAU
// ══════════════════════════════════════════════════════════════
// 1. npm install nodemailer multer (multer huenda tayari unayo)
// 2. Ongeza SMTP env vars kwenye .env (angalia utils/mailer.js kwa maelezo kamili)
// 3. Kwenye routes index yako kuu, ongeza: router.use("/", require("./letter.routes"));
//    (BADALA ya router ya zamani ya letters.routes.js kama tayari unayo — au unganisha)
// 4. Sync/migrate database — table mpya: official_letters
// 5. Ongeza uploads/letters/ kwenye .gitignore
