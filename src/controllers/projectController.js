const {
  Project,
  User,
  Client,
  TeamMember,
  BudgetItem,
  Activity,
} = require("../models/index");
const {
  successResponse,
  errorResponse,
  paginatedResponse,
  getPagination,
} = require("../utils/response");
const { audit } = require("../utils/audit");
const { deleteProjectCascade } = require("../utils/deleteProjectCascade");
const { sequelize } = require("../config/database");
const { translateToSw } = require("../utils/translate");
const { Op } = require("sequelize");
const { visibleProjectIds, detailsMap, projectAccess } = require("../utils/projectAccess");
const { resolveUserPermissions } = require("../utils/permissionResolver");

// Fills name_sw/description_sw via auto-translate when left blank —
// never overwrites a value the admin already typed.
async function fillSwahiliFields(data) {
  if (data.name && !data.name_sw) {
    data.name_sw = await translateToSw(data.name);
  }
  if (data.description && !data.description_sw) {
    data.description_sw = await translateToSw(data.description);
  }
  if (data.approachQuality && !data.approachQuality_sw) {
    data.approachQuality_sw = await translateToSw(data.approachQuality);
  }
  if (data.approachDelivery && !data.approachDelivery_sw) {
    data.approachDelivery_sw = await translateToSw(data.approachDelivery);
  }
  if (data.contractDuration && !data.contractDuration_sw) {
    data.contractDuration_sw = await translateToSw(data.contractDuration);
  }
  return data;
}

// Common includes for project queries
const PROJECT_INCLUDES = [
  {
    model: User,
    as: "projectManager",
    attributes: ["id", "firstName", "lastName", "email", "avatar", "jobTitle"],
  },
  {
    model: Client,
    as: "clientInfo",
    attributes: ["id", "name", "contactPerson", "email", "phone", "company"],
  },

];

// GET /api/projects
exports.listProjects = async (req, res, next) => {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const { status, search } = req.query;
    const where = {};
    // Mtumiaji asiye na project:view_all anaona projects alizopewa tu
    const ids = await visibleProjectIds(req.userId);
    if (ids !== null) where.id = ids.length ? ids : ["00000000-0000-0000-0000-000000000000"];

    if (status) where.status = status;
    if (search) {
      where[Op.or] = [
        { name: { [Op.like]: `%${search}%` } },
        { projectCode: { [Op.like]: `%${search}%` } },
        { location: { [Op.like]: `%${search}%` } },
      ];
    }

    const { count, rows } = await Project.findAndCountAll({
      where,
      include: PROJECT_INCLUDES,
      order: [["createdAt", "DESC"]],
      limit,
      offset,
    });
    // Kwa kila project: anaweza kufungua maelezo kamili?
    const details = await detailsMap(req.userId, rows.map((r) => r.id));
    const list = rows.map((r) => {
      const p = r.toJSON();
      if (details.get(r.id) !== false) return { ...p, canViewDetails: true };
      // Muhtasari tu: bila bajeti, mkataba, mteja wala maelezo ya ndani
      return {
        id: p.id, name: p.name, projectCode: p.projectCode, status: p.status, progress: p.progress,
        location: p.location, startDate: p.startDate, endDate: p.endDate, image: p.image,
        projectManager: p.projectManager ? { id: p.projectManager.id, firstName: p.projectManager.firstName, lastName: p.projectManager.lastName } : null,
        createdAt: p.createdAt, restricted: true, canViewDetails: false,
      };
    });
    return paginatedResponse(res, list, count, page, limit);
  } catch (err) {
    next(err);
  }
};

