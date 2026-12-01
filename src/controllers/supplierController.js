const { Supplier, LocalPurchaseOrder, LPOItem, Invoice, InvoicePayment, Product, Project } = require('../models/index');
const { successResponse, errorResponse, paginatedResponse, getPagination } = require('../utils/response');
const { audit } = require('../utils/audit');
const { Op } = require('sequelize');
const { sequelize: db } = require('../config/database');

const round2 = (n) => Math.round((parseFloat(n) || 0) * 100) / 100;

// LPO statuses whose prices are final (prices are entered at "Mark as Sent")
const PRICED_LPO = ['sent', 'partial', 'received', 'invoiced', 'paid'];

// GET /api/suppliers/stats — per-supplier figures for the directory
// { [supplierId]: { orders, openOrders, purchased, projects, lastOrderDate,
//                   invoices, invoiced, paid, balance, overdue } }
exports.supplierStats = async (req, res, next) => {
  try {
    const { sequelize } = require('../config/database');
    const today = new Date().toISOString().slice(0, 10);
    const [lpoRows] = await sequelize.query(
      `SELECT supplierId,
              SUM(status <> 'cancelled') AS orders,
              SUM(status IN ('draft','submitted','approved','sent','partial')) AS openOrders,
              SUM(CASE WHEN status IN (:priced) THEN total ELSE 0 END) AS purchased,
              COUNT(DISTINCT CASE WHEN status <> 'cancelled' THEN projectId END) AS projects,
              MAX(CASE WHEN status <> 'cancelled' THEN date END) AS lastOrderDate
         FROM local_purchase_orders
        WHERE supplierId IS NOT NULL
        GROUP BY supplierId`,
      { replacements: { priced: PRICED_LPO } },
    );
    const [invRows] = await sequelize.query(
      `SELECT i.supplierId,
              COUNT(*) AS invoices,
              SUM(i.amount) AS invoiced,
              SUM(COALESCE(p.paid, 0)) AS paid,
              SUM(i.dueDate IS NOT NULL AND i.dueDate < :today AND i.amount - COALESCE(p.paid, 0) > 0.009) AS overdue
         FROM invoices i
         LEFT JOIN (SELECT invoiceId, SUM(amount) AS paid FROM invoice_payments GROUP BY invoiceId) p ON p.invoiceId = i.id
        WHERE i.supplierId IS NOT NULL
        GROUP BY i.supplierId`,
      { replacements: { today } },
    );
    const out = {};
    const get = (id) => (out[id] = out[id] || { orders: 0, openOrders: 0, purchased: 0, projects: 0, lastOrderDate: null, invoices: 0, invoiced: 0, paid: 0, balance: 0, overdue: 0 });
    for (const r of lpoRows) {
      Object.assign(get(r.supplierId), {
        orders: +r.orders || 0,
        openOrders: +r.openOrders || 0,
        purchased: round2(r.purchased),
        projects: +r.projects || 0,
        lastOrderDate: r.lastOrderDate || null,
      });
    }
    for (const r of invRows) {
      const o = get(r.supplierId);
      o.invoices = +r.invoices || 0;
      o.invoiced = round2(r.invoiced);
      o.paid = round2(r.paid);
      o.balance = round2(o.invoiced - o.paid);
      o.overdue = +r.overdue || 0;
    }
    return successResponse(res, { stats: out });
  } catch (err) { next(err); }
};

// GET /api/suppliers
exports.listSuppliers = async (req, res, next) => {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const { search, category, isActive } = req.query;

    const where = {};
    if (isActive !== undefined) where.isActive = isActive === 'true';
    // else where.isActive = true; // default active only

    if (search) {
      where[Op.or] = [
        { name:      { [Op.like]: `%${search}%` } },
        { email:     { [Op.like]: `%${search}%` } },
        { phone:     { [Op.like]: `%${search}%` } },
        { category:  { [Op.like]: `%${search}%` } },
        { taxNumber: { [Op.like]: `%${search}%` } },
      ];
    }

    if (category) where.category = category;

    // ?all=1 → whole directory (dropdowns, directory page); otherwise paginated
    if (req.query.all === '1' || req.query.all === 'true') {
      const rows = await Supplier.findAll({ where, order: [['name', 'ASC']] });
      return paginatedResponse(res, rows, rows.length, 1, Math.max(rows.length, 1));
    }

    const { count, rows } = await Supplier.findAndCountAll({
      where,
      order: [['name', 'ASC']],
      limit,
      offset,
    });

    return paginatedResponse(res, rows, count, page, limit);
  } catch (err) { next(err); }
};

