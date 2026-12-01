// Company-wide Store pages (admin menu "Store"): stock across the central
// store and every project store the user can access, goods received (GRN)
// and issued (MIN) everywhere, and what is waiting to be received / issued.
// Receiving and issuing themselves stay inside the project (LPO → Receive,
// Requisition → Issue) — these endpoints only list and link to them.
const { Op } = require("sequelize");
const { CentralStoreItem, ProjectStoreItem, StoreTransaction } = require("../models/store.model");
const { Project, User, LocalPurchaseOrder, Requisition } = require("../models/index");
const { accessibleProjectIds } = require("../utils/projectAccess");
const { resolveUserPermissions } = require("../utils/permissionResolver");
const { successResponse, paginatedResponse, getPagination } = require("../utils/response");

const IN_TYPES = ["lpo_receive", "direct_receive", "transfer_in", "return_to_store", "return_to_central", "adjustment_in"];
const OUT_TYPES = ["rn_issue", "worker_issue", "transfer_out", "adjustment_out"];

async function myProjects(req) {
  const perms = await resolveUserPermissions(req.userId, null);
  const ids = await accessibleProjectIds(req.userId, perms); // null = all
  const projects = await Project.findAll({
    where: ids === null ? {} : { id: ids.length ? ids : ["00000000-0000-0000-0000-000000000000"] },
    attributes: ["id", "name", "projectCode", "status"], order: [["name", "ASC"]], raw: true,
  });
  return projects;
}

const projectWhere = (projects, projectId) => {
  const ids = projects.map((p) => p.id);
  if (projectId && projectId !== "central") return ids.includes(projectId) ? [projectId] : [];
  return ids;
};

