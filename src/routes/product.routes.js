const express = require("express");
const {
  getAllProduct,
  createProduct,
  updateProduct,
  checkDeleteProduct,
  deleteProduct,
  getMasters,
  createMaster,
  updateMaster,
  deleteMaster,
} = require("../controllers/product.controller");
const authenticateJWT = require("../middlewares/authenticateJWT");
const authorizePermission = require("../middlewares/authorizePermission");

const router = express.Router();

// categories / sub categories / brands / units  (:kind = categories | subcategories | brands | units)
router.get("/master/:kind", authenticateJWT, getMasters);
router.post("/master/:kind", authenticateJWT, authorizePermission("products:create"), createMaster);
router.patch("/master/:kind/:id", authenticateJWT, authorizePermission("products:edit"), updateMaster);
router.delete("/master/:kind/:id", authenticateJWT, authorizePermission("products:edit"), deleteMaster);

// products (the list is used by POS, stock entry and products pages)
router.get("/", authenticateJWT, getAllProduct);
router.post("/", authenticateJWT, authorizePermission("products:create"), createProduct);
router.patch("/:id", authenticateJWT, authorizePermission("products:edit"), updateProduct);
router.get("/:id/deleteCheck", authenticateJWT, authorizePermission("products:delete"), checkDeleteProduct);
router.delete("/:id", authenticateJWT, authorizePermission("products:delete"), deleteProduct);

module.exports = router;
