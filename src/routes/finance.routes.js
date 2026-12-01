const express = require("express");
const { workflowGuard } = require("../utils/workflow");
const router = express.Router();
const fc = require("../controllers/financeController");
const pfc = require("../controllers/paymentFingerprintController");
const mbc = require("../controllers/materialBudgetController");
const ipc = require("../controllers/ipcController");
const opc = require("../controllers/otherPaymentController");
const fingerprintUpload = require("../middleware/fingerprintUpload");
const { authenticate, authorize } = require("../middleware/auth");
const { PERMISSIONS: P } = require("../config/permissions");

router.use(authenticate);

// Kinga ya kiasi: MySQL (non-strict) hukata kimya kimya thamani kubwa kuliko
// DECIMAL(15,2) hadi 9,999,999,999,999.99. Kataa kiasi kisicho cha kawaida mapema.
const MAX_AMOUNT = 999999999999.99;
router.use((req, res, next) => {
  if (!["POST", "PUT", "PATCH"].includes(req.method) || !req.body) return next();
  if (!/\/finance\//.test(req.path)) return next(); // finance routes pekee
  if (/\/check$/.test(req.path)) return next(); // endpoints za ukaguzi zinashughulikia kiasi zenyewe
  for (const field of ["amount", "budgetAmount"]) {
    const v = req.body[field];
    if (v === undefined || v === null || v === "") continue;
    const n = parseFloat(v);
    if (!isFinite(n)) return res.status(400).json({ success: false, message: `${field} is not a valid number` });
    if (n > MAX_AMOUNT) {
      return res.status(400).json({
        success: false,
        message: `Amount ${n.toLocaleString()} is unrealistically large — please check the figures`,
      });
    }
  }
  next();
});

// NOTE: every route below used to be `authenticate`-only — any logged-in
// user, regardless of role, could read or write Budget/Payments/Invoices/
// Expenses/Funding Sources data. That's why hiding the Finance tab in the
// admin UI never actually stopped anyone: the API behind it had no
// permission check to enforce it. Gated here now to match the real
// permission catalog (backend/src/config/permissions.js) — same pattern
// already used in siteFund.routes.js.

// ── Overview & Tax Summary ──
router.get("/projects/:projectId/finance", authorize(P.FINANCE_VIEW), fc.getOverview);
router.get("/projects/:projectId/finance/tax-summary", authorize(P.FINANCE_VIEW), fc.getTaxSummary);

// ── Expense Categories (global lookup, used by dropdowns across the app —
//    left read-open for any logged-in user; mutations still need a real
//    finance permission) ──
router.get("/expense-categories", fc.listExpenseCategories);
router.post("/expense-categories", authorize(P.FINANCE_CREATE), fc.createExpenseCategory);
router.put("/expense-categories/:categoryId", authorize(P.FINANCE_UPDATE), fc.updateExpenseCategory);
router.delete("/expense-categories/:categoryId", authorize(P.FINANCE_DELETE), fc.deleteExpenseCategory);

// ── Budget ──
router.get("/projects/:projectId/finance/budget", authorize(P.BUDGET_VIEW), fc.getBudget);
// Ukaguzi wa budget kabla ya kurekodi malipo/expense/invoice (logged in tu — kama material-budget/check)
router.post("/projects/:projectId/finance/budget/check", fc.checkSpending);
router.post("/projects/:projectId/finance/budget", authorize(P.BUDGET_UPDATE), fc.upsertBudget);
router.delete("/projects/:projectId/finance/budget/:budgetId", authorize(P.BUDGET_UPDATE), fc.deleteBudget);
router.get("/projects/:projectId/finance/budget/:budgetId/detail", authorize(P.BUDGET_VIEW), fc.getBudgetDetail);
router.get("/projects/:projectId/finance/report", authorize(P.FINANCE_VIEW), fc.getBudgetReport);
router.get("/projects/:projectId/finance/cashflow", authorize(P.BUDGET_VIEW), fc.getCashFlow);

// ── Payments ──
router.get("/projects/:projectId/finance/payments", authorize(P.PAYMENT_VIEW), fc.listPayments);
router.get("/projects/:projectId/finance/payments/:paymentId", authorize(P.PAYMENT_VIEW), fc.getPayment);
router.post("/projects/:projectId/finance/payments", authorize(P.PAYMENT_CREATE), fc.createPayment);
// PUT that sets a paid status = the "pay" step; any other change = editing (creator, before approval)
router.put("/projects/:projectId/finance/payments/:paymentId", workflowGuard("payment", (req, doc) => (req.body?.status && req.body.status !== doc.status ? "pay" : "edit")), fc.updatePayment);
router.post("/projects/:projectId/finance/payments/:paymentId/approve", workflowGuard("payment", "approve"), fc.approvePayment);
router.delete("/projects/:projectId/finance/payments/:paymentId", authorize(P.FINANCE_DELETE), fc.deletePayment);

// ── Payment fingerprint verification ──
// authorize runs before the upload so unauthorised requests never write a file
const FP = "/projects/:projectId/finance/payments/:paymentId/fingerprint";
// capturing the recipient's fingerprint pays the payment → only after approval
router.post(FP, workflowGuard("payment", "pay"), fingerprintUpload.single("image"), pfc.capturePaymentFingerprint);
router.get(`${FP}s`, authorize(P.PAYMENT_VIEW), pfc.listFingerprints);
router.post(`${FP}s/verify`, authorize(P.PAYMENT_APPROVE), fingerprintUpload.single("image"), pfc.verifyFingerprint);
router.get(`${FP}s/:fingerprintId/image`, authorize(P.PAYMENT_VIEW), pfc.getFingerprintImage);
router.put(`${FP}s/:fingerprintId/decision`, authorize(P.PAYMENT_APPROVE), pfc.recordDecision);

// ── Invoices ──
router.get("/projects/:projectId/finance/invoices", authorize(P.INVOICE_VIEW), fc.listInvoices);
router.post("/projects/:projectId/finance/invoices", authorize(P.INVOICE_CREATE), fc.createInvoice);
router.put("/projects/:projectId/finance/invoices/:invoiceId", workflowGuard("invoice", "edit"), fc.updateInvoice);
router.post("/projects/:projectId/finance/invoices/:invoiceId/approve", workflowGuard("invoice", "approve"), fc.approveInvoice);
router.post("/projects/:projectId/finance/invoices/:invoiceId/record-payment", workflowGuard("invoice", "recordPayment"), fc.recordInvoicePayment);
router.get("/projects/:projectId/finance/invoice-payments", authorize(P.INVOICE_VIEW), fc.listAllInvoicePayments);

// Other payments — malipo mengine ya project (vibali, ada, umeme/maji, consultant, pango...)
router.get("/finance/other-payment-categories", authorize(P.PAYMENT_VIEW), opc.categories);
router.get("/projects/:projectId/finance/other-payments", authorize(P.PAYMENT_VIEW), opc.list);
router.post("/projects/:projectId/finance/other-payments", authorize(P.PAYMENT_CREATE), opc.create);
router.put("/projects/:projectId/finance/other-payments/:id", authorize(P.PAYMENT_CREATE), opc.update);
router.delete("/projects/:projectId/finance/other-payments/:id", authorize(P.FINANCE_DELETE), opc.remove);
router.get("/projects/:projectId/finance/invoices/:invoiceId/payments", authorize(P.INVOICE_VIEW), fc.getInvoicePayments);
router.put("/projects/:projectId/finance/invoices/:invoiceId/payments/:paymentId", authorize(P.PAYMENT_CREATE), fc.updateInvoicePayment);
router.delete("/projects/:projectId/finance/invoices/:invoiceId/payments/:paymentId", authorize(P.FINANCE_DELETE), fc.deleteInvoicePayment);
router.delete("/projects/:projectId/finance/invoices/:invoiceId", authorize(P.FINANCE_DELETE), fc.deleteInvoice);

// ── Expenses ──
router.get("/projects/:projectId/finance/expenses", authorize(P.EXPENSE_VIEW), fc.listExpenses);
router.post("/projects/:projectId/finance/expenses", authorize(P.EXPENSE_CREATE), fc.createExpense);
router.put("/projects/:projectId/finance/expenses/:expenseId", authorize(P.EXPENSE_CREATE), fc.updateExpense);
router.delete("/projects/:projectId/finance/expenses/:expenseId", authorize(P.FINANCE_DELETE), fc.deleteExpense);

// ── Material Budget ──
// /check inatumika wakati wa kuandaa Requisition/LPO — inahitaji kuwa logged in tu
router.get("/projects/:projectId/finance/material-budget", authorize(P.BUDGET_VIEW), mbc.getMaterialBudget);
// Full movement of one material: requested → ordered → received → issued (who / when)
router.get("/projects/:projectId/finance/material-budget/product/:productId/transactions", authorize(P.BUDGET_VIEW), mbc.getMaterialTransactions);
router.post("/projects/:projectId/finance/material-budget/check", mbc.checkMaterialBudget);
router.post("/projects/:projectId/finance/material-budget", authorize(P.BUDGET_UPDATE), mbc.upsertMaterialBudget);
router.put("/projects/:projectId/finance/material-budget/:itemId", authorize(P.BUDGET_UPDATE), mbc.updateMaterialBudget);
router.delete("/projects/:projectId/finance/material-budget/:itemId", authorize(P.BUDGET_UPDATE), mbc.deleteMaterialBudget);

// ── Job Rates (global — zinatumika kwa kila project wakati wa kulipa fundi) ──
router.get("/job-rates", mbc.listJobRates);
router.post("/job-rates", authorize(P.FINANCE_CREATE), mbc.createJobRate);
router.put("/job-rates/:jobRateId", authorize(P.FINANCE_UPDATE), mbc.updateJobRate);
router.delete("/job-rates/:jobRateId", authorize(P.FINANCE_DELETE), mbc.deleteJobRate);

// ── IPC — Interim Payment Certificates (malipo kutoka kwa mteja) ──
const IPC = "/projects/:projectId/finance/ipcs";
router.get(IPC, authorize(P.FINANCE_VIEW), ipc.listIpcs);
router.post(IPC, authorize(P.FINANCE_CREATE), ipc.createIpc);
router.put(`${IPC}/:ipcId`, authorize(P.FINANCE_UPDATE), ipc.updateIpc);
router.delete(`${IPC}/:ipcId`, authorize(P.FINANCE_DELETE), ipc.deleteIpc);
router.get(`${IPC}/:ipcId/receipts`, authorize(P.FINANCE_VIEW), ipc.listReceipts);
router.post(`${IPC}/:ipcId/receipts`, authorize(P.FINANCE_CREATE), ipc.addReceipt);
router.delete(`${IPC}/:ipcId/receipts/:receiptId`, authorize(P.FINANCE_DELETE), ipc.deleteReceipt);

// ── Funding Sources ──
router.get("/projects/:projectId/finance/funding-sources", authorize(P.FINANCE_VIEW), fc.listFundingSources);
router.post("/projects/:projectId/finance/funding-sources", authorize(P.FINANCE_CREATE), fc.createFundingSource);
router.put("/projects/:projectId/finance/funding-sources/:sourceId", authorize(P.FINANCE_UPDATE), fc.updateFundingSource);
router.delete("/projects/:projectId/finance/funding-sources/:sourceId", authorize(P.FINANCE_DELETE), fc.deleteFundingSource);

module.exports = router;

// ══════════════════════════════════════════════════════════════
// USICHOSAHAU
// ══════════════════════════════════════════════════════════════
// 1. Kwenye main routes index yako (ile yenye router.use("/technicians",...)
//    n.k.), ongeza: router.use("/", require("./finance.routes"));
// 2. Sync/migrate database — tables: budgets, payments, invoices, expenses, funding_sources
// 3. Hakikisha require("../models/activity.model"), require("../models/technician.model"),
//    na require("../models/index") kwenye finance.model.js na finance.controller.js
//    zinaelekeza sahihi
// 4. Taxes haina table yake — inakokotolewa moja kwa moja kutoka Payment
//    (getTaxSummary) — hakuna migration ya ziada inayohitajika
