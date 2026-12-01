const { DataTypes } = require("sequelize");
const { sequelize } = require("../config/database");

// ─── MATERIAL BUDGET (kila material na kiasi chake kilichopangwa kwa project) ──
// "Used" haihifadhiwi hapa — inakokotolewa kutoka LPO items (productId) ambazo
// hazijafutwa (cancelled), ili requisition/LPO mpya ziweze kulinganishwa na budget.
const MaterialBudget = sequelize.define(
  "MaterialBudget",
  {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    projectId: { type: DataTypes.UUID, allowNull: false },
    productId: { type: DataTypes.UUID, allowNull: false }, // -> Product.id
    unit: { type: DataTypes.STRING(50), allowNull: true },
    quantity: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 },
    unitPrice: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 }, // current unit price
    notes: { type: DataTypes.TEXT, allowNull: true },
    createdById: { type: DataTypes.UUID, allowNull: true },
  },
  {
    tableName: "material_budgets",
    indexes: [{ unique: true, fields: ["projectId", "productId"], name: "material_budgets_project_product_unique" }],
  },
);

// ─── JOB RATE (kazi za ujenzi — general, zinatumika kwa kila project) ─────────
// mfano: "Kujenga tofali" — unit: "Tofali" — unitPrice: 300
const JobRate = sequelize.define(
  "JobRate",
  {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    title: { type: DataTypes.STRING(255), allowNull: false },
    code: { type: DataTypes.STRING(50), allowNull: true },
    category: { type: DataTypes.STRING(100), allowNull: true }, // e.g. Masonry, Plastering
    unitId: { type: DataTypes.UUID, allowNull: true }, // -> Unit.id
    unit: { type: DataTypes.STRING(50), allowNull: false }, // jina la unit of measure (limehifadhiwa moja kwa moja)
    unitPrice: { type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 },
    description: { type: DataTypes.TEXT, allowNull: true },
    isActive: { type: DataTypes.BOOLEAN, defaultValue: true },
  },
  { tableName: "job_rates" },
);

module.exports = { MaterialBudget, JobRate };
