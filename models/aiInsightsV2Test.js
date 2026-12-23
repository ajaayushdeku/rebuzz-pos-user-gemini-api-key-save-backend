const mongoose = require("mongoose");

const ACTION_TYPES = [
  "price-updated",
  "cost-price-updated",
  "discount-removed",
  "promotion-created",
  "discount-created",
  "catalogue-item-created",
  "addon-created",
  "addon-added",
  "inventory-updated",
];

const completedActionSchema = new mongoose.Schema(
  {
    actionId: { type: String, required: true },
    actionType: { type: String, enum: ACTION_TYPES, required: true },
    status: { type: String, enum: ["completed"], default: "completed" },
    productId: { type: String, default: null },
    variantId: { type: String, default: null },
    discountId: { type: String, default: null },
    offerId: { type: String, default: null },
    addonId: { type: String, default: null },
    previousValue: { type: mongoose.Schema.Types.Mixed, default: null },
    appliedValue: { type: mongoose.Schema.Types.Mixed, default: null },
    details: { type: mongoose.Schema.Types.Mixed, default: null },
    completedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const aiInsightsV2TestSchema = new mongoose.Schema(
  {
    businessId: { type: String, required: true },
    adminId: { type: String, required: true },
    periodKind: { type: String, enum: ["month", "quarter", "year"], required: true },
    periodId: { type: String, required: true },
    section: { type: String, required: true },
    promptVersion: { type: String, required: true },
    suggestionId: { type: String, required: true },
    actions: {
      type: [completedActionSchema],
      default: [],
      validate: {
        validator: (actions) => actions.length <= 2,
        message: "A suggestion can have at most two executable actions.",
      },
    },
  },
  { timestamps: true },
);

aiInsightsV2TestSchema.index(
  {
    businessId: 1,
    periodKind: 1,
    periodId: 1,
    section: 1,
    promptVersion: 1,
    suggestionId: 1,
  },
  { unique: true },
);

aiInsightsV2TestSchema.index({ businessId: 1, updatedAt: -1 });

module.exports = mongoose.model("AIInsightsV2Test", aiInsightsV2TestSchema);
