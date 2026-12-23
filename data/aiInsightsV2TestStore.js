const AIInsightsV2Test = require("../models/aiInsightsV2Test");

const identityOf = ({
  businessId,
  period,
  section,
  promptVersion,
  suggestionId,
}) => ({
  businessId,
  periodKind: period.kind,
  periodId: period.id,
  section,
  promptVersion,
  suggestionId,
});

const sameAction = (existing, incoming) =>
  existing.actionType === incoming.actionType &&
  String(existing.productId ?? "") === String(incoming.productId ?? "") &&
  String(existing.variantId ?? "") === String(incoming.variantId ?? "") &&
  String(existing.discountId ?? "") === String(incoming.discountId ?? "") &&
  String(existing.offerId ?? "") === String(incoming.offerId ?? "") &&
  String(existing.addonId ?? "") === String(incoming.addonId ?? "") &&
  JSON.stringify(existing.previousValue ?? null) ===
    JSON.stringify(incoming.previousValue ?? null) &&
  JSON.stringify(existing.appliedValue ?? null) ===
    JSON.stringify(incoming.appliedValue ?? null) &&
  JSON.stringify(existing.details ?? null) ===
    JSON.stringify(incoming.details ?? null);

const aiInsightsV2TestStore = {
  async recordCompletedAction(key, { action, adminId }) {
    const identity = identityOf(key);

    // Create the suggestion record once. The unique compound index makes
    // concurrent first writes converge on the same record.
    await AIInsightsV2Test.updateOne(
      identity,
      {
        $setOnInsert: {
          ...identity,
          adminId,
          actions: [],
        },
      },
      { upsert: true },
    );

    const incoming = {
      ...action,
      status: "completed",
      completedAt: new Date(),
    };

    // Atomic size check: two concurrent requests cannot add a third action.
    const document = await AIInsightsV2Test.findOneAndUpdate(
      {
        ...identity,
        "actions.actionId": { $ne: action.actionId },
        $expr: {
          $lt: [{ $size: { $ifNull: ["$actions", []] } }, 2],
        },
      },
      { $push: { actions: incoming }, $set: { adminId } },
      { new: true, runValidators: true },
    );

    if (document) {
      return { document, alreadyRecorded: false, sameAction: true, limitReached: false };
    }

    const current = await AIInsightsV2Test.findOne(identity);
    const existing = current?.actions?.find(
      (entry) => entry.actionId === action.actionId,
    );

    if (existing) {
      return {
        document: current,
        alreadyRecorded: true,
        sameAction: sameAction(existing, action),
        limitReached: false,
      };
    }

    return {
      document: current,
      alreadyRecorded: false,
      sameAction: false,
      limitReached: (current?.actions?.length ?? 0) >= 2,
    };
  },
};

module.exports = { aiInsightsV2TestStore };