// GET /api/suppliers/:supplierId
exports.getSupplier = async (req, res, next) => {
  try {
    const supplier = await Supplier.findByPk(req.params.supplierId);
    if (!supplier) return errorResponse(res, 'Supplier not found', 404);
    // latest LPOs (the old PurchaseOrder model no longer exists)
    const purchaseOrders = await LocalPurchaseOrder.findAll({
      where: { supplierId: supplier.id },
      attributes: ['id', 'lpoNo', 'status', 'total', 'createdAt'],
      order: [['createdAt', 'DESC']],
      limit: 10,
    });
    return successResponse(res, { supplier: { ...supplier.toJSON(), purchaseOrders } });
  } catch (err) { next(err); }
};

// POST /api/suppliers
exports.createSupplier = async (req, res, next) => {
  try {
    const {
      name, email, phone, address,
      category, taxNumber, bankDetails, notes,
    } = req.body;

    // Check duplicate name
    const existing = await Supplier.findOne({ where: { name } });
    if (existing) return errorResponse(res, 'Supplier with this name already exists', 400);

    const supplier = await Supplier.create({
      name, email, phone, address,
      category, taxNumber, bankDetails, notes,
      isActive: true,
    });

    await audit({
      userId: req.userId, action: 'create_supplier',
      resource: 'supplier', resourceId: supplier.id, req,
    });

    return successResponse(res, { supplier }, 'Supplier created', 201);
  } catch (err) { next(err); }
};

// PUT /api/suppliers/:supplierId
exports.updateSupplier = async (req, res, next) => {
  try {
    const supplier = await Supplier.findByPk(req.params.supplierId);
    if (!supplier) return errorResponse(res, 'Supplier not found', 404);

    // Check duplicate name (exclude current)
    if (req.body.name && req.body.name !== supplier.name) {
      const existing = await Supplier.findOne({ where: { name: req.body.name } });
      if (existing) return errorResponse(res, 'Supplier with this name already exists', 400);
    }

    await supplier.update(req.body);

    await audit({
      userId: req.userId, action: 'update_supplier',
      resource: 'supplier', resourceId: supplier.id, req,
    });

    return successResponse(res, { supplier }, 'Supplier updated');
  } catch (err) { next(err); }
};

// DELETE /api/suppliers/:supplierId  (soft delete)
exports.deleteSupplier = async (req, res, next) => {
  try {
    const supplier = await Supplier.findByPk(req.params.supplierId);
    if (!supplier) return errorResponse(res, 'Supplier not found', 404);

    // Records that keep this supplier's history: never delete them — if any
    // exist the supplier is only deactivated (hidden from new LPOs/invoices).
    const usage = {
      'LPO(s)': await LocalPurchaseOrder.count({ where: { supplierId: supplier.id } }),
      'invoice(s)': await Invoice.count({ where: { supplierId: supplier.id } }),
    };
    const [[sf]] = await db.query('SELECT COUNT(*) AS n FROM site_fund_request_items WHERE supplierId = ?', { replacements: [supplier.id] }).catch(() => [[{ n: 0 }]]);
    usage['site fund item(s)'] = Number(sf?.n) || 0;
    const used = Object.entries(usage).filter(([, n]) => n > 0).map(([what, n]) => `${n} ${what}`);

    if (used.length) {
      await supplier.update({ isActive: false });
      await audit({ userId: req.userId, action: 'deactivate_supplier', resource: 'supplier', resourceId: supplier.id, req });
      return successResponse(res, { deleted: false, deactivated: true },
        `"${supplier.name}" has ${used.join(', ')} — it was deactivated instead of deleted, to keep that history.`);
    }

    // not used anywhere → really delete (and its links to projects)
    await db.transaction(async (t) => {
      await db.query('DELETE FROM project_suppliers WHERE supplierId = ?', { replacements: [supplier.id], transaction: t });
      await supplier.destroy({ transaction: t });
    });
    await audit({ userId: req.userId, action: 'delete_supplier', resource: 'supplier', resourceId: supplier.id, oldValues: { name: supplier.name }, req });
    return successResponse(res, { deleted: true }, `"${supplier.name}" deleted`);
  } catch (err) { next(err); }
};

// GET /api/suppliers/categories  — list unique categories
exports.listCategories = async (req, res, next) => {
  try {
    const rows = await Supplier.findAll({
      attributes: ['category'],
      where: { isActive: true, category: { [Op.ne]: null } },
      group: ['category'],
      order: [['category', 'ASC']],
    });
    const categories = rows.map(r => r.category).filter(Boolean);
    return successResponse(res, { categories });
  } catch (err) { next(err); }
};

