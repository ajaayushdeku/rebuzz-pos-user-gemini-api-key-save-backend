const mongoose = require("mongoose");

const { PERIOD_KINDS } = require("../helpers/analyticsPeriods");

/**
 * A generated insight for one business, one closed analytics period, one
 * section — kept for good.
 *
 * Deliberately a different collection from `aiInsightCache`, not a longer TTL on
 * it, because the two answer different questions:
 *
 *   aiInsightCache   "what did we say about today?"      expires after 26h
 *   aiInsights       "what did we say about September?"  never expires
 *
 * September's figures are final. An insight about them does not go stale, so
 * expiring it would mean paying a provider again for the same answer — which
 * is the whole reason this collection exists. `aiInsightCache` stays as it is
 * for the callers that really are about current data: the sales forecast and
 * the offer scheduler.
 *
 * ── Why `promptVersion` is part of the identity ───────────────────────────────
 * With no expiry, a stored answer outlives the prompt that produced it. Without
 * the version in the key, improving a section's prompt from v3 to v4 would serve
 * the v3 answer for ever and the improvement would never be seen. With it, v4 is
 * a different document: the new answer is generated once, and the old one stays
 * readable until it is deliberately removed.
 */

const insightActionSchema = new mongoose.Schema(
  {
    actionId: {
      type: String,
      required: true,
    },

    actionType: {
      type: String,
      enum: [
        "price-updated",
        "cost-price-updated",
        "discount-removed",
        "promotion-created",
        "discount-created",
        "catalogue-item-created",
        "addon-created",
        "addon-added",
        "inventory-updated",
      ],
      required: true,
    },

    // An action is recorded only after its POS operation succeeds.
    status: {
      type: String,
      enum: ["completed"],
      default: "completed",
      required: true,
    },

    productId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },

    variantId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },

    discountId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },

    offerId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },

    addonId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },

    previousValue: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    appliedValue: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    details: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    completedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: false },
);

const itemStatusSchema = new mongoose.Schema(
  {
    suggestionId: {
      type: String,
      required: true,
    },

    status: {
      type: String,
      enum: [
        "added",
        "partially_applied",
        "dismissed",
        "applied",
        "approved",
        "disapproved",
        "deferred",
        "pending",
        "failed",
      ],
      required: true,
    },

    // Menu Suggestions
    addedProductId: {
      type: mongoose.Schema.Types.ObjectId,
      // ref: "Product",
      default: null,
    },

    addedAddonId: {
      type: mongoose.Schema.Types.ObjectId,
      // ref: "Addon",
      default: null,
    },

    addedAt: {
      type: Date,
      default: null,
    },

    // Pricing Opportunities
    actionType: {
      type: String,
      enum: [
        // Existing operations
        "price-updated",
        "discount-removed",
        "discount-applied",
        "freebie-created",

        // New operations
        "cost-price-updated",
        "product-created",
        "discount-created",
        "discount-updated",
        "promotion-created",

        null,
      ],
      default: null,
    },

    productId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },

    variantId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },

    discountId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },

    offerId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },

    previousValue: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    appliedValue: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    appliedAt: {
      type: Date,
      default: null,
    },

    dismissedAt: {
      type: Date,
      default: null,
    },

    reviewedAt: {
      type: Date,
      default: null,
    },

    actions: {
      type: [insightActionSchema],
      default: [],
      validate: {
        validator: (actions) => actions.length <= 2,
        message: "A suggestion can have a maximum of two executable actions.",
      },
    },

    plannedActionCount: {
      type: Number,
      enum: [1, 2],
      default: null,
    },

    actionError: {
      type: String,
      default: null,
    },
  },

  { _id: false },
);

/**
 * One metric's current-period value and its previous-period comparison.
 *
 * If the previous value is zero or the comparison is unavailable,
 * changePercent remains null. Never manufacture a 100% increase.
 */
