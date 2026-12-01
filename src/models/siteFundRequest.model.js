const { DataTypes } = require("sequelize");
const { sequelize } = require("../config/database");

// ─── SITE FUND SPENDING REQUEST ──────────────────────────────────────────────
// Storekeeper akishapokea fedha za site, anaomba RUHUSA ya kutumia kiasi fulani
// kwa vitu vilivyoorodheshwa (malipo ya mafundi, invoices za suppliers, matumizi
// mengine). Finance inaidhinisha (Approved) au inakataa (Rejected).
// Matumizi yanayozidi kiasi kilichoidhinishwa = "unauthorized spending" (alert).
const REQUEST_STATUS = ["Pending", "Approved", "Rejected", "Cancelled"];
const ITEM_TYPES = ["technician", "supplier", "expense"];

const SiteFundRequest = sequelize.define(
  "SiteFundRequest",
  {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    projectId: { type: DataTypes.UUID, allowNull: false },
    storekeeperUserId: { type: DataTypes.UUID, allowNull: false },
    requestNo: { type: DataTypes.STRING(30), allowNull: false }, // SFR-001 (kwa project)
    purpose: { type: DataTypes.STRING(500), allowNull: false },
    neededBy: { type: DataTypes.DATEONLY, allowNull: true },
    totalAmount: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 },
    status: { type: DataTypes.ENUM(...REQUEST_STATUS), defaultValue: "Pending" },
    notes: { type: DataTypes.TEXT, allowNull: true },
    requestedById: { type: DataTypes.UUID, allowNull: true },
    reviewedById: { type: DataTypes.UUID, allowNull: true },
    reviewedAt: { type: DataTypes.DATE, allowNull: true },
    reviewComment: { type: DataTypes.TEXT, allowNull: true },
  },
  {
    tableName: "site_fund_requests",
    indexes: [{ unique: true, fields: ["projectId", "requestNo"], name: "site_fund_requests_project_no_unique" }],
  },
);

const SiteFundRequestItem = sequelize.define(
  "SiteFundRequestItem",
  {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    requestId: { type: DataTypes.UUID, allowNull: false },
    type: { type: DataTypes.ENUM(...ITEM_TYPES), allowNull: false },
    // technician: fundi + kazi (job rate) + quantity × rate
    technicianId: { type: DataTypes.UUID, allowNull: true },
    jobRateId: { type: DataTypes.UUID, allowNull: true },
    quantity: { type: DataTypes.DECIMAL(15, 2), allowNull: true },
    unitRate: { type: DataTypes.DECIMAL(15, 2), allowNull: true },
    // supplier: supplier + invoice (hiari) / reference
    supplierId: { type: DataTypes.UUID, allowNull: true },
    invoiceId: { type: DataTypes.UUID, allowNull: true },
    reference: { type: DataTypes.STRING(100), allowNull: true },
    // expense: category
    categoryId: { type: DataTypes.UUID, allowNull: true },
    description: { type: DataTypes.STRING(500), allowNull: false },
    amount: { type: DataTypes.DECIMAL(15, 2), allowNull: false },
  },
  { tableName: "site_fund_request_items" },
);

module.exports = { SiteFundRequest, SiteFundRequestItem, REQUEST_STATUS, ITEM_TYPES };
