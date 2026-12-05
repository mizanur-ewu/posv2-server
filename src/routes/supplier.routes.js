const express = require("express");
const {
  createSupplier,
  updateSupplier,
  getSupplierPayments,
  addSupplierPayment,
  updateSupplierPayment,
  deleteSupplierPayment,
  getSupplierDues,
  getSupplierBalance,
} = require("../controllers/supplier.controller");
const authenticateJWT = require("../middlewares/authenticateJWT");
const authorizePermission = require("../middlewares/authorizePermission");

const router = express.Router();

router.get("/payments", authenticateJWT, authorizePermission("supplierPayments"), getSupplierPayments);
router.post("/payments", authenticateJWT, authorizePermission("supplierPayments:create"), addSupplierPayment);
// change / remove a payment (supplier ledger); same permission as paying, like editing a supplier
router.patch("/payments/:id", authenticateJWT, authorizePermission("supplierPayments:create"), updateSupplierPayment);
router.delete("/payments/:id", authenticateJWT, authorizePermission("supplierPayments:create"), deleteSupplierPayment);
router.get("/dues", authenticateJWT, authorizePermission("supplierPayments"), getSupplierDues);
// one supplier's due / advance: also for the stock entry form (to use the advance)
router.get("/:id/balance", authenticateJWT, authorizePermission("supplierPayments", "stock:create", "stock:edit"), getSupplierBalance);

router.post("/", authenticateJWT, authorizePermission("supplierPayments:create", "stock:create", "stock:edit"), createSupplier);
router.patch("/:id", authenticateJWT, authorizePermission("supplierPayments:create", "stock:edit"), updateSupplier);

module.exports = router;