const comparisonMetricSchema = new mongoose.Schema(
  {
    current: {
      type: Number,
      required: true,
    },

    previous: {
      type: Number,
      default: null,
    },

    change: {
      type: Number,
      default: null,
    },

    changePercent: {
      type: Number,
      default: null,
    },

    comparisonAvailable: {
      type: Boolean,
      default: false,
    },
  },
  { _id: false },
);

/**
 * A single calendar day's product performance.
 *
 * date format: YYYY-MM-DD
 */
const dailySalesSchema = new mongoose.Schema(
  {
    date: {
      type: String,
      required: true,
    },

    unitsSold: {
      type: Number,
      required: true,
      default: 0,
    },

    revenue: {
      type: Number,
      required: true,
      default: 0,
    },
  },
  { _id: false },
);

/**
 * Product performance aggregated by calendar week.
 *
 * weekStart and weekEnd represent the calendar week's boundaries.
 * A partial first or last week only includes days inside the selected period.
 */
const weeklySalesSchema = new mongoose.Schema(
  {
    weekStart: {
      type: String,
      required: true,
    },

    weekEnd: {
      type: String,
      required: true,
    },

    unitsSold: {
      type: Number,
      required: true,
      default: 0,
    },

    revenue: {
      type: Number,
      required: true,
      default: 0,
    },
  },
  { _id: false },
);

/**
 * The best-selling calendar day for this product.
 */
const bestSellingDaySchema = new mongoose.Schema(
  {
    date: {
      type: String,
      default: null,
    },

    unitsSold: {
      type: Number,
      default: 0,
    },

    revenue: {
      type: Number,
      default: 0,
    },
  },
  { _id: false },
);

/**
 * A deterministic performance classification.
 * These values are calculated by the backend, not generated by AI.
 */
const performanceHighlightSchema = new mongoose.Schema(
  {
    code: {
      type: String,
      enum: [
        "strong_performer",
        "high_demand",
        "declining_sales",
        "high_profit_margin",
        "low_profit_margin",
        "consistent_performance",
      ],
      required: true,
    },

    label: {
      type: String,
      required: true,
    },

    tone: {
      type: String,
      enum: ["success", "info", "warning", "danger", "neutral"],
      default: "neutral",
    },
  },
  { _id: false },
);

/**
 * All system-calculated analytics for one Top Items product.
 *
 * itemId connects this record to the corresponding AI-generated item
 * in the parent document's `items` array.
 */
const topItemAnalyticsSchema = new mongoose.Schema(
  {
    itemId: {
      type: String,
      required: true,
    },

    productId: {
      type: String,
      default: null,
    },

    metrics: {
      unitsSold: {
        type: comparisonMetricSchema,
        required: true,
      },

      revenue: {
        type: comparisonMetricSchema,
        required: true,
      },

      netProfit: {
        type: comparisonMetricSchema,
        required: true,
      },

      averageSellingPrice: {
        type: comparisonMetricSchema,
        required: true,
      },

      revenueSharePct: {
        type: comparisonMetricSchema,
        required: true,
      },

      profitMarginPct: {
        type: comparisonMetricSchema,
        required: true,
      },
    },

    trend: {
      daily: {
        type: [dailySalesSchema],
        default: [],
      },

      weekly: {
        type: [weeklySalesSchema],
        default: [],
      },
    },

    bestSellingDay: {
      type: bestSellingDaySchema,
      default: null,
    },

    averageDailyUnitsSold: {
      type: Number,
      default: 0,
    },

    performanceHighlight: {
      type: performanceHighlightSchema,
      default: null,
    },
  },
  { _id: false },
);

/**
 * Complete Top Items analytics snapshot for the selected period.
 */
