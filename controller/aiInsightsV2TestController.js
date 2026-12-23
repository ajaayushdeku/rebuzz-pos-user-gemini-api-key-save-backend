const { aiFail, aiSuccess, aiInternalError } = require("../helpers/aiResponse");
const { describePeriod, isPeriodKind } = require("../helpers/analyticsPeriods");
const { isPromptVersion } = require("../helpers/insightSections");
const { aiInsightsV2TestStore } = require("../data/aiInsightsV2TestStore");

const ACTION_TYPES = new Set([
  "price-updated",
  "cost-price-updated",
  "discount-removed",
  "promotion-created",
  "discount-created",
  "catalogue-item-created",
  "addon-created",
  "addon-added",
  "inventory-updated",
]);

// This is the agreed action catalogue, enforced at the API boundary.
// Informational recommendations (for example, visibility suggestions) are
// deliberately absent because they are not executable POS operations.
const SECTION_ACTIONS = {
  pricing: ["price-updated", "discount-removed", "promotion-created", "discount-created"],
  "slow-items": ["price-updated", "promotion-created", "discount-created"],
  "no-sales-items": ["price-updated", "promotion-created", "discount-created"],
  "menu-suggestions": ["catalogue-item-created", "addon-created", "addon-added"],
  "sales-recommendations": ["price-updated", "cost-price-updated", "inventory-updated"],
};

const isMongoId = (value) =>
  typeof value === "string" && /^[a-f\\d]{24}$/i.test(value);

const optionalIdFields = [
  "productId",
  "variantId",
  "discountId",
  "offerId",
  "addonId",
];

const controller = {
  async completeAction(req, res) {
    try {
      const { kind, id, section, promptVersion, suggestionId } = req.params;
      const body = req.body ?? {};
      const {
        actionId,
        actionType,
        previousValue = null,
        appliedValue = null,
        details = null,
      } = body;

      if (!isPeriodKind(kind)) {
        return aiFail(res, 400, "INVALID_PERIOD_KIND");
      }

      const period = describePeriod(kind, id);
      if (!period) return aiFail(res, 400, "INVALID_PERIOD");
      if (!period.closed) return aiFail(res, 400, "PERIOD_NOT_CLOSED");

      if (
        typeof section !== "string" ||
        !Object.prototype.hasOwnProperty.call(SECTION_ACTIONS, section)
      ) {
        return aiFail(res, 400, "INVALID_SECTION");
      }

      if (!isPromptVersion(promptVersion)) {
        return aiFail(res, 400, "INVALID_PROMPT_VERSION");
      }

      if (
        typeof suggestionId !== "string" ||
        !suggestionId.trim() ||
        suggestionId.length > 200
      ) {
        return aiFail(res, 400, "INVALID_SUGGESTION_ID");
      }

      if (
        typeof actionId !== "string" ||
        !actionId.trim() ||
        actionId.length > 120
      ) {
        return aiFail(res, 400, "INVALID_ACTION_ID");
      }

      if (!ACTION_TYPES.has(actionType)) {
        return aiFail(res, 400, "INVALID_ACTION_TYPE");
      }

      if (!SECTION_ACTIONS[section].includes(actionType)) {
        return aiFail(res, 400, "ACTION_NOT_ALLOWED_FOR_SECTION");
      }

      const requiredReferences = {
        "price-updated": ["productId"],
        "cost-price-updated": ["productId"],
        "discount-removed": ["productId"],
        "promotion-created": ["offerId"],
        "discount-created": ["discountId"],
        "catalogue-item-created": ["productId"],
        "addon-created": ["addonId"],
        "addon-added": ["productId", "addonId"],
        "inventory-updated": ["productId"],
      };

      const action = { actionId, actionType };

      for (const field of optionalIdFields) {
        const value = body[field];
        if (value != null && !isMongoId(value)) {
          return aiFail(res, 400, `INVALID_${field.replace(/Id$/, "").toUpperCase()}_ID`);
        }
        action[field] = value ?? null;
      }

      for (const field of requiredReferences[actionType]) {
        if (!action[field]) {
          return aiFail(res, 400, `REQUIRED_${field.replace(/Id$/, "").toUpperCase()}_ID`);
        }
      }

      if (
        actionType === "price-updated" &&
        (typeof appliedValue !== "number" || !Number.isFinite(appliedValue) || appliedValue <= 0)
      ) {
        return aiFail(res, 400, "INVALID_APPLIED_PRICE");
      }

      if (
        actionType === "cost-price-updated" &&
        (typeof appliedValue !== "number" || !Number.isFinite(appliedValue) || appliedValue < 0)
      ) {
        return aiFail(res, 400, "INVALID_APPLIED_COST_PRICE");
      }

      for (const [field, value] of Object.entries({ previousValue, appliedValue })) {
        if (
          value !== null &&
          typeof value !== "string" &&
          (typeof value !== "number" || !Number.isFinite(value))
        ) {
          return aiFail(res, 400, `INVALID_${field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`).toUpperCase()}`);
        }
      }

      if (details !== null) {
        let serialized;
        try {
          serialized = JSON.stringify(details);
        } catch {
          return aiFail(res, 400, "INVALID_ACTION_DETAILS");
        }
        if (serialized.length > 8000) {
          return aiFail(res, 400, "ACTION_DETAILS_TOO_LARGE");
        }
      }

      action.previousValue = previousValue;
      action.appliedValue = appliedValue;
      action.details = details;

      const result = await aiInsightsV2TestStore.recordCompletedAction(
        {
          businessId: req.businessId,
          period,
          section,
          promptVersion,
          suggestionId,
        },
        { action, adminId: req.adminId },
      );

      if (!result.document) {
        return aiFail(res, 500, "ACTION_RECORD_FAILED");
      }

      if (result.limitReached) {
        return aiFail(res, 409, "ACTION_LIMIT_REACHED", {
          maxActionsPerSuggestion: 2,
        });
      }

      if (result.alreadyRecorded && !result.sameAction) {
        return aiFail(res, 409, "ACTION_ID_CONFLICT", {
          data: result.document,
        });
      }

      return aiSuccess(res, {
        data: result.document,
        alreadyRecorded: result.alreadyRecorded,
        maxActionsPerSuggestion: 2,
      });
    } catch (err) {
      return aiInternalError(res, err);
    }
  },
};

module.exports = { aiInsightsV2TestController: controller };
