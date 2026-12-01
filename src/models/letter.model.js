const { DataTypes } = require("sequelize");
const { sequelize } = require("../config/database");

const STATUS_VALUES = ["Draft", "Pending Approval", "Pending Signature", "Approved", "Sent", "Archived"];

const OfficialLetter = sequelize.define(
  "OfficialLetter",
  {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    projectId: { type: DataTypes.UUID, allowNull: true }, // hiari — barua zinaweza kuwa za jumla, si za project moja
    senderId: { type: DataTypes.UUID, allowNull: true },
    recipientId: { type: DataTypes.UUID, allowNull: true },

    letterNo: { type: DataTypes.STRING(50), allowNull: true, unique: 'letters_no_unique' },
    subject: { type: DataTypes.STRING(500), allowNull: false },
    subTitle: { type: DataTypes.STRING(500), allowNull: true },
    body: { type: DataTypes.TEXT("long"), allowNull: false },

    // ── SENDER ──
    senderName: { type: DataTypes.STRING(255), allowNull: true },
    senderPosition: { type: DataTypes.STRING(255), allowNull: true },
    senderOrganization: { type: DataTypes.STRING(255), allowNull: true },
    senderEmail: { type: DataTypes.STRING(255), allowNull: true },

    // ── RECIPIENT ──
    recipientName: { type: DataTypes.STRING(255), allowNull: true },
    recipientPosition: { type: DataTypes.STRING(255), allowNull: true },
    recipientOrganization: { type: DataTypes.STRING(255), allowNull: true },
    recipientEmail: { type: DataTypes.STRING(255), allowNull: true },

    // ── CC (JSON: [{ name, email }]) ──
    ccList: { type: DataTypes.JSON, allowNull: true, defaultValue: [] },

    // ── ATTACHMENT (hiari, faili moja au zaidi) ──
    attachmentFileName: { type: DataTypes.STRING(255), allowNull: true },
    attachmentFilePath: { type: DataTypes.STRING(500), allowNull: true },
    attachments: { type: DataTypes.JSON, allowNull: true, defaultValue: [] },

    letterDate: {
      type: DataTypes.DATEONLY,
      allowNull: true
    },
    priority: {
      type: DataTypes.ENUM("low", "normal", "high", "urgent"),
      defaultValue: "normal"
    },
    type: {
      type: DataTypes.ENUM("incoming", "outgoing", "internal", "memo"),
      defaultValue: "outgoing"
    },
    status: { type: DataTypes.ENUM(...STATUS_VALUES), defaultValue: "Draft" },

    createdById: { type: DataTypes.UUID, allowNull: true },
    approvedById: { type: DataTypes.UUID, allowNull: true },
    approvedAt: { type: DataTypes.DATE, allowNull: true },
    sentById: { type: DataTypes.UUID, allowNull: true },
    sentAt: { type: DataTypes.DATE, allowNull: true },

    // ── FORWARD FOR SIGNATURE (secretary drafts, boss/another user reviews & signs) ──
    forwardedToId: { type: DataTypes.UUID, allowNull: true },
    forwardedById: { type: DataTypes.UUID, allowNull: true },
    forwardedAt: { type: DataTypes.DATE, allowNull: true },

    // ── FOLLOW-UP (urgent letters) ──
    // An urgent letter gets a due date; if nothing is recorded by then
    // (e.g. an IPC letter not paid / no reply received) the follow-up job
    // (services/letterFollowUp.js) alerts the people involved and puts a
    // follow-up event on the calendar, repeating until action is recorded.
    dueDate: { type: DataTypes.DATEONLY, allowNull: true },
    followUpStatus: { type: DataTypes.ENUM("none", "pending", "done"), allowNull: false, defaultValue: "none" },
    actionTakenAt: { type: DataTypes.DATE, allowNull: true },
    actionTakenById: { type: DataTypes.UUID, allowNull: true },
    actionNote: { type: DataTypes.TEXT, allowNull: true },
    followUpEventId: { type: DataTypes.UUID, allowNull: true },
    followUpAlertedAt: { type: DataTypes.DATE, allowNull: true },
    followUpAlertCount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },

    // ── DISPATCH (recorded after the letter physically left the office) ──
    // The dispatched copy itself (signed/stamped copy, courier slip,
    // acknowledgement) is an attachment with entityType "letter_dispatch".
    dispatchedAt: { type: DataTypes.DATEONLY, allowNull: true },
    dispatchMethod: { type: DataTypes.STRING(50), allowNull: true }, // hand delivery, courier, post, email…
    dispatchReceivedBy: { type: DataTypes.STRING(200), allowNull: true }, // who received it at the other end
    dispatchNote: { type: DataTypes.TEXT, allowNull: true },
    dispatchRecordedById: { type: DataTypes.UUID, allowNull: true },

    emailMessageId: { type: DataTypes.STRING(255), allowNull: true }, // ID ya email iliyotumwa (kwa rejea)
    emailError: { type: DataTypes.TEXT, allowNull: true }, // kama kutuma kulishindikana

    // ── VIRTUALS FOR FRONTEND COMPATIBILITY ──
    fromName: {
      type: DataTypes.VIRTUAL,
      get() {
        return this.getDataValue("senderName") || (this.sender ? `${this.sender.firstName} ${this.sender.lastName}` : "");
      }
    },
    fromTitle: {
      type: DataTypes.VIRTUAL,
      get() {
        return this.getDataValue("senderPosition") || (this.sender ? this.sender.jobTitle : "");
      }
    },
    fromOrg: {
      type: DataTypes.VIRTUAL,
      get() {
        return this.getDataValue("senderOrganization") || (this.sender ? this.sender.department : "");
      }
    },
    toName: {
      type: DataTypes.VIRTUAL,
      get() {
        return this.getDataValue("recipientName") || (this.recipient ? this.recipient.name : "");
      }
    },
    toTitle: {
      type: DataTypes.VIRTUAL,
      get() {
        return this.getDataValue("recipientPosition") || (this.recipient ? this.recipient.jobTitle : "");
      }
    },
    toOrg: {
      type: DataTypes.VIRTUAL,
      get() {
        return this.getDataValue("recipientOrganization") || (this.recipient ? this.recipient.organization : "");
      }
    },
    toEmail: {
      type: DataTypes.VIRTUAL,
      get() {
        return this.getDataValue("recipientEmail") || (this.recipient ? this.recipient.email : "");
      }
    },
    ccRecipients: {
      type: DataTypes.VIRTUAL,
      get() {
        return this.getDataValue("ccList") || [];
      },
      set(val) {
        this.setDataValue("ccList", val);
      }
    }
  },
  { tableName: "official_letters" },
);

