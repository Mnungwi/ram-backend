const { DataTypes } = require("sequelize");
const { sequelize } = require("../config/database");

// ─── EVENTS & ACTIVITY LOG ───────────────────────────────────────────────────
// Event (kikao, ukaguzi, delivery, deadline, kazi...) kwenye kalenda. Kinaweza
// kuwa cha project fulani au cha jumla, kupewa watu (assignees) na tarehe ya
// mwisho. Kila event ina "activity log": maelekezo, maoni (+ majibu), hatua
// zilizochukuliwa (zinaweza kuwa na viambatisho vipya au vilivyopo tayari).
const EVENT_TYPES = ["meeting", "site_visit", "inspection", "delivery", "deadline", "task", "reminder", "other"];
const EVENT_PRIORITIES = ["low", "normal", "high", "urgent"];
const EVENT_STATUS = ["scheduled", "in_progress", "completed", "cancelled"];
const EVENT_VISIBILITY = ["team", "participants"]; // team = wote wenye kuona project; participants = mwandaaji + assignees
const LOG_KINDS = ["instruction", "comment", "action", "status", "system"];
const ASSIGNEE_STATUS = ["pending", "acknowledged", "done"];
// Nafasi ya mtu kwenye event: assignee = amepewa kazi; participant = mshiriki (anaona, anatoa maoni);
// viewer = mwanatimu aliyechaguliwa kuona event (visibility "team" + audience "selected")
const MEMBER_ROLES = ["assignee", "participant", "viewer"];
const EVENT_AUDIENCE = ["all", "selected"]; // kwa visibility "team": timu yote au waliochaguliwa tu

const Event = sequelize.define(
  "Event",
  {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    projectId: { type: DataTypes.UUID, allowNull: true },
    title: { type: DataTypes.STRING(200), allowNull: false },
    type: { type: DataTypes.ENUM(...EVENT_TYPES), allowNull: false, defaultValue: "task" },
    description: { type: DataTypes.TEXT, allowNull: true }, // maelekezo makuu
    location: { type: DataTypes.STRING(200), allowNull: true },
    startAt: { type: DataTypes.DATE, allowNull: false },
    endAt: { type: DataTypes.DATE, allowNull: true },
    allDay: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    dueAt: { type: DataTypes.DATE, allowNull: true }, // tarehe ya mwisho ya kutekeleza
    priority: { type: DataTypes.ENUM(...EVENT_PRIORITIES), allowNull: false, defaultValue: "normal" },
    status: { type: DataTypes.ENUM(...EVENT_STATUS), allowNull: false, defaultValue: "scheduled" },
    visibility: { type: DataTypes.ENUM(...EVENT_VISIBILITY), allowNull: false, defaultValue: "team" },
    audience: { type: DataTypes.ENUM(...EVENT_AUDIENCE), allowNull: false, defaultValue: "all" },
    color: { type: DataTypes.STRING(20), allowNull: true },
    createdById: { type: DataTypes.UUID, allowNull: true },
    completedAt: { type: DataTypes.DATE, allowNull: true },
  },
  {
    tableName: "events",
    indexes: [{ fields: ["startAt"] }, { fields: ["projectId"] }, { fields: ["dueAt"] }],
  },
);

const EventAssignee = sequelize.define(
  "EventAssignee",
  {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    eventId: { type: DataTypes.UUID, allowNull: false },
    userId: { type: DataTypes.UUID, allowNull: false },
    role: { type: DataTypes.ENUM(...MEMBER_ROLES), allowNull: false, defaultValue: "assignee" },
    status: { type: DataTypes.ENUM(...ASSIGNEE_STATUS), allowNull: false, defaultValue: "pending" },
    respondedAt: { type: DataTypes.DATE, allowNull: true },
  },
  {
    tableName: "event_assignees",
    indexes: [{ unique: true, fields: ["eventId", "userId"], name: "event_assignees_event_user_unique" }],
  },
);

const EventLog = sequelize.define(
  "EventLog",
  {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    eventId: { type: DataTypes.UUID, allowNull: false },
    parentId: { type: DataTypes.UUID, allowNull: true }, // jibu la maoni
    kind: { type: DataTypes.ENUM(...LOG_KINDS), allowNull: false, defaultValue: "comment" },
    body: { type: DataTypes.TEXT, allowNull: true },
    meta: { type: DataTypes.JSON, allowNull: true }, // k.m. { from, to } kwa status
    userId: { type: DataTypes.UUID, allowNull: true },
    editedAt: { type: DataTypes.DATE, allowNull: true },
  },
  { tableName: "event_logs", indexes: [{ fields: ["eventId", "createdAt"] }, { fields: ["parentId"] }] },
);

// Kiambatisho kilichopo tayari (kwenye rekodi nyingine) kinachorejelewa na hatua/maoni
const EventAttachmentRef = sequelize.define(
  "EventAttachmentRef",
  {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    eventId: { type: DataTypes.UUID, allowNull: false },
    logId: { type: DataTypes.UUID, allowNull: false },
    attachmentId: { type: DataTypes.UUID, allowNull: false },
    createdById: { type: DataTypes.UUID, allowNull: true },
  },
  {
    tableName: "event_attachment_refs",
    indexes: [
      { unique: true, fields: ["logId", "attachmentId"], name: "event_attachment_refs_log_att_unique" },
      { fields: ["attachmentId"] },
    ],
  },
);

module.exports = {
  Event,
  EventAssignee,
  EventLog,
  EventAttachmentRef,
  EVENT_TYPES,
  EVENT_PRIORITIES,
  EVENT_STATUS,
  EVENT_VISIBILITY,
  LOG_KINDS,
  ASSIGNEE_STATUS,
  MEMBER_ROLES,
  EVENT_AUDIENCE,
};
