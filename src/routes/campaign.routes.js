const express = require("express");
const { getCampaigns, findCustomers, sendCampaign } = require("../controllers/campaign.controller");
const authenticateJWT = require("../middlewares/authenticateJWT");
const authorizePermission = require("../middlewares/authorizePermission");

const router = express.Router();

router.get("/", authenticateJWT, authorizePermission("smsCampaign"), getCampaigns);
router.post("/audience", authenticateJWT, authorizePermission("smsCampaign"), findCustomers);
router.post("/send", authenticateJWT, authorizePermission("smsCampaign:create"), sendCampaign);

module.exports = router;