// Raw SQL migrations za official_letters.
// ZAMANI zilikuwa "fire-and-forget" (sequelize.query bila await) wakati model
// inapopakiwa — zilikimbia SAMBAMBA na sequelize.sync({ alter: true }) ya
// server.js na kusababisha "ER_LOCK_DEADLOCK" (server ikaanguka kwa bahati
// mbaya ya muda). Sasa ni function moja inayoendeshwa kwa mpangilio na
// server.js huisubiri (await) KABLA ya sync. Kila hatua ni idempotent.
async function migrateOfficialLetters() {
  const run = async (sql, onError) => {
    try {
      await sequelize.query(sql);
      return true;
    } catch (err) {
      if (onError) onError(err);
      return false;
    }
  };

  // 'type' column
  if (
    await run("ALTER TABLE official_letters ADD COLUMN type ENUM('incoming', 'outgoing', 'internal', 'memo') DEFAULT 'outgoing';", (err) => {
      if (err.parent && err.parent.errno === 1060) console.log("ℹ️ official_letters: type column already exists.");
      else if (!(err.parent && err.parent.errno === 1146)) console.error("⚠️ official_letters type column migration failed:", err.message);
    })
  ) {
    console.log("✅ official_letters: type column has been migrated successfully.");
  }

  // 'letterDate' na 'priority'
  await run("ALTER TABLE official_letters ADD COLUMN letterDate DATE NULL;");
  await run("ALTER TABLE official_letters ADD COLUMN priority ENUM('low', 'normal', 'high', 'urgent') DEFAULT 'normal';");

  // Widen status enum to include 'Pending Signature' (forward-for-signature workflow)
  if (
    await run(
      "ALTER TABLE official_letters MODIFY COLUMN status ENUM('Draft','Pending Approval','Pending Signature','Approved','Sent','Archived') DEFAULT 'Draft';",
      (err) => {
        if (!(err.parent && err.parent.errno === 1146)) console.error("⚠️ official_letters status enum migration failed:", err.message);
      },
    )
  ) {
    console.log("✅ official_letters: status enum widened to include 'Pending Signature'.");
  }

  // Forward-for-signature columns — collation MUST match users.id (utf8mb4_bin) or the
  // belongsTo(User) foreign key Sequelize adds on sync({alter:true}) fails with errno 150.
  await run("ALTER TABLE official_letters ADD COLUMN forwardedToId CHAR(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL;");
  await run("ALTER TABLE official_letters ADD COLUMN forwardedById CHAR(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL;");
  await run("ALTER TABLE official_letters ADD COLUMN forwardedAt DATETIME NULL;");
  // One-time repair for columns already created (on servers that ran the migration
  // before this collation fix) — MODIFY is a no-op if already correct.
  await run("ALTER TABLE official_letters MODIFY COLUMN forwardedToId CHAR(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL;");
  await run("ALTER TABLE official_letters MODIFY COLUMN forwardedById CHAR(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL;");
}

// ─── LETTER COMMENT (notes left when signing / forwarding / reviewing) ─────────
const LetterComment = sequelize.define(
  "LetterComment",
  {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    letterId: { type: DataTypes.UUID, allowNull: false },
    userId: { type: DataTypes.UUID, allowNull: true },
    type: {
      type: DataTypes.ENUM("note", "sign", "forward"),
      defaultValue: "note",
    },
    comment: { type: DataTypes.TEXT, allowNull: false },
  },
  {
    tableName: "letter_comments",
    updatedAt: false,
    // Match users.id / official_letters.id (utf8mb4_bin) so the FK constraints
    // Sequelize adds on sync({alter:true}) don't fail with errno 150.
    charset: "utf8mb4",
    collate: "utf8mb4_bin",
  },
);

module.exports = { OfficialLetter, LetterComment, STATUS_VALUES, migrateOfficialLetters };