const topItemsAnalyticsSchema = new mongoose.Schema(
  {
    schemaVersion: {
      type: String,
      default: "v1",
    },

    calculatedAt: {
      type: Date,
      required: true,
    },

    currency: {
      type: String,
      default: null,
    },

    periodDayCount: {
      type: Number,
      required: true,
    },

    // Total business revenue, used as the revenue-share denominator.
    businessRevenue: {
      type: comparisonMetricSchema,
      required: true,
    },

    // Total business revenue for the equivalent previous period.
    previousBusinessRevenue: {
      type: Number,
      default: null,
    },

    previousPeriod: {
      start: {
        type: Date,
        default: null,
      },

      end: {
        type: Date,
        default: null,
      },
    },

    items: {
      type: [topItemAnalyticsSchema],
      default: [],
    },
  },
  { _id: false },
);

const aiInsightsSchema = new mongoose.Schema(
  {
    // String, not ObjectId, for the same reason as the other models here: the
    // id arrives from the POS API's answer, and casting it would couple this
    // service to that id format. Becomes { type: ObjectId, ref: "Business" }
    // when this moves into khajaGharBackend.
    businessId: {
      type: String,
      required: true,
      index: true,
    },
    adminId: {
      type: String,
      required: true,
    },

    /**
     * Which period this describes. `kind` and `id` together, never a single
     * composite string: a query for "every monthly insight" is then an index
     * prefix rather than a regex.
     */
    periodKind: {
      type: String,
      required: true,
      enum: PERIOD_KINDS,
    },
    periodId: {
      type: String,
      required: true,
    },

    /**
     * The period's own bounds, copied from the registry at write time.
     *
     * Denormalised on purpose. It lets the newest periods be listed by date
     * without parsing ids in the database, and it records which window the
     * answer actually described — so a later change to a period's definition
     * cannot silently relabel insights already generated under the old one.
     */
    periodStart: {
      type: Date,
      required: true,
    },
    periodEnd: {
      type: Date,
      required: true,
    },

    /** "pricing", "slow-items", … — the section as the route names it. */
    section: {
      type: String,
      required: true,
    },

    /** The prompt that produced this. Part of the identity; see above. */
    promptVersion: {
      type: String,
      required: true,
      default: "v1",
    },

    /**
     * What kind of result this document contains.
     *
     * - insight: normal AI-generated section analysis.
     * - guidance: AI-generated explanation for insufficient period data.
     * - empty: analysis ran successfully but found nothing actionable.
     *
     * Defaults to "insight" for compatibility with existing documents and
     * write operations.
     */
    resultType: {
      type: String,
      enum: ["insight", "empty_state_guidance"],
      default: "insight",
    },

    /**
     * The cards, as their own array rather than inside the answer blob.
     *
     * This is what makes "generate more" a single atomic `$push` instead of a
     * read, a merge and a write — two tabs appending at once would otherwise
     * each write the list they read, and one batch would vanish.
     */
    items: {
      type: [mongoose.Schema.Types.Mixed],
      default: [],
    },

    /**
     * Individual generated batches.
     *
     * Used by Top Items to preserve the original three-card batch boundaries.
     * `items` remains the flat, backwards-compatible collection of all cards.
     */
    itemBatches: {
      type: [[mongoose.Schema.Types.Mixed]],
      default: [],
    },

    /**
     * Anything else the section's schema returned — `windows`, `reason`.
     *
     * Kept apart from `items` so appending cannot disturb it, and shapeless
     * because each section asks the model for a different answer.
     */
    extra: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    /**
     * The figures the answer was based on — order count, revenue, items sold.
     *
     * Supplied by the caller, which is the side that read the reports. Stored
     * so a stored insight stays explicable months later ("based on 1,240
     * orders"), and so an odd-looking answer can be checked against what it
     * was given rather than guessed about.
     */
    basis: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    /**
     * Structured, system-calculated analytics.
     *
     * Currently used by Top Items. Kept separate from AI-generated
     * items and the flexible `extra` field.
     */
    analytics: {
      type: topItemsAnalyticsSchema,
      default: null,
    },

    /** The model that wrote it, as the provider reported it back. */
    model: {
      type: String,
      default: null,
    },

    /** Which provider answered, so a stored insight can say where it came from. */
    provider: {
      type: String,
      default: null,
    },

    /**
     * The provider and model configured when this was written.
     *
     * Not used to invalidate anything — a closed period's insight stays valid
     * whoever wrote it — but it is what lets the UI say "generated by Gemini
     * Flash" and what makes a regeneration under a new model explicable.
     */
    settingsModel: {
      type: String,
      default: null,
    },

    /** When the first answer was written. Not moved by a housekeeping write. */
    generatedAt: {
      type: Date,
      required: true,
    },

    /** Bumped by each regeneration, so "how often is this being redone" is visible. */
    revision: {
      type: Number,
      default: 1,
    },

    lastRegeneratedAt: {
      type: Date,
      default: null,
    },

    /** How many "generate more" batches have been added, the first included. */
    batches: {
      type: Number,
      default: 1,
    },

    /** The model had nothing further to add; asking again would pay for silence. */
    noMore: {
      type: Boolean,
      default: false,
    },

    /**
     * User actions associated with generated suggestion cards.
     *
     * Kept separately from `items` so regenerating AI content cannot erase
     * previously recorded user actions.
     */
    itemStatuses: {
      type: [itemStatusSchema],
      default: [],
    },
  },
  {
    timestamps: true,
  },
);

