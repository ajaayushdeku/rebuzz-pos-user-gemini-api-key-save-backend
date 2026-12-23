const express = require("express");
const router = express.Router();

const requireBusiness = require("../../middlewares/requireBusiness");
const requireAdmin = require("../../middlewares/requireAdmin");
const {
  aiInsightsV2TestController: controller,
} = require("../../controller/aiInsightsV2TestController");

// Records a POS operation after the frontend has successfully completed it.
// This endpoint never changes products, discounts, promotions or inventory.
router.patch(
  "/:kind/:id/:section/:promptVersion/items/:suggestionId/actions/complete",
  requireBusiness,
  requireAdmin,
  controller.completeAction,
);

module.exports = router;
