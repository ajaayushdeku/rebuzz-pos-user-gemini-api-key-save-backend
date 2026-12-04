const express = require("express");
const router = express.Router();
const requireBusiness = require("../../middlewares/requireBusiness");
const {
  aiInsightsController,
} = require("../../controller/aiInsightsController");
const {
  inventoryRestockController,
} = require("../../controller/inventoryRestockController");
const requireAdmin = require("../../middlewares/requireAdmin");

router.get("/overview", requireBusiness, aiInsightsController.getOverviewCache);

router.post(
  "/inventory-restock",
  requireBusiness,
  requireAdmin,
  inventoryRestockController.attachCacheKey,
  aiInsightsController.prepare,
  inventoryRestockController.generate,
);

router.post(
  "/inventory-restock/receipt",
  requireBusiness,
  inventoryRestockController.recordReceipt,
);

router.post(
  "/",
  requireBusiness,
  requireAdmin,
  aiInsightsController.prepare,
  aiInsightsController.serveCached,
  aiInsightsController.generate,
);

module.exports = router;
