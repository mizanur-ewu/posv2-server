const express = require("express");
const { getQzCert, signQz } = require("../controllers/print.controller");
const authenticateJWT = require("../middlewares/authenticateJWT");

const router = express.Router();

// direct printing through QZ Tray (client Settings › Printer): any signed-in shop user prints receipts and labels
router.get("/qz-cert", authenticateJWT, getQzCert);
router.post("/qz-sign", authenticateJWT, signQz);

module.exports = router;
