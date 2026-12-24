const express = require("express");
const {
  getAllInvoices,
  getInvoiceById,
  getInvoiceByNo,
  createPosInvoice,
  updatePosInvoice,
  receivePayment,
  deleteInvoice,
} = require("../controllers/invoice.controller");
const authenticateJWT = require("../middlewares/authenticateJWT");
const authorizePermission = require("../middlewares/authorizePermission");

const router = express.Router();

router.get("/", authenticateJWT, authorizePermission("invoices", "customerDues"), getAllInvoices);
router.get("/byNo/:no", authenticateJWT, authorizePermission("invoices", "returns"), getInvoiceByNo);
router.get("/:id", authenticateJWT, authorizePermission("invoices", "returns", "pos:create", "customerDues"), getInvoiceById);
router.post("/pos", authenticateJWT, authorizePermission("pos:create"), createPosInvoice);
// edit a POS sale (same number and date; old goods back to stock, new lines sold)
router.put("/:id/pos", authenticateJWT, authorizePermission("invoices:edit"), updatePosInvoice);
router.post("/:id/payment", authenticateJWT, authorizePermission("invoices:edit", "pos:create", "customerDues:create"), receivePayment); // people who take money, not everyone who can look
router.delete("/:id", authenticateJWT, authorizePermission("invoices:delete"), deleteInvoice);

module.exports = router;