/**
 * One answer per business, period, section and prompt version.
 *
 * Also the read path: a compound index serves queries on its own prefix, so
 * this one index answers "every section for this business and period" and
 * "every monthly insight for this business" as well. No second index needed
 * for the page load.
 */
aiInsightsSchema.index(
  { businessId: 1, periodKind: 1, periodId: 1, section: 1, promptVersion: 1 },
  { unique: true },
);

/**
 * For the period picker: which periods this business has insights for, newest
 * first. `periodId` sorts lexicographically for months and years but not across
 * kinds, which is why this sorts on the date instead.
 */
aiInsightsSchema.index({ businessId: 1, periodKind: 1, periodStart: -1 });

/** The shape that leaves the server, matching what the frontend already reads. */
aiInsightsSchema.methods.formatted = function () {
  const statusesById = new Map(
    (this.itemStatuses ?? []).map((entry) => [entry.suggestionId, entry]),
  );

  const items = (this.items ?? []).map((item) => {
    // Preserve unexpected or non-object entries without modification.
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return item;
    }

    const status = item.id ? statusesById.get(String(item.id)) : null;

    // Only approved Sales Recommendations may expose their proposed solution.
    // Other sections retain their existing formatting behavior.
    const isSalesRecommendation = this.section === "sales-recommendations";

    const { solution, ...itemWithoutSolution } = item;

    const canShowSolution =
      item.recommendation?.type === "visibility" ||
      ["approved", "applied"].includes(status?.status);

    const formattedItem =
      isSalesRecommendation && !canShowSolution ? itemWithoutSolution : item;

    // Merge persisted completion records into the original planned actions.
    // Never replace the AI-generated action definitions with tracking records.
    const recordedActionsById = new Map(
      (status?.actions ?? []).map((action) => [
        String(action.actionId),
        action,
      ]),
    );

    const formattedActions = Array.isArray(item.actions)
      ? item.actions.map((plannedAction) => {
          const recordedAction = recordedActionsById.get(
            String(plannedAction.actionId),
          );

          // This planned action has not been completed yet.
          if (!recordedAction) {
            return plannedAction;
          }

          // Preserve the original AI action definition and add completion metadata.
          return {
            ...plannedAction,
            status: "completed",

            ...(recordedAction.productId
              ? { completedProductId: String(recordedAction.productId) }
              : {}),

            ...(recordedAction.variantId
              ? { completedVariantId: String(recordedAction.variantId) }
              : {}),

            ...(recordedAction.discountId
              ? { completedDiscountId: String(recordedAction.discountId) }
              : {}),

            ...(recordedAction.offerId
              ? { completedOfferId: String(recordedAction.offerId) }
              : {}),

            ...(recordedAction.addonId
              ? { completedAddonId: String(recordedAction.addonId) }
              : {}),

            ...(recordedAction.previousValue != null
              ? { previousValue: recordedAction.previousValue }
              : {}),

            ...(recordedAction.appliedValue != null
              ? { appliedValue: recordedAction.appliedValue }
              : {}),

            ...(recordedAction.details != null
              ? { completionDetails: recordedAction.details }
              : {}),

            ...(recordedAction.completedAt
              ? { completedAt: recordedAction.completedAt.toISOString() }
              : {}),
          };
        })
      : null;

    return {
      ...formattedItem,

      ...(formattedActions ? { actions: formattedActions } : {}),

      // Persisted owner decision takes precedence over any stored item value.
      status: status?.status ?? "suggested",

      // Menu Suggestions
      ...(status?.addedProductId
        ? { addedProductId: String(status.addedProductId) }
        : {}),

      ...(status?.addedAddonId
        ? { addedAddonId: String(status.addedAddonId) }
        : {}),

      ...(status?.addedAt ? { addedAt: status.addedAt.toISOString() } : {}),

      // Pricing Opportunities
      ...(status?.actionType ? { actionType: status.actionType } : {}),

      ...(status?.productId ? { productId: String(status.productId) } : {}),

      ...(status?.variantId ? { variantId: String(status.variantId) } : {}),

      ...(status?.discountId ? { discountId: String(status.discountId) } : {}),

      ...(status?.offerId ? { offerId: String(status.offerId) } : {}),

      ...(status?.previousValue !== null && status?.previousValue !== undefined
        ? { previousValue: status.previousValue }
        : {}),

      ...(status?.appliedValue !== null && status?.appliedValue !== undefined
        ? { appliedValue: status.appliedValue }
        : {}),

      ...(status?.appliedAt
        ? { appliedAt: status.appliedAt.toISOString() }
        : {}),

      ...(status?.dismissedAt
        ? { dismissedAt: status.dismissedAt.toISOString() }
        : {}),

      ...(status?.reviewedAt
        ? { reviewedAt: status.reviewedAt.toISOString() }
        : {}),
    };
  });

  // Reuse the formatted items so batch cards also include their saved statuses.
  const formattedItemsById = new Map(
    items
      .filter(
        (item) =>
          item && typeof item === "object" && !Array.isArray(item) && item.id,
      )
      .map((item) => [String(item.id), item]),
  );

  const itemBatches = (this.itemBatches ?? []).map((batch) =>
    batch.map((item) => {
      if (
        !item ||
        typeof item !== "object" ||
        Array.isArray(item) ||
        !item.id
      ) {
        return item;
      }

      return formattedItemsById.get(String(item.id)) ?? item;
    }),
  );

  return {
    // Flexible section-specific properties first.
    ...(this.extra ?? {}),

    // Explicit document properties always take precedence.
    period: { kind: this.periodKind, id: this.periodId },
    section: this.section,
    promptVersion: this.promptVersion,
    resultType: this.resultType ?? "insight",
    items,
    ...(this.section === "top-items" ? { itemBatches } : {}),
    extra: this.extra ?? null,
    // System-calculated analytics, separate from AI-generated content.
    ...(this.section === "top-items"
      ? { analytics: this.analytics ?? null }
      : {}),
    basis: this.basis ?? null,
    model: this.model,
    provider: this.provider,
    generatedAt: this.generatedAt?.toISOString() ?? null,
    revision: this.revision,
    batches: this.batches,
    noMore: this.noMore,
    stored: true,
  };
};

const AIInsights = mongoose.model("AIInsights", aiInsightsSchema);

module.exports = AIInsights;