// GET /api/suppliers/:supplierId/ledger?projectId=&productId=&startDate=&endDate=
// Everything one supplier has ever supplied (via LPOs) and everything
// they've been invoiced/paid for (via Invoices + InvoicePayment), in one
// place — filterable by project, product and a date range. Project/Product
// names are looked up manually (not via a Sequelize include) because
// LPOItem<->Product and Invoice<->Project associations were never wired in
// models/index.js — adding a new belongsTo() there risks the same FK
// collation failure (errno 150) documented on SiteFundDisbursement/
// Subcontractor/SafetyRecord if either table's default collation doesn't
// already match; a plain findAll-by-id lookup sidesteps that entirely.
exports.getSupplierLedger = async (req, res, next) => {
  try {
    const { supplierId } = req.params;
    const { projectId, productId, startDate, endDate } = req.query;

    const supplier = await Supplier.findByPk(supplierId);
    if (!supplier) return errorResponse(res, 'Supplier not found', 404);

    const dateRange = {};
    if (startDate) dateRange[Op.gte] = startDate;
    if (endDate) dateRange[Op.lte] = endDate;

    // ── Items supplied (via LPOs) ──────────────────────────────
    const lpoWhere = { supplierId };
    if (projectId) lpoWhere.projectId = projectId;
    if (startDate || endDate) lpoWhere.date = dateRange;

    const lpos = await LocalPurchaseOrder.findAll({
      where: lpoWhere,
      include: [{ model: LPOItem, as: 'items' }],
      order: [['date', 'DESC']],
    });

    const lpoProjectIds = [...new Set(lpos.map((l) => l.projectId).filter(Boolean))];
    const lpoProjects = lpoProjectIds.length
      ? await Project.findAll({ where: { id: lpoProjectIds }, attributes: ['id', 'name', 'projectCode'] })
      : [];
    const projectMap = Object.fromEntries(lpoProjects.map((p) => [p.id, p]));

    let items = [];
    for (const lpo of lpos) {
      for (const it of lpo.items || []) {
        if (productId && it.productId !== productId) continue;
        items.push({
          lpoId: lpo.id,
          lpoNo: lpo.lpoNo,
          date: lpo.date,
          status: lpo.status,
          project: projectMap[lpo.projectId] || null,
          productId: it.productId,
          description: it.description,
          unit: it.unit,
          quantity: it.quantity,
          quantityReceived: it.quantityReceived,
          unitPrice: it.unitPrice,
          amount: it.amount,
          priced: PRICED_LPO.includes(lpo.status),
        });
      }
    }

    const productIds = [...new Set(items.map((i) => i.productId).filter(Boolean))];
    const products = productIds.length
      ? await Product.findAll({ where: { id: productIds }, attributes: ['id', 'name', 'code'] })
      : [];
    const productMap = Object.fromEntries(products.map((p) => [p.id, p]));
    items = items.map((i) => ({ ...i, product: i.productId ? productMap[i.productId] || null : null }));

    // ── Payments (via Invoices + their payment history) ────────
    const invWhere = { supplierId };
    if (projectId) invWhere.projectId = projectId;
    if (startDate || endDate) invWhere.date = dateRange;

    const invoices = await Invoice.findAll({
      where: invWhere,
      include: [{ model: InvoicePayment, as: 'paymentHistory' }],
      order: [['date', 'DESC']],
    });

    const invProjectIds = [...new Set(invoices.map((i) => i.projectId).filter(Boolean))];
    const invProjects = invProjectIds.length
      ? await Project.findAll({ where: { id: invProjectIds }, attributes: ['id', 'name', 'projectCode'] })
      : [];
    const invProjectMap = Object.fromEntries(invProjects.map((p) => [p.id, p]));

    const invoicesOut = invoices.map((inv) => {
      const paid = (inv.paymentHistory || []).reduce((s, p) => s + parseFloat(p.amount || 0), 0);
      return {
        id: inv.id,
        invoiceNo: inv.invoiceNo,
        date: inv.date,
        dueDate: inv.dueDate,
        status: inv.status,
        description: inv.description,
        amount: inv.amount,
        paid: round2(paid),
        balance: round2(parseFloat(inv.amount || 0) - paid),
        project: invProjectMap[inv.projectId] || null,
        lpoId: inv.lpoId || null, // lets the frontend show which delivered items (by LPO) this invoice/balance covers
        paymentHistory: inv.paymentHistory || [],
      };
    });

    // Only priced, non-cancelled LPOs count as supplied (drafts have no prices yet)
    const totalSupplied = round2(items.filter((i) => PRICED_LPO.includes(i.status)).reduce((s, i) => s + parseFloat(i.amount || 0), 0));
    const totalInvoiced = round2(invoicesOut.reduce((s, i) => s + parseFloat(i.amount || 0), 0));
    const totalPaid = round2(invoicesOut.reduce((s, i) => s + i.paid, 0));

    return successResponse(res, {
      supplier,
      items,
      invoices: invoicesOut,
      summary: {
        totalSupplied,
        totalInvoiced,
        totalPaid,
        balance: round2(totalInvoiced - totalPaid),
        overdue: invoicesOut.filter((i) => i.balance > 0.009 && i.dueDate && i.dueDate < new Date().toISOString().slice(0, 10)).length,
        orders: lpos.filter((l) => l.status !== 'cancelled').length,
      },
    }, 'Supplier ledger retrieved');
  } catch (err) { next(err); }
};
