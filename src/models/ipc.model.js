const { DataTypes } = require("sequelize");
const { sequelize } = require("../config/database");

// ─── INTERIM PAYMENT CERTIFICATE (IPC) ───────────────────────────────────────
// Cheti cha malipo ya awamu kinachothibitishwa na consultant/mteja. Kiasi
// (retention, VAT, net) kinakokotolewa na backend (ipcController.compute).
const IPC_STATUS = ["Draft", "Submitted", "Certified", "Partially Paid", "Paid", "Rejected"];

const PaymentCertificate = sequelize.define(
  "PaymentCertificate",
  {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    projectId: { type: DataTypes.UUID, allowNull: false },
    ipcNo: { type: DataTypes.STRING(50), allowNull: false }, // e.g. IPC-01
    description: { type: DataTypes.STRING(500), allowNull: true },
    periodFrom: { type: DataTypes.DATEONLY, allowNull: true },
    periodTo: { type: DataTypes.DATEONLY, allowNull: true },
    submittedDate: { type: DataTypes.DATEONLY, allowNull: true },
    certifiedDate: { type: DataTypes.DATEONLY, allowNull: true },
    certifiedBy: { type: DataTypes.STRING(255), allowNull: true }, // consultant / engineer

    workDone: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 }, // thamani ya kazi kwa kipindi hiki
    materialsOnSite: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 },
    retentionPct: { type: DataTypes.DECIMAL(5, 2), allowNull: false, defaultValue: 10 },
    retentionAmount: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 },
    retentionRelease: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 },
    advanceRecovery: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 },
    otherDeductions: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 },
    vatPct: { type: DataTypes.DECIMAL(5, 2), allowNull: false, defaultValue: 0 },
    vatAmount: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 },
    netAmount: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 },

    status: { type: DataTypes.ENUM(...IPC_STATUS), defaultValue: "Draft" },
    notes: { type: DataTypes.TEXT, allowNull: true },
    createdById: { type: DataTypes.UUID, allowNull: true },
  },
  {
    tableName: "payment_certificates",
    indexes: [{ unique: true, fields: ["projectId", "ipcNo"], name: "payment_certificates_project_no_unique" }],
  },
);

// ─── IPC RECEIPT (malipo yaliyopokelewa kutoka kwa mteja kwa IPC) ─────────────
const IPCReceipt = sequelize.define(
  "IPCReceipt",
  {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    ipcId: { type: DataTypes.UUID, allowNull: false },
    amount: { type: DataTypes.DECIMAL(15, 2), allowNull: false },
    date: { type: DataTypes.DATEONLY, allowNull: false },
    method: { type: DataTypes.STRING(50), allowNull: true }, // Bank transfer, Cheque, ...
    reference: { type: DataTypes.STRING(100), allowNull: true },
    notes: { type: DataTypes.TEXT, allowNull: true },
    createdById: { type: DataTypes.UUID, allowNull: true },
  },
  { tableName: "ipc_receipts" },
);

module.exports = { PaymentCertificate, IPCReceipt, IPC_STATUS };
