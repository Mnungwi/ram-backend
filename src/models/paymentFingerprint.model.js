const { DataTypes } = require("sequelize");
const { sequelize } = require("../config/database");

const FINGERS = [
  "right_thumb", "right_index", "right_middle", "right_ring", "right_little",
  "left_thumb", "left_index", "left_middle", "left_ring", "left_little",
];

// Fingerprint evidence attached to a payment.
//  - purpose "payment":      captured from the recipient at the moment of payment
//  - purpose "verification": re-captured later (e.g. recipient disputes being paid)
//                            and compared against the original "payment" capture
// Images live in private_uploads/fingerprints and are only served through an
// authenticated route — never through the public /uploads static mount.
const PaymentFingerprint = sequelize.define(
  "PaymentFingerprint",
  {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    paymentId: { type: DataTypes.UUID, allowNull: false },
    technicianId: { type: DataTypes.UUID, allowNull: true }, // recipient at capture time
    purpose: { type: DataTypes.ENUM("payment", "verification"), allowNull: false },
    finger: { type: DataTypes.ENUM(...FINGERS), allowNull: false },
    source: { type: DataTypes.ENUM("camera", "usb_scanner"), allowNull: false },
    imageFilename: { type: DataTypes.STRING(255), allowNull: false },
    imageHash: { type: DataTypes.STRING(64), allowNull: false }, // sha256, tamper evidence
    template: { type: DataTypes.TEXT("long"), allowNull: true }, // scanner ISO template (base64)
    quality: { type: DataTypes.INTEGER, allowNull: true },
    // verification only
    matchScore: { type: DataTypes.FLOAT, allowNull: true }, // SourceAFIS score from fingerprint-matcher
    matched: { type: DataTypes.BOOLEAN, allowNull: true }, // null = awaiting human review
    reviewNotes: { type: DataTypes.TEXT, allowNull: true },
    reviewedById: { type: DataTypes.UUID, allowNull: true },
    reviewedAt: { type: DataTypes.DATE, allowNull: true },
    capturedById: { type: DataTypes.UUID, allowNull: false },
  },
  {
    tableName: "payment_fingerprints",
    indexes: [{ fields: ["paymentId", "purpose"] }],
  },
);

module.exports = { PaymentFingerprint, FINGERS };
