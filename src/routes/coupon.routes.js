const express = require("express");
const { getCoupons, createCoupon, updateCoupon, deleteCoupon, checkCoupon } = require("../controllers/coupon.controller");
const authenticateJWT = require("../middlewares/authenticateJWT");
const authorizePermission = require("../middlewares/authorizePermission");

const router = express.Router();

// POS: anyone who can sell may apply a coupon (it is the shop's own offer, not a cashier discount)
router.post("/check", authenticateJWT, authorizePermission("pos:create", "invoices:edit", "coupons"), checkCoupon);

router.get("/", authenticateJWT, authorizePermission("coupons", "smsCampaign:create"), getCoupons);
router.post("/", authenticateJWT, authorizePermission("coupons:create"), createCoupon);
router.patch("/:id", authenticateJWT, authorizePermission("coupons:edit"), updateCoupon);
router.delete("/:id", authenticateJWT, authorizePermission("coupons:delete"), deleteCoupon);

module.exports = router;
