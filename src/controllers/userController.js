const { Op } = require('sequelize');
const crypto = require('crypto');
const validator = require('validator');
const { User, Role, Permission, UserRole, UserPermission } = require('../models/index');

// Normalise an email the SAME way the login route does (express-validator's
// .normalizeEmail() runs `validator.normalizeEmail` with its defaults, which
// lower-cases the address and applies provider-specific rules). Admin-created
// users were stored with the raw typed casing, so a user created as
// "Ahmed.Said@Gmail.com" could never log in (login normalises the typed
// email to "ahmedsaid@gmail.com" and finds no match).
const normaliseEmail = (raw) => {
  const trimmed = String(raw || '').trim();
  return validator.normalizeEmail(trimmed) || trimmed.toLowerCase();
};
const { resolveUserPermissions } = require('../utils/permissionResolver');
const { successResponse, errorResponse, paginatedResponse, getPagination } = require('../utils/response');
const { audit } = require('../utils/audit');
const { sendMail } = require('../utils/mailer');
const { getBrandName } = require('../utils/branding');
const sysAdmin = require('../utils/systemAdmin');

// a System Admin is managed by himself only
const targetBlocked = async (req, res, userId) => {
  const msg = await sysAdmin.checkTarget(req.userId, userId);
  if (msg) { errorResponse(res, msg, 403); return true; }
  return false;
};

const listUsers = async (req, res, next) => {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const { search, isActive } = req.query;

    const where = {};
    if (search) {
      where[Op.or] = [
        { firstName: { [Op.like]: `%${search}%` } },
        { lastName:  { [Op.like]: `%${search}%` } },
        { email:     { [Op.like]: `%${search}%` } },
      ];
    }
    if (isActive !== undefined) where.isActive = isActive === 'true';
    if (!(await sysAdmin.isSystemAdmin(req.userId))) {
      const { sequelize } = require('../config/database');
      where.id = { [Op.notIn]: sequelize.literal(
        "(SELECT ur.userId FROM user_roles ur JOIN roles r ON r.id = ur.roleId WHERE r.slug = 'system_admin')") };
    }

    const { count, rows } = await User.findAndCountAll({
      where,
      // projectId tells company-wide roles from roles on one project only
      include: [{ model: Role, as: 'roles', through: { attributes: ['projectId'] } }],
      // 'id' as a tiebreaker: many seeded users share the exact same createdAt
      // (down to the second) — without a stable secondary sort, MySQL's tie
      // order isn't guaranteed between paginated queries, so the same user
      // can appear to "repeat" across pages/refreshes.
      order: [['createdAt', 'DESC'], ['id', 'ASC']],
      limit,
      offset,
      distinct: true, // without this, a user with 2+ roles is counted/rowed once per role (duplicate rows + inflated pagination)
    });

    return paginatedResponse(res, rows, count, page, limit);
  } catch (err) {
    next(err);
  }
};

const getUser = async (req, res, next) => {
  try {
    const user = await User.findByPk(req.params.userId, {
      include: [{ model: Role, as: 'roles', through: { attributes: [] } }],
    });
    if (!user) return errorResponse(res, 'User not found', 404);
    if (await targetBlocked(req, res, user.id)) return;

    const perms = await resolveUserPermissions(user.id);
    return successResponse(res, { user, permissions: Array.from(perms) });
  } catch (err) {
    next(err);
  }
};

