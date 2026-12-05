const express = require("express");
const { getDay, getDrawer, closeDay, listClosings, reopenDay, getCashBook } = require("../controllers/cash.controller");
const authenticateJWT = require("../middlewares/authenticateJWT");
const authorizePermission = require("../middlewares/authorizePermission");

const router = express.Router();

// day-end cash closing: cashiers close their own drawer (create), managers see and close all (view)
router.get("/closing/day", authenticateJWT, authorizePermission("cashClosing:create", "cashClosing"), getDay);
router.post("/closing", authenticateJWT, authorizePermission("cashClosing:create"), closeDay);
router.get("/closing", authenticateJWT, authorizePermission("cashClosing:create", "cashClosing"), listClosings);
router.delete("/closing/:id", authenticateJWT, authorizePermission("cashClosing:delete"), reopenDay);

// cash the user's drawer should hold now: to warn before paying out more than that (expense, supplier payment)
router.get(
  "/drawer",
  authenticateJWT,
  authorizePermission("cashClosing:create", "cashClosing", "expenses:create", "expenses:edit", "supplierPayments:create", "stock:create", "stock:edit"),
  getDrawer,
);

// cash book / day book
router.get("/book", authenticateJWT, authorizePermission("reports", "cashClosing"), getCashBook);

module.exports = router;
