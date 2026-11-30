const express = require("express");
const { login, logout, getDemoAccounts, changePassword, signup, getPublicInfo, forgotPassword, resetPassword, getMyShops, switchShop } = require("../controllers/auth.controller");
const authenticateJWT = require("../middlewares/authenticateJWT");

const router = express.Router();

router.post("/login", login);
router.post("/signup", signup);
router.get("/public", getPublicInfo);
router.post("/forgot", forgotPassword);
router.post("/reset", resetPassword);
router.get("/demoAccounts", getDemoAccounts);
router.post("/logout", authenticateJWT, logout);
router.post("/changePassword", authenticateJWT, changePassword);
router.get("/myShops", authenticateJWT, getMyShops);
router.post("/switchShop", authenticateJWT, switchShop);

module.exports = router;