// GET /api/store/overview
exports.overview = async (req, res, next) => {
  try {
    const projects = await myProjects(req);
    const ids = projects.map((p) => p.id);
    const [central, projectItems, monthIn, monthOut] = await Promise.all([
      CentralStoreItem.findAll({ where: { isActive: true }, raw: true }),
      ids.length ? ProjectStoreItem.findAll({ where: { projectId: ids }, raw: true }) : [],
      StoreTransaction.count({ where: { transactionType: IN_TYPES, createdAt: { [Op.gte]: new Date(Date.now() - 30 * 864e5) }, [Op.or]: [{ projectId: ids }, { storeType: "central" }] } }),
      StoreTransaction.count({ where: { transactionType: OUT_TYPES, createdAt: { [Op.gte]: new Date(Date.now() - 30 * 864e5) }, [Op.or]: [{ projectId: ids }, { storeType: "central" }] } }),
    ]);
    const value = (rows) => rows.reduce((a, r) => a + (Number(r.quantity) || 0) * (Number(r.unitCost) || 0), 0);
    const perProject = projects.map((p) => {
      const rows = projectItems.filter((r) => r.projectId === p.id);
      return {
        id: p.id, name: p.name, code: p.projectCode, status: p.status,
        items: rows.filter((r) => Number(r.quantity) > 0).length,
        outOfStock: rows.filter((r) => Number(r.quantity) <= 0).length,
        value: value(rows),
      };
    }).filter((p) => p.items || p.outOfStock);
    const lowCentral = central.filter((r) => Number(r.minQuantity) > 0 && Number(r.quantity) <= Number(r.minQuantity));
    return successResponse(res, {
      central: { items: central.filter((r) => Number(r.quantity) > 0).length, value: value(central), low: lowCentral.length },
      projects: perProject,
      totals: {
        items: central.filter((r) => Number(r.quantity) > 0).length + projectItems.filter((r) => Number(r.quantity) > 0).length,
        value: value(central) + value(projectItems),
        receivedLast30: monthIn,
        issuedLast30: monthOut,
      },
      lowStock: lowCentral.slice(0, 10).map((r) => ({ id: r.id, description: r.description, unit: r.unit, quantity: Number(r.quantity), minQuantity: Number(r.minQuantity) })),
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/store/items?store=central|<projectId>|all&search=
exports.items = async (req, res, next) => {
  try {
    const projects = await myProjects(req);
    const store = req.query.store || "all";
    const search = (req.query.search || "").trim();
    const like = search ? { description: { [Op.like]: `%${search}%` } } : {};
    const out = [];
    if (store === "all" || store === "central") {
      for (const r of await CentralStoreItem.findAll({ where: { isActive: true, ...like }, order: [["description", "ASC"]], raw: true })) {
        out.push({ id: r.id, store: "central", storeName: "Central store", project: null, description: r.description, unit: r.unit, quantity: Number(r.quantity), reserved: 0, minQuantity: Number(r.minQuantity) || 0, unitCost: r.unitCost === null ? null : Number(r.unitCost), location: r.location });
      }
    }
    if (store !== "central") {
      const ids = projectWhere(projects, store === "all" ? null : store);
      if (ids.length) {
        const byId = new Map(projects.map((p) => [p.id, p]));
        for (const r of await ProjectStoreItem.findAll({ where: { projectId: ids, ...like }, order: [["description", "ASC"]], raw: true })) {
          const p = byId.get(r.projectId);
          out.push({ id: r.id, store: "project", storeName: p?.name || "Project", project: p ? { id: p.id, name: p.name, code: p.projectCode } : null, description: r.description, unit: r.unit, quantity: Number(r.quantity), reserved: Number(r.reservedQty) || 0, minQuantity: 0, unitCost: r.unitCost === null ? null : Number(r.unitCost), location: null });
        }
      }
    }
    return successResponse(res, { items: out, projects: projects.map((p) => ({ id: p.id, name: p.name, code: p.projectCode })) });
  } catch (err) {
    next(err);
  }
};

// GET /api/store/movements?direction=in|out&store=&search=&page=&limit=   (GRN = in, MIN = out)
exports.movements = async (req, res, next) => {
  try {
    const projects = await myProjects(req);
    const { page, limit, offset } = getPagination(req.query);
    const direction = req.query.direction === "out" ? "out" : "in";
    const store = req.query.store || "all";
    const where = { transactionType: direction === "in" ? IN_TYPES : OUT_TYPES };
    if (store === "central") where.storeType = "central";
    else if (store !== "all") { where.projectId = projectWhere(projects, store); where.storeType = "project"; }
    else where[Op.or] = [{ storeType: "central" }, { projectId: projects.map((p) => p.id) }];
    const search = (req.query.search || "").trim();
    if (search) where[Op.and] = [{ [Op.or]: [{ description: { [Op.like]: `%${search}%` } }, { referenceNo: { [Op.like]: `%${search}%` } }] }];
    const { count, rows } = await StoreTransaction.findAndCountAll({ where, order: [["createdAt", "DESC"]], limit, offset, raw: true });
    const userIds = [...new Set(rows.map((r) => r.performedById).filter(Boolean))];
    const users = userIds.length ? await User.findAll({ where: { id: userIds }, attributes: ["id", "firstName", "lastName"], raw: true }) : [];
    const uName = new Map(users.map((u) => [u.id, `${u.firstName} ${u.lastName}`]));
    const pById = new Map(projects.map((p) => [p.id, p]));
    const data = rows.map((r) => ({
      ...r,
      quantityIn: Number(r.quantityIn), quantityOut: Number(r.quantityOut), balanceAfter: Number(r.balanceAfter),
      performedBy: uName.get(r.performedById) || null,
      project: r.projectId && pById.get(r.projectId) ? { id: r.projectId, name: pById.get(r.projectId).name, code: pById.get(r.projectId).projectCode } : null,
    }));
    return paginatedResponse(res, data, count, page, limit);
  } catch (err) {
    next(err);
  }
};

// GET /api/store/pending — LPOs waiting to be received, requisitions waiting to be issued
exports.pending = async (req, res, next) => {
  try {
    const projects = await myProjects(req);
    const ids = projects.map((p) => p.id);
    const pById = new Map(projects.map((p) => [p.id, p]));
    const proj = (id) => (pById.get(id) ? { id, name: pById.get(id).name, code: pById.get(id).projectCode } : null);
    const { stepEnabled } = require("../utils/workflow");
    const receivable = stepEnabled("lpo", "send") ? ["sent", "partial"] : ["approved", "sent", "partial"];
    const [lpos, reqs] = ids.length ? await Promise.all([
      LocalPurchaseOrder.findAll({ where: { projectId: ids, status: receivable }, include: [{ association: "supplier", attributes: ["id", "name"] }], order: [["date", "ASC"]] }),
      Requisition.findAll({ where: { projectId: ids, status: "approved" }, order: [["date", "ASC"]] }),
    ]) : [[], []];
    return successResponse(res, {
      toReceive: lpos.map((l) => ({ id: l.id, ref: l.lpoNo, supplier: l.supplier?.name || null, total: Number(l.total) || 0, status: l.status, date: l.date, deliveryDate: l.deliveryDate, project: proj(l.projectId), link: { path: `/projects/${l.projectId}/lpo`, query: { open: l.id } } })),
      toIssue: reqs.map((r) => ({ id: r.id, ref: r.requisitionNo, title: r.siteLocation || r.designation || "", status: r.status, date: r.date, project: proj(r.projectId), link: { path: `/projects/${r.projectId}/requisitions`, query: { open: r.id } } })),
    });
  } catch (err) {
    next(err);
  }
};