const createUser = async (req, res, next) => {
  try {
    const { firstName, lastName, password, phone, jobTitle, department, roleIds } = req.body;
    const email = normaliseEmail(req.body.email);
    if (!email || !validator.isEmail(email)) return errorResponse(res, 'A valid email is required', 400);
    if (!password || String(password).length < 8) {
      return errorResponse(res, 'Password must be at least 8 characters', 400);
    }

    const existing = await User.unscoped().findOne({ where: { email } });
    if (existing) return errorResponse(res, 'Email already exists', 409);
    const roleMsg = await sysAdmin.checkRoleChange(req.userId, null, roleIds || []);
    if (roleMsg) return errorResponse(res, roleMsg, 403);

    // The admin sets this initial password, so the new user must change it
    // on their first login (same as after an admin password reset). The
    // /force-change-password guard + route already exist on the frontend.
    const user = await User.create({ firstName, lastName, email, password, phone, jobTitle, department, mustChangePassword: true });

    // Assign roles
    if (roleIds && roleIds.length > 0) {
      const roles = await Role.findAll({ where: { id: roleIds } });
      const entries = roles.map(r => ({ userId: user.id, roleId: r.id, assignedById: req.userId }));
      await UserRole.bulkCreate(entries, { ignoreDuplicates: true });
    }

    await audit({ userId: req.userId, action: 'create_user', resource: 'user', resourceId: user.id, newValues: { email }, req });
    return successResponse(res, { user }, 'User created', 201);
  } catch (err) {
    next(err);
  }
};

const updateUser = async (req, res, next) => {
  try {
    const { userId } = req.params;
    const user = await User.findByPk(userId);
    if (!user) return errorResponse(res, 'User not found', 404);
    if (await targetBlocked(req, res, userId)) return;

    const allowed = ['firstName', 'lastName', 'phone', 'jobTitle', 'department', 'isActive'];
    const updates = {};
    allowed.forEach(f => { if (req.body[f] !== undefined) updates[f] = req.body[f]; });

    // email: valid, not taken by another account
    if (req.body.email !== undefined) {
      const email = normaliseEmail(req.body.email);
      if (!email || !validator.isEmail(email)) return errorResponse(res, 'A valid email is required', 400);
      if (email !== user.email) {
        // the System Admin account is tied to SYSTEM_ADMIN_EMAIL
        if (await sysAdmin.isSystemAdmin(userId)) return errorResponse(res, 'The System Admin email cannot be changed here.', 403);
        const taken = await User.unscoped().findOne({ where: { email, id: { [Op.ne]: userId } } });
        if (taken) return errorResponse(res, 'This email is already used by another user', 409);
        updates.email = email;
      }
    }

    const old = user.toJSON();
    await User.update(updates, { where: { id: userId } });

    await audit({ userId: req.userId, action: 'update_user', resource: 'user', resourceId: userId, oldValues: old, newValues: updates, req });
    return successResponse(res, { user: await User.findByPk(userId) }, 'User updated');
  } catch (err) {
    next(err);
  }
};

const deleteUser = async (req, res, next) => {
  try {
    const user = await User.findByPk(req.params.userId);
    if (!user) return errorResponse(res, 'User not found', 404);
    if (user.id === req.userId) return errorResponse(res, 'Cannot delete your own account', 400);
    if (await targetBlocked(req, res, user.id)) return;

    await User.update({ isActive: false }, { where: { id: req.params.userId } });
    await audit({ userId: req.userId, action: 'delete_user', resource: 'user', resourceId: req.params.userId, req });
    return successResponse(res, null, 'User deactivated');
  } catch (err) {
    next(err);
  }
};

const activateUser = async (req, res, next) => {
  try {
    const user = await User.findByPk(req.params.userId);
    if (!user) return errorResponse(res, 'User not found', 404);
    if (await targetBlocked(req, res, user.id)) return;

    await User.update({ isActive: true }, { where: { id: req.params.userId } });
    await audit({ userId: req.userId, action: 'activate_user', resource: 'user', resourceId: req.params.userId, req });
    return successResponse(res, { user: await User.findByPk(req.params.userId) }, 'User activated');
  } catch (err) {
    next(err);
  }
};

