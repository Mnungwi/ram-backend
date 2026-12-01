// Who performs which workflow step (agreed matrix). Used twice:
//   • config/permissions.js applies it to ROLE_PERMISSIONS (fresh databases)
//   • services/workflowRoles.js applies it ONCE to existing databases
// Admin / Super Admin are not listed: they may perform every step anyway
// (utils/permissionResolver grants them all workflow permissions).
//
//   REQUISITION  create + submit: Site Engineer, Project Manager
//                review: Quantity Surveyor     approve: Project Manager
//                issue: Storekeeper            reject: the reviewer / approver at their step
//   LPO          create + submit: Quantity Surveyor
//                approve + send: Project Manager   receive: Storekeeper
//   PAYMENT      create + pay (fingerprint): Finance Officer   approve: Project Manager
//   INVOICE      create: QS, Finance Officer   approve: Project Manager   record payment: Finance Officer
//   SITE FUND    request: Storekeeper   approve/reject: Project Manager   disburse: Finance Officer
const WORKFLOW_ROLE_MATRIX = {
  site_engineer: {
    add: ["requisition:view", "requisition:create", "requisition:update", "requisition:delete", "requisition:submit"],
  },
  project_manager: {
    add: [
      "requisition:view", "requisition:create", "requisition:update", "requisition:delete", "requisition:submit", "requisition:approve",
      "lpo:view", "lpo:approve",
      "payment:view", "payment:approve",
      "invoice:view", "invoice:approve",
      "finance:view", "finance:approve",
    ],
    remove: ["requisition:issue"],
  },
  quantity_surveyor: {
    add: [
      "requisition:view", "requisition:review",
      "lpo:view", "lpo:create", "lpo:update", "lpo:delete",
      "invoice:view", "invoice:create",
    ],
  },
  storekeeper: {
    add: ["requisition:view", "requisition:issue", "lpo:view", "lpo:receive"],
  },
  finance_officer: {
    add: ["payment:view", "payment:create", "invoice:view", "invoice:create", "finance:view", "finance:create"],
    // segregation of duties: finance records/pays, the Project Manager approves
    remove: ["payment:approve", "invoice:approve"],
  },
};

/** Apply the matrix to a { roleSlug: [permissions] } map (in place) */
function applyMatrix(rolePermissions) {
  for (const [slug, { add = [], remove = [] }] of Object.entries(WORKFLOW_ROLE_MATRIX)) {
    if (!rolePermissions[slug]) continue;
    const set = new Set(rolePermissions[slug]);
    add.forEach((p) => set.add(p));
    remove.forEach((p) => set.delete(p));
    rolePermissions[slug] = [...set];
  }
  return rolePermissions;
}

module.exports = { WORKFLOW_ROLE_MATRIX, applyMatrix };
