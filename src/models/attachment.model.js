const { DataTypes } = require("sequelize");
const { sequelize } = require("../config/database");

// ─── ATTACHMENT (generic) ────────────────────────────────────────────────────
// Faili lililoambatishwa kwenye rekodi yoyote: entityType + entityId
// (mf. "invoice" + invoice.id). Aina zinazoruhusiwa na ruhusa zake ziko
// kwenye controllers/attachmentController.js (ENTITIES).
const Attachment = sequelize.define(
  "Attachment",
  {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    projectId: { type: DataTypes.UUID, allowNull: true },
    entityType: { type: DataTypes.STRING(50), allowNull: false },
    entityId: { type: DataTypes.UUID, allowNull: false },
    fileName: { type: DataTypes.STRING(255), allowNull: false }, // jina la asili
    storedName: { type: DataTypes.STRING(255), allowNull: false }, // jina kwenye disk
    mimeType: { type: DataTypes.STRING(150), allowNull: true },
    fileSize: { type: DataTypes.INTEGER, allowNull: true },
    description: { type: DataTypes.STRING(255), allowNull: true },
    category: { type: DataTypes.STRING(80), allowNull: true }, // aina ya nyaraka: mf. "Invoice copy", "Bank slip"
    uploadedById: { type: DataTypes.UUID, allowNull: true },
  },
  {
    tableName: "attachments",
    indexes: [{ fields: ["entityType", "entityId"], name: "attachments_entity_idx" }],
  },
);

module.exports = { Attachment };
