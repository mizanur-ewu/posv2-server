const express = require("express");
const { getDashboard } = require("../controllers/dashboard/dashboard.controller");
const { getDashboardDetails } = require("../controllers/dashboard/details.controller");
const authenticateJWT = require("../middlewares/authenticateJWT");
const authorizePermission = require("../middlewares/authorizePermission");

const router = express.Router();

router.get("/", authenticateJWT, authorizePermission("dashboard"), getDashboard);
router.get("/details", authenticateJWT, authorizePermission("dashboard"), getDashboardDetails); // ?what=sales|product|received|money|due|stock|orders|trips|adjustments

module.exports = router;