// Admin-triggered password reset — generates a temporary password, forces the
// user to change it on next login, and emails it to them.
const adminResetPassword = async (req, res, next) => {
  try {
    const { userId } = req.params;
    const user = await User.unscoped().findOne({ where: { id: userId } });
    if (!user) return errorResponse(res, 'User not found', 404);
    if (await targetBlocked(req, res, userId)) return;

    const tempPassword = crypto.randomBytes(6).toString('base64url'); // e.g. "aZ3-k9Qp2x"

    await User.update(
      { password: tempPassword, mustChangePassword: true, refreshToken: null },
      { where: { id: userId }, individualHooks: true },
    );

    let emailSent = false;
    try {
      const brand = await getBrandName();
      await sendMail({
        to: user.email,
        subject: `Your ${brand} password has been reset`,
        html: `
          <p>Hi ${user.firstName},</p>
          <p>An administrator has reset your password. Your temporary password is:</p>
          <p style="font-size:18px;font-weight:bold;letter-spacing:1px">${tempPassword}</p>
          <p>You will be required to set a new password the next time you log in.</p>
        `,
      });
      emailSent = true;
    } catch (mailErr) {
      console.error('adminResetPassword: failed to send email —', mailErr.message);
    }

    await audit({ userId: req.userId, action: 'admin_reset_password', resource: 'user', resourceId: userId, req });

    return successResponse(
      res,
      { emailSent, ...(emailSent ? {} : { tempPassword }) },
      emailSent
        ? 'Temporary password generated and emailed to the user'
        : 'Temporary password generated, but email delivery failed — share it with the user manually',
    );
  } catch (err) {
    next(err);
  }
};

// ─── ROLE ASSIGNMENT ──────────────────────────────────────────────────────────

const assignRoles = async (req, res, next) => {
  try {
    const { userId } = req.params;
    const { roleIds, projectId } = req.body;

    const user = await User.findByPk(userId);
    if (!user) return errorResponse(res, 'User not found', 404);

    const roles = await Role.findAll({ where: { id: roleIds } });
    if (roles.length !== roleIds.length) return errorResponse(res, 'One or more roles not found', 404);
    // only the System Admin gives / removes Super Admin (and System Admin)
    const roleMsg = await sysAdmin.checkRoleChange(req.userId, userId, roleIds, projectId || null);
    if (roleMsg) return errorResponse(res, roleMsg, 403);

    // Remove existing roles for this scope
    await UserRole.destroy({ where: { userId, projectId: projectId || null } });

    // Re-assign
    const entries = roles.map(r => ({ userId, roleId: r.id, projectId: projectId || null, assignedById: req.userId }));
    await UserRole.bulkCreate(entries);

    await audit({ userId: req.userId, action: 'assign_roles', resource: 'user', resourceId: userId, newValues: { roleIds, projectId }, req });
    return successResponse(res, null, 'Roles assigned successfully');
  } catch (err) {
    next(err);
  }
};

// ─── DIRECT PERMISSION OVERRIDE ───────────────────────────────────────────────

const setDirectPermissions = async (req, res, next) => {
  try {
    const { userId } = req.params;
    if (await targetBlocked(req, res, userId)) return;
    const { permissions, projectId } = req.body;
    // permissions: [{ permissionId, type: 'grant'|'deny' }]

    const user = await User.findByPk(userId);
    if (!user) return errorResponse(res, 'User not found', 404);

    // Clear existing direct perms for this scope
    await UserPermission.destroy({ where: { userId, projectId: projectId || null } });

    if (permissions && permissions.length > 0) {
      const entries = permissions.map(p => ({
        userId,
        permissionId: p.permissionId,
        projectId: projectId || null,
        type: p.type || 'grant',
        grantedById: req.userId,
      }));
      await UserPermission.bulkCreate(entries, { ignoreDuplicates: true });
    }

    await audit({ userId: req.userId, action: 'set_direct_permissions', resource: 'user', resourceId: userId, newValues: { permissions, projectId }, req });
    return successResponse(res, null, 'Permissions updated');
  } catch (err) {
    next(err);
  }
};

