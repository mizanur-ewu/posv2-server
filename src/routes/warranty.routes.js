const express = require("express");
const {
  lookup,
  search,
  listSerials,
  checkSerials,
  updateSerial,
  available,
  soldOnInvoice,
  listClaims,
  createClaim,
  updateClaim,
  replaceClaim,
  listDefective,
  returnDefective,
} = require("../controllers/warranty.controller");
const authenticateJWT = require("../middlewares/authenticateJWT");
const authorizePermission = require("../middlewares/authorizePermission");

const router = express.Router();

// IMEI / serial register and warranty lookup
router.get("/lookup", authenticateJWT, authorizePermission("warranty"), lookup);
// find a warranty: IMEI, invoice no, customer, product or claim no
router.get("/search", authenticateJWT, authorizePermission("warranty"), search);
router.get("/serials", authenticateJWT, authorizePermission("warranty", "inventory"), listSerials);
// new IMEIs checked before saving (stock entry chips, count gain, replacement IMEI)
router.post("/serials/check", authenticateJWT, authorizePermission("stock:create", "adjustments:create", "warranty"), checkSerials);
// correct a unit's IMEI 1 / serial, or add / correct / remove its IMEI 2
router.patch("/serials/:id", authenticateJWT, authorizePermission("warranty:edit"), updateSerial);
// pickers used by POS, customer returns and stock adjustments
router.get("/available", authenticateJWT, authorizePermission("pos:create", "adjustments:create", "warranty"), available);
router.get("/sold/:invoiceId", authenticateJWT, authorizePermission("returns:create", "invoices", "warranty"), soldOnInvoice);

// warranty claims
router.get("/claims", authenticateJWT, authorizePermission("warranty"), listClaims);
router.post("/claims", authenticateJWT, authorizePermission("warranty:create"), createClaim);
router.patch("/claims/:id", authenticateJWT, authorizePermission("warranty:edit"), updateClaim);
router.post("/claims/:id/replace", authenticateJWT, authorizePermission("warranty:edit"), replaceClaim);

// defective units: returned faulty or replaced under warranty, sent back to the supplier by IMEI
router.get("/defective", authenticateJWT, authorizePermission("adjustments", "warranty"), listDefective);
router.post("/defective/return", authenticateJWT, authorizePermission("adjustments:create"), returnDefective);

module.exports = router;