// GET /api/projects/:projectId
exports.getProject = async (req, res, next) => {
  try {
    const project = await Project.findByPk(req.params.projectId, {
      include: PROJECT_INCLUDES,
    });
    if (!project) return errorResponse(res, "Project not found", 404);
    const access = req.projectAccess || (await projectAccess(req.userId, project.id));
    if (!access.canSee) return errorResponse(res, "Project not found", 404);
    if (!access.canDetails) {
      // Muhtasari tu — bila fedha, mkataba, mteja wala maelezo ya ndani
      const p = project.toJSON();
      const pm = p.projectManager;
      return successResponse(res, {
        project: {
          id: p.id,
          name: p.name,
          projectCode: p.projectCode,
          status: p.status,
          progress: p.progress,
          location: p.location,
          startDate: p.startDate,
          endDate: p.endDate,
          image: p.image || p.coverImage || null,
          projectManager: pm ? { id: pm.id, firstName: pm.firstName, lastName: pm.lastName, jobTitle: pm.jobTitle } : null,
          restricted: true,
          canViewDetails: false,
        },
        permissions: Array.from(await resolveUserPermissions(req.userId, project.id)),
      });
    }
    // Ruhusa za mtumiaji NDANI ya project hii (role ya project + grant/deny binafsi) — UI inazitumia
    return successResponse(res, {
      project: { ...project.toJSON(), canViewDetails: true },
      permissions: Array.from(await resolveUserPermissions(req.userId, project.id)),
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/projects/:projectId/overview
exports.getProjectOverview = async (req, res, next) => {
  try {
    const project = await Project.findByPk(req.params.projectId, {
      include: [...PROJECT_INCLUDES, { model: BudgetItem, as: "budgetItems" }],
    });
    if (!project) return errorResponse(res, "Project not found", 404);

    // Activity stats
    const [activityStats] = await Activity.findAll({
      where: { projectId: project.id },
      attributes: [
        [Activity.sequelize.fn("COUNT", Activity.sequelize.col("id")), "total"],
        [
          Activity.sequelize.fn(
            "SUM",
            Activity.sequelize.literal(
              "CASE WHEN status='completed' THEN 1 ELSE 0 END",
            ),
          ),
          "completed",
        ],
        [
          Activity.sequelize.fn(
            "SUM",
            Activity.sequelize.literal(
              "CASE WHEN status='in_progress' THEN 1 ELSE 0 END",
            ),
          ),
          "inProgress",
        ],
        [
          Activity.sequelize.fn(
            "SUM",
            Activity.sequelize.literal(
              "CASE WHEN status='pending' THEN 1 ELSE 0 END",
            ),
          ),
          "pending",
        ],
      ],
      raw: true,
    });

    // Budget stats from real finance models
    const { Budget, Payment, Expense, Invoice, InvoicePayment } = require("../models/finance.model");
    const { LocalPurchaseOrder } = require("../models/index");

    const budgets = await Budget.findAll({ where: { projectId: project.id } });
    const totalBudgetVal = budgets.reduce((s, b) => s + parseFloat(b.budgetAmount || 0), 0);

    const payments = await Payment.findAll({ where: { projectId: project.id } });
    const totalPaidVal = payments
      .filter(p => p.status === "Paid" || p.status === "Approved" || p.status === "Open")
      .reduce((s, p) => s + parseFloat(p.amount || 0), 0);

    const expenses = await Expense.findAll({ where: { projectId: project.id } });
    const totalExpensesVal = expenses.reduce((s, e) => s + parseFloat(e.amount || 0), 0);

    const invoices = await Invoice.findAll({ where: { projectId: project.id } });
    const invoiceIds = invoices.map((i) => i.id);
    const paidInvoicesTotal = invoiceIds.length
      ? (await InvoicePayment.sum("amount", {
          where: { invoiceId: { [Op.in]: invoiceIds } },
        })) || 0
      : 0;

    const lpos = await LocalPurchaseOrder.findAll({ where: { projectId: project.id } });
    const totalLpoCommitted = lpos
      .filter(l => l.status !== "cancelled")
      .reduce((s, l) => s + parseFloat(l.total || l.subtotal || 0), 0);

    const otherPaidVal = await require("./otherPaymentController").sumOther({ projectId: project.id });
    const actualPaid = totalPaidVal + totalExpensesVal + parseFloat(paidInvoicesTotal) + otherPaidVal;
    const materialSpent = totalExpensesVal + parseFloat(paidInvoicesTotal);
    const finalBudget = totalBudgetVal > 0 ? totalBudgetVal : parseFloat(project.totalBudget || project.budget || 0);

    const budgetStats = {
      totalBudget: finalBudget,
      totalCommitted: totalLpoCommitted,
      totalPaid: actualPaid,
      materialSpent: materialSpent
    };

    // Days remaining
    const today = new Date();
    const endDate = new Date(project.endDate);
    const daysRemaining = Math.max(
      0,
      Math.ceil((endDate - today) / (1000 * 60 * 60 * 24)),
    );

    return successResponse(res, {
      project,
      stats: {
        totalActivities: parseInt(activityStats?.total || 0),
        completed: parseInt(activityStats?.completed || 0),
        inProgress: parseInt(activityStats?.inProgress || 0),
        pending: parseInt(activityStats?.pending || 0),
        daysRemaining,
        ...budgetStats,
      },
    });
  } catch (err) {
    next(err);
  }
};

// POST /api/projects
exports.createProject = async (req, res, next) => {
  try {
    const project = await Project.create({
      ...(await fillSwahiliFields({ ...req.body })),
      createdById: req.userId,
    });
    const full = await Project.findByPk(project.id, {
      include: PROJECT_INCLUDES,
    });
    await audit({
      userId: req.userId,
      action: "create_project",
      resource: "project",
      resourceId: project.id,
      req,
    });
    return successResponse(res, { project: full }, "Project created", 201);
  } catch (err) {
    next(err);
  }
};

// PUT /api/projects/:projectId
exports.updateProject = async (req, res, next) => {
  try {
    const project = await Project.findByPk(req.params.projectId);
    if (!project) return errorResponse(res, "Project not found", 404);
    await project.update(await fillSwahiliFields({ ...req.body }));
    const full = await Project.findByPk(project.id, {
      include: PROJECT_INCLUDES,
    });
    await audit({
      userId: req.userId,
      action: "update_project",
      resource: "project",
      resourceId: project.id,
      req,
    });
    return successResponse(res, { project: full }, "Project updated");
  } catch (err) {
    next(err);
  }
};

// DELETE /api/projects/:projectId
exports.deleteProject = async (req, res, next) => {
  try {
    const project = await Project.findByPk(req.params.projectId);
    if (!project) return errorResponse(res, "Project not found", 404);
    // the project AND everything that belongs to it (activities, budgets,
    // payments, LPOs, documents…) in one transaction — a plain destroy() was
    // blocked by those records. Letters, audit log and store history stay.
    const removed = await sequelize.transaction((t) => deleteProjectCascade(project.id, t));
    await audit({
      userId: req.userId,
      action: "delete_project",
      resource: "project",
      resourceId: req.params.projectId,
      oldValues: { name: project.name, projectCode: project.projectCode, removed },
      req,
    });
    return successResponse(res, { removed }, `Project "${project.name}" deleted`);
  } catch (err) {
    next(err);
  }
};

// const { Project, ProjectPhase, User, Client, TeamMember, BudgetItem, Activity } = require('../models/index');
// const { successResponse, errorResponse, paginatedResponse, getPagination } = require('../utils/response');
// const { audit } = require('../utils/audit');
// const { Op } = require('sequelize');

// // Common includes for project queries
// const PROJECT_INCLUDES = [
//   {
//     model: User,
//     as: 'projectManager',
//     attributes: ['id', 'firstName', 'lastName', 'email', 'avatar', 'jobTitle'],
//   },
//   {
//     model: Client,
//     as: 'clientInfo',
//     attributes: ['id', 'name', 'contactPerson', 'email', 'phone', 'company'],
//   },
// ];

// // GET /api/projects
// exports.listProjects = async (req, res, next) => {
//   try {
//     const { page, limit, offset } = getPagination(req.query);
//     const { status, search } = req.query;
//     const where = {};

//     if (status) where.status = status;
//     if (search) {
//       where[Op.or] = [
//         { name:        { [Op.like]: `%${search}%` } },
//         { projectCode: { [Op.like]: `%${search}%` } },
//         { location:    { [Op.like]: `%${search}%` } },
//       ];
//     }

//     const { count, rows } = await Project.findAndCountAll({
//       where,
//       include: PROJECT_INCLUDES,
//       order: [['createdAt', 'DESC']],
//       limit,
//       offset,
//     });

//     return paginatedResponse(res, rows, count, page, limit);
//   } catch (err) { next(err); }
// };

// // GET /api/projects/:projectId
// exports.getProject = async (req, res, next) => {
//   try {
//     const project = await Project.findByPk(req.params.projectId, {
//       include: [
//         ...PROJECT_INCLUDES,
//         {
//           model: ProjectPhase,
//           as: 'phases',
//           separate: true,
//           order: [['order', 'ASC']],
//         },
//       ],
//     });
//     if (!project) return errorResponse(res, 'Project not found', 404);
//     return successResponse(res, { project });
//   } catch (err) { next(err); }
// };

// // GET /api/projects/:projectId/overview
// exports.getProjectOverview = async (req, res, next) => {
//   try {
//     const project = await Project.findByPk(req.params.projectId, {
//       include: [
//         ...PROJECT_INCLUDES,
//         { model: ProjectPhase, as: 'phases', separate: true, order: [['order', 'ASC']] },
//         { model: BudgetItem,   as: 'budgetItems' },
//       ],
//     });
//     if (!project) return errorResponse(res, 'Project not found', 404);

//     // Activity stats
//     const [activityStats] = await Activity.findAll({
//       where: { projectId: project.id },
//       attributes: [
//         [Activity.sequelize.fn('COUNT', Activity.sequelize.col('id')), 'total'],
//         [Activity.sequelize.fn('SUM', Activity.sequelize.literal("CASE WHEN status='completed' THEN 1 ELSE 0 END")), 'completed'],
//         [Activity.sequelize.fn('SUM', Activity.sequelize.literal("CASE WHEN status='in_progress' THEN 1 ELSE 0 END")), 'inProgress'],
//         [Activity.sequelize.fn('SUM', Activity.sequelize.literal("CASE WHEN status='pending' THEN 1 ELSE 0 END")), 'pending'],
//       ],
//       raw: true,
//     });

//     // Budget stats
//     const budgetStats = (project.budgetItems || []).reduce((acc, b) => ({
//       totalBudget:    acc.totalBudget    + parseFloat(b.budget    || 0),
//       totalCommitted: acc.totalCommitted + parseFloat(b.committed || 0),
//       totalPaid:      acc.totalPaid      + parseFloat(b.paid      || 0),
//     }), { totalBudget: 0, totalCommitted: 0, totalPaid: 0 });

//     // Days remaining
//     const today = new Date();
//     const endDate = new Date(project.endDate);
//     const daysRemaining = Math.max(0, Math.ceil((endDate - today) / (1000 * 60 * 60 * 24)));

//     return successResponse(res, {
//       project,
//       stats: {
//         totalActivities: parseInt(activityStats?.total  || 0),
//         completed:       parseInt(activityStats?.completed  || 0),
//         inProgress:      parseInt(activityStats?.inProgress || 0),
//         pending:         parseInt(activityStats?.pending    || 0),
//         daysRemaining,
//         ...budgetStats,
//       },
//     });
//   } catch (err) { next(err); }
// };

// // POST /api/projects
// exports.createProject = async (req, res, next) => {
//   try {
//     const project = await Project.create({
//       ...req.body,
//       createdById: req.userId,
//     });

//     // Re-fetch with associations
//     const full = await Project.findByPk(project.id, { include: PROJECT_INCLUDES });
//     await audit({ userId: req.userId, action: 'create_project', resource: 'project', resourceId: project.id, req });
//     return successResponse(res, { project: full }, 'Project created', 201);
//   } catch (err) { next(err); }
// };

// // PUT /api/projects/:projectId
// exports.updateProject = async (req, res, next) => {
//   try {
//     const project = await Project.findByPk(req.params.projectId);
//     if (!project) return errorResponse(res, 'Project not found', 404);

//     await project.update(req.body);
//     const full = await Project.findByPk(project.id, { include: PROJECT_INCLUDES });
//     await audit({ userId: req.userId, action: 'update_project', resource: 'project', resourceId: project.id, req });
//     return successResponse(res, { project: full }, 'Project updated');
//   } catch (err) { next(err); }
// };

// // DELETE /api/projects/:projectId
// exports.deleteProject = async (req, res, next) => {
//   try {
//     const project = await Project.findByPk(req.params.projectId);
//     if (!project) return errorResponse(res, 'Project not found', 404);
//     await project.destroy();
//     await audit({ userId: req.userId, action: 'delete_project', resource: 'project', resourceId: req.params.projectId, req });
//     return successResponse(res, null, 'Project deleted');
//   } catch (err) { next(err); }
// };
