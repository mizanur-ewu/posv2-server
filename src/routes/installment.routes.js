const express = require("express");
const c = require("../controllers/installment.controller");
const authenticateJWT = require("../middlewares/authenticateJWT");
const authorizePermission = require("../middlewares/authorizePermission");

// কিস্তি (installment sales). Everything but the settings needs the shop option turned on.
const router = express.Router();
const on = [authenticateJWT, c.requireOn];
const view = authorizePermission("installments");
const create = authorizePermission("installments:create");
const collect = authorizePermission("installments:collect");
const manage = authorizePermission("installments:manage");

router.get("/settings", authenticateJWT, authorizePermission("settings", "installments"), c.getSettings);
router.put("/settings", authenticateJWT, authorizePermission("settings:edit"), c.updateSettings);

router.get("/", ...on, view, c.getPlans);
router.get("/today", ...on, view, c.getToday);
router.get("/dashboard", ...on, authorizePermission("dashboard", "installments"), c.getDashboard);
router.get("/invoiceMap", ...on, authorizePermission("installments", "customerDues", "invoices"), c.getInvoiceMap);
router.get("/report/:kind", ...on, authorizePermission("reports", "installments"), c.getReport);
router.post("/convert", ...on, create, c.convert);

router.get("/:id", ...on, view, c.getPlan);
router.post("/:id/collect", ...on, collect, c.collect);
router.post("/:id/remind", ...on, collect, c.remindNow);
router.post("/:id/reschedule", ...on, manage, c.reschedule);
router.post("/:id/settle", ...on, manage, c.settle);
router.post("/:id/cancel", ...on, manage, c.cancel);
router.put("/:id/info", ...on, authorizePermission("installments:create", "installments:manage"), c.updateInfo);
router.get("/:id/docs/:key", ...on, view, c.getDoc);
router.put("/:id/docs/:key", ...on, authorizePermission("installments:create", "installments:manage"), c.putDoc);

module.exports = router;