const getUserPermissions = async (req, res, next) => {
  try {
    const { userId } = req.params;
    const { projectId } = req.query;

    const user = await User.findByPk(userId);
    if (!user) return errorResponse(res, 'User not found', 404);

    const perms = await resolveUserPermissions(userId, projectId || null);
    return successResponse(res, { userId, permissions: Array.from(perms) });
  } catch (err) {
    next(err);
  }
};

// ── Permanent delete (Super Admin only) ─────────────────────────────────────
const isSuperAdmin = async (userId) => {
  const { sequelize } = require('../config/database');
  const [rows] = await sequelize.query(
    "SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.roleId WHERE ur.userId = ? AND ur.projectId IS NULL AND r.slug IN ('super_admin', 'system_admin') LIMIT 1",
    { replacements: [userId] });
  return rows.length > 0;
};

const permanentGuard = async (req, user) => {
  if (!(await isSuperAdmin(req.userId))) return 'Only a Super Admin can delete a user permanently.';
  if (user.id === req.userId) return 'You cannot delete your own account.';
  const sysMsg = await sysAdmin.checkTarget(req.userId, user.id);
  if (sysMsg) return sysMsg;
  if (await isSuperAdmin(user.id)) {
    const { sequelize } = require('../config/database');
    const [[{ n }]] = await sequelize.query(
      "SELECT COUNT(DISTINCT ur.userId) AS n FROM user_roles ur JOIN roles r ON r.id = ur.roleId JOIN users u ON u.id = ur.userId WHERE r.slug = 'super_admin' AND ur.projectId IS NULL AND u.isActive = 1");
    if (Number(n) <= 1) return 'This is the last Super Admin — it cannot be deleted.';
  }
  return null;
};

// GET /api/users/:userId/delete-check — the records that must be handed over
const permanentDeleteCheck = async (req, res, next) => {
  try {
    const user = await User.findByPk(req.params.userId);
    if (!user) return errorResponse(res, 'User not found', 404);
    const blocked = await permanentGuard(req, user);
    const { history } = await require('../services/userDelete').deleteCheck(user.id);
    return successResponse(res, { blocked, history: history.map(({ key, label, count }) => ({ key, label, count })) });
  } catch (err) { next(err); }
};

// DELETE /api/users/:userId/permanent   { transferToUserId? }
const permanentDelete = async (req, res, next) => {
  try {
    const user = await User.findByPk(req.params.userId);
    if (!user) return errorResponse(res, 'User not found', 404);
    const blocked = await permanentGuard(req, user);
    if (blocked) return errorResponse(res, blocked, 403);
    const transferTo = req.body?.transferToUserId || null;
    if (transferTo) {
      if (transferTo === user.id) return errorResponse(res, 'Choose another user to hand the records to.', 400);
      if (!(await User.findByPk(transferTo))) return errorResponse(res, 'The user to hand the records to was not found.', 400);
    }
    const { sequelize } = require('../config/database');
    let result;
    try {
      result = await sequelize.transaction((t) => require('../services/userDelete').deleteUserPermanently(user.id, transferTo, t));
    } catch (e) {
      if (e.status === 409) return res.status(409).json({ success: false, message: e.message, data: { history: e.history } });
      throw e;
    }
    await audit({
      userId: req.userId, action: 'delete_user_permanent', resource: 'user', resourceId: user.id, req,
      oldValues: { name: `${user.firstName} ${user.lastName}`, email: user.email, transferredTo: transferTo, transferred: result.transferred.map((h) => `${h.count} ${h.label}`) },
    });
    return successResponse(res, result, `${user.firstName} ${user.lastName} was deleted permanently`);
  } catch (err) { next(err); }
};

module.exports = {
  permanentDeleteCheck, permanentDelete,
  listUsers, getUser, createUser, updateUser, deleteUser, activateUser, adminResetPassword,
  assignRoles, setDirectPermissions, getUserPermissions,
};
