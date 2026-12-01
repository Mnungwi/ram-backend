const express = require('express');
const userCtrl = require('../controllers/userController');
const { authenticate, authorize } = require('../middleware/auth');
const { PERMISSIONS: P } = require('../config/permissions');

const userRouter = express.Router();
userRouter.use(authenticate);
// a System Admin is invisible ("User not found") to everybody else
userRouter.param("userId", require("../utils/systemAdmin").userParamGuard);
userRouter.get("/", authorize(P.USER_VIEW), userCtrl.listUsers);
userRouter.post("/", authorize(P.USER_CREATE), userCtrl.createUser);
userRouter.get("/:userId", authorize(P.USER_VIEW), userCtrl.getUser);
userRouter.put("/:userId", authorize(P.USER_UPDATE), userCtrl.updateUser);
userRouter.delete("/:userId", authorize(P.USER_DELETE), userCtrl.deleteUser); // deactivate
// permanent delete — Super Admin only (checked in the controller)
userRouter.get("/:userId/delete-check", authorize(P.USER_DELETE), userCtrl.permanentDeleteCheck);
userRouter.delete("/:userId/permanent", authorize(P.USER_DELETE), userCtrl.permanentDelete);
userRouter.post(
  "/:userId/activate",
  authorize(P.USER_ACTIVATE),
  userCtrl.activateUser,
);
userRouter.post(
  "/:userId/reset-password",
  authorize(P.USER_RESET_PASSWORD),
  userCtrl.adminResetPassword,
);
userRouter.post(
  "/:userId/roles",
  authorize(P.USER_ASSIGN_ROLE),
  userCtrl.assignRoles,
);
userRouter.post(
  "/:userId/permissions",
  authorize(P.PERMISSION_ASSIGN),
  userCtrl.setDirectPermissions,
);
// User Access: ruhusa binafsi (jumla au kwa project) juu ya role
const access = require('../controllers/userAccessController');
userRouter.get("/:userId/access", authorize(P.USER_VIEW), access.getAccess);
userRouter.get("/:userId/access/permissions", authorize(P.USER_VIEW), access.getPermissions);
userRouter.put("/:userId/access/permissions", authorize(P.PERMISSION_ASSIGN), access.setPermission);
userRouter.put("/:userId/access/projects/:projectId", authorize(P.PERMISSION_ASSIGN), access.setProjectLevel);
userRouter.delete("/:userId/access/overrides", authorize(P.PERMISSION_ASSIGN), access.resetOverrides);
userRouter.get(
  "/:userId/permissions",
  authorize(P.USER_VIEW),
  userCtrl.getUserPermissions,
);
userRouter.use("/users", userRouter);

module.exports = userRouter;
