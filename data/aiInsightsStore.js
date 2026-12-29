const AIInsights = require("../models/aiInsights");

/**
 * Every read and write of stored period insights, behind one small interface.
 *
 * The controller talks to this and never to the model. That is not ceremony: the
 * plan is to move this collection to Firestore once the behaviour is settled
 * here, and with the call sites speaking in terms of `readPeriod`, `store`,
 * `replace` and `appendItems`, that move is a second implementation of this one
 * file rather than a change to the request path. The two would then be
 * interchangeable, and testable against each other.
 *
 * Nothing here decides *whether* to generate — that is the controller's
 * decision, because it is the one that costs money.
 */

/** The identity of a single stored answer. Every function takes this shape. */
const keyOf = ({ businessId, period, section, promptVersion }) => ({
  businessId,
  periodKind: period.kind,
  periodId: period.id,
  section,
  promptVersion,
});

const findItemStatus = (document, suggestionId) =>
  document?.itemStatuses?.find((entry) => entry.suggestionId === suggestionId);

const hasSuggestion = (document, suggestionId) =>
  document?.items?.some(
    (item) =>
      item &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      String(item.id) === suggestionId,
  );

const aiInsightsStore = {
  /**
   * Every section stored for one business and period.
   */
  async readPeriod(businessId, period) {
    return AIInsights.find({
      businessId,
      periodKind: period.kind,
      periodId: period.id,
    }).sort({ section: 1, generatedAt: 1 });
  },

  /** One stored answer, or null. */
  async readSection(key) {
    return AIInsights.findOne(keyOf(key));
  },

  /**
   * Delete every saved prompt version for one section of one period.
   */
  async deleteSection({ businessId, period, section }) {
    return AIInsights.deleteMany({
      businessId,
      periodKind: period.kind,
      periodId: period.id,
      section,
    });
  },

  /**
   * Keep a freshly generated answer.
   *
   * `itemBatches` is optional and is currently used only by Top Items.
   * The normal flat `items` array remains the source of truth for compatibility.
   */
  async store(
    key,
    {
      periodStart,
      periodEnd,
      adminId,
      items,
      itemBatches,
      analytics,
      extra,
      basis,
      resultType = "insight",
      model,
      provider,
      settingsModel,
      generatedAt,
    },
  ) {
    return AIInsights.findOneAndUpdate(
      keyOf(key),
      {
        $set: {
          adminId,
          periodStart,
          periodEnd,
          resultType,
          items,
          extra,
          basis,

          // System-calculated analytics (Top Items only).
          ...(analytics !== undefined ? { analytics } : {}),

          model,
          provider,
          settingsModel,

          // Only Top Items supplies this field.
          ...(Array.isArray(itemBatches) ? { itemBatches } : {}),
        },
        $setOnInsert: {
          generatedAt,
          revision: 1,
          batches: 1,
          noMore: false,
        },
      },
      {
        new: true,
        upsert: true,
        setDefaultsOnInsert: true,
      },
    );
  },

  /**
   * Replace an answer with a newly generated one — what Regenerate does.
   *
   * Generated cards and batches are replaced, but itemStatuses are preserved
   * so user actions remain recorded across regeneration.
   */
  async replace(
    key,
    {
      items,
      itemBatches,
      analytics,
      extra,
      basis,
      resultType = "insight",
      model,
      provider,
      settingsModel,
      generatedAt,
    },
  ) {
    return AIInsights.findOneAndUpdate(
      keyOf(key),
      {
        $set: {
          resultType,
          items,
          extra,
          basis,

          ...(analytics !== undefined ? { analytics } : {}),

          model,
          provider,
          settingsModel,
          lastRegeneratedAt: generatedAt,
          batches: 1,
          noMore: false,

          // Reset Top Items batch history on regeneration.
          ...(Array.isArray(itemBatches) ? { itemBatches } : {}),

          // itemStatuses: [],
        },
        $inc: {
          revision: 1,
        },
      },
      {
        new: true,
      },
    );
  },

  /**
   * Add a further batch of cards — what Generate more does.
   *
   * All sections continue appending to the flat `items` array.
   * Top Items additionally stores each generated batch as a nested array.
   *
   * `trackBatch` should be true only for Top Items.
   */
  async appendItems(
    key,
    {
      items,
      model,
      generatedAt,
      noMore = false,
      trackBatch = false,
      incrementBatch = !trackBatch || items.length > 0,
    },
  ) {
    const push = {
      // Maintain the existing flat items array.
      items: {
        $each: items,
      },
    };

    // Store the complete Top Items batch as one nested array.
    if (trackBatch && items.length > 0) {
      push.itemBatches = items;
    }

    const update = {
      $push: push,
      $set: {
        noMore,
        model,
        lastRegeneratedAt: generatedAt,
      },
    };

    // An empty exhaustion request must not count as another generated batch.
    if (incrementBatch) {
      update.$inc = {
        batches: 1,
      };
    }

    return AIInsights.findOneAndUpdate(keyOf(key), update, {
      new: true,
    });
  },

  /**
   * Which periods this business already has insights for, newest first.
   */
  async listPeriods(businessId, periodKind, limit = 24) {
    return AIInsights.aggregate([
      {
        $match: {
          businessId,
          periodKind,
        },
      },
      {
        $group: {
          _id: "$periodId",
          periodStart: {
            $first: "$periodStart",
          },
          sections: {
            $addToSet: "$section",
          },
          lastGeneratedAt: {
            $max: "$generatedAt",
          },
        },
      },
      {
        $sort: {
          periodStart: -1,
        },
      },
      {
        $limit: limit,
      },
      {
        $project: {
          _id: 0,
          id: "$_id",
          periodStart: 1,
          sections: 1,
          sectionCount: {
            $size: "$sections",
          },
          lastGeneratedAt: 1,
        },
      },
    ]);
  },

  /**
   * List saved insights for the management page.
   */
  async listSavedInsights(
    businessId,
    { periodKind, section, search, page = 1, limit = 10 } = {},
  ) {
    const match = {
      businessId,
    };

    if (periodKind) {
      match.periodKind = periodKind;
    }

    if (section) {
      match.section = section;
    }

    if (search?.trim()) {
      const escapedSearch = search
        .trim()
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

      const searchRegex = new RegExp(escapedSearch, "i");

      match.$or = [
        {
          periodId: searchRegex,
        },
        {
          section: searchRegex,
        },
      ];
    }

    const skip = (page - 1) * limit;

    const result = await AIInsights.aggregate([
      {
        $match: match,
      },
      {
        $addFields: {
          lastUpdatedAt: {
            $max: [
              "$generatedAt",
              {
                $ifNull: ["$lastRegeneratedAt", "$generatedAt"],
              },
            ],
          },
        },
      },
      {
        $sort: {
          lastUpdatedAt: -1,
          _id: -1,
        },
      },
      {
        $group: {
          _id: {
            periodKind: "$periodKind",
            periodId: "$periodId",
            section: "$section",
          },
          latest: {
            $first: "$$ROOT",
          },
          lastUpdatedAt: {
            $max: "$lastUpdatedAt",
          },
          versionCount: {
            $sum: 1,
          },
          promptVersions: {
            $addToSet: "$promptVersion",
          },
        },
      },
      {
        $project: {
          _id: 0,
          periodKind: "$_id.periodKind",
          periodId: "$_id.periodId",
          periodStart: "$latest.periodStart",
          periodEnd: "$latest.periodEnd",
          section: "$_id.section",
          promptVersion: "$latest.promptVersion",
          promptVersions: 1,
          versionCount: 1,
          generatedAt: "$latest.generatedAt",
          lastRegeneratedAt: "$latest.lastRegeneratedAt",
          lastUpdatedAt: 1,
          provider: "$latest.provider",
          model: "$latest.model",
          settingsModel: "$latest.settingsModel",
          revision: "$latest.revision",
          batches: "$latest.batches",
          resultType: "$latest.resultType",
          extra: "$latest.extra",
          itemCount: {
            $size: {
              $ifNull: ["$latest.items", []],
            },
          },
        },
      },
      {
        $sort: {
          lastUpdatedAt: -1,
          periodStart: -1,
        },
      },
      {
        $facet: {
          items: [
            {
              $skip: skip,
            },
            {
              $limit: limit,
            },
          ],
          metadata: [
            {
              $count: "total",
            },
          ],
        },
      },
    ]);

    const items = result[0]?.items ?? [];
    const total = result[0]?.metadata[0]?.total ?? 0;

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  },

  /**
   * Mark a suggestion as added to the POS catalogue.
   */
  async markItemAdded(key, { suggestionId, productId, addonId }) {
    const identity = keyOf(key);
    const now = new Date();

    const hasProductId = Boolean(productId);
    const hasAddonId = Boolean(addonId);

    if (hasProductId === hasAddonId) {
      throw new Error("Exactly one of productId or addonId is required");
    }

    const isProduct = hasProductId;
    const associationField = isProduct ? "addedProductId" : "addedAddonId";
    const associationId = isProduct ? productId : addonId;

    const itemFilter = {
      ...identity,
      items: {
        $elemMatch: {
          id: suggestionId,
        },
      },
    };

    let document = await AIInsights.findOneAndUpdate(
      {
        ...itemFilter,
        itemStatuses: {
          $elemMatch: {
            suggestionId,
            status: {
              $ne: "added",
            },
          },
        },
      },
      {
        $set: {
          "itemStatuses.$[entry].status": "added",
          [`itemStatuses.$[entry].${associationField}`]: associationId,
          "itemStatuses.$[entry].addedAt": now,
          "itemStatuses.$[entry].dismissedAt": null,
        },
        $unset: {
          [`itemStatuses.$[entry].${isProduct ? "addedAddonId" : "addedProductId"}`]: 1,
        },
      },
      {
        new: true,
        runValidators: true,
        arrayFilters: [
          {
            "entry.suggestionId": suggestionId,
            "entry.status": {
              $ne: "added",
            },
          },
        ],
      },
    );

    if (document) {
      return {
        document,
        alreadyAdded: false,
        sameAssociation: true,
      };
    }

    document = await AIInsights.findOneAndUpdate(
      {
        ...itemFilter,
        itemStatuses: {
          $not: {
            $elemMatch: {
              suggestionId,
            },
          },
        },
      },
      {
        $push: {
          itemStatuses: {
            suggestionId,
            status: "added",
            [associationField]: associationId,
            addedAt: now,
            dismissedAt: null,
          },
        },
      },
      {
        new: true,
        runValidators: true,
      },
    );

    if (document) {
      return {
        document,
        alreadyAdded: false,
        sameAssociation: true,
      };
    }

    document = await AIInsights.findOne(identity);

    if (!hasSuggestion(document, suggestionId)) {
      return {
        document: null,
        alreadyAdded: false,
        sameAssociation: false,
      };
    }

    const existingStatus = findItemStatus(document, suggestionId);

    if (existingStatus?.status === "added") {
      const existingId = existingStatus[associationField];

      return {
        document,
        alreadyAdded: true,
        sameAssociation: String(existingId) === String(associationId),
      };
    }

    return {
      document,
      alreadyAdded: false,
      sameAssociation: false,
    };
  },

  /**
   * Dismiss a suggestion without removing its generated content.
   */
  async dismissItem(key, { suggestionId }) {
    const identity = keyOf(key);

    const itemFilter = {
      ...identity,
      items: {
        $elemMatch: {
          id: suggestionId,
        },
      },
    };

    const now = new Date();

    let document = await AIInsights.findOneAndUpdate(
      {
        ...itemFilter,
        itemStatuses: {
          $elemMatch: {
            suggestionId,
            status: {
              $ne: "added",
            },
          },
        },
      },
      {
        $set: {
          "itemStatuses.$[entry].status": "dismissed",
          "itemStatuses.$[entry].dismissedAt": now,
          "itemStatuses.$[entry].addedProductId": null,
          "itemStatuses.$[entry].addedAddonId": null,
          "itemStatuses.$[entry].addedAt": null,
        },
      },
      {
        new: true,
        runValidators: true,
        arrayFilters: [
          {
            "entry.suggestionId": suggestionId,
            "entry.status": {
              $ne: "added",
            },
          },
        ],
      },
    );

    if (document) return document;

    document = await AIInsights.findOneAndUpdate(
      {
        ...itemFilter,
        itemStatuses: {
          $not: {
            $elemMatch: {
              suggestionId,
            },
          },
        },
      },
      {
        $push: {
          itemStatuses: {
            suggestionId,
            status: "dismissed",
            dismissedAt: now,
            addedProductId: null,
            addedAddonId: null,
            addedAt: null,
          },
        },
      },
      {
        new: true,
        runValidators: true,
      },
    );

    if (document) return document;

    document = await AIInsights.findOne(identity);

    if (!hasSuggestion(document, suggestionId)) {
      return null;
    }

    return document;
  },

  /**
   * Record a successfully applied Pricing Opportunities action.
   */
  async applyPricingAction(
    key,
    {
      suggestionId,
      actionType,
      productId,
      variantId = null,
      previousValue = null,
      appliedValue = null,
    },
  ) {
    const identity = keyOf(key);
    const now = new Date();

    const itemFilter = {
      ...identity,
      items: {
        $elemMatch: {
          id: suggestionId,
        },
      },
    };

    const actionStatus = {
      status: "applied",
      actionType,
      productId,
      variantId,
      previousValue,
      appliedValue,
      appliedAt: now,
      dismissedAt: null,
    };

    let document = await AIInsights.findOneAndUpdate(
      {
        ...itemFilter,
        itemStatuses: {
          $elemMatch: {
            suggestionId,
            status: "dismissed",
          },
        },
      },
      {
        $set: {
          "itemStatuses.$[entry].status": "applied",
          "itemStatuses.$[entry].actionType": actionType,
          "itemStatuses.$[entry].productId": productId,
          "itemStatuses.$[entry].variantId": variantId,
          "itemStatuses.$[entry].previousValue": previousValue,
          "itemStatuses.$[entry].appliedValue": appliedValue,
          "itemStatuses.$[entry].appliedAt": now,
          "itemStatuses.$[entry].dismissedAt": null,
        },
      },
      {
        new: true,
        runValidators: true,
        arrayFilters: [
          {
            "entry.suggestionId": suggestionId,
            "entry.status": "dismissed",
          },
        ],
      },
    );

    if (document) {
      return {
        document,
        alreadyApplied: false,
        sameAction: true,
      };
    }

    document = await AIInsights.findOneAndUpdate(
      {
        ...itemFilter,
        itemStatuses: {
          $not: {
            $elemMatch: {
              suggestionId,
            },
          },
        },
      },
      {
        $push: {
          itemStatuses: {
            suggestionId,
            ...actionStatus,
          },
        },
      },
      {
        new: true,
        runValidators: true,
      },
    );

    if (document) {
      return {
        document,
        alreadyApplied: false,
        sameAction: true,
      };
    }

    document = await AIInsights.findOne(identity);

    if (!hasSuggestion(document, suggestionId)) {
      return {
        document: null,
        alreadyApplied: false,
        sameAction: false,
      };
    }

    const existingStatus = findItemStatus(document, suggestionId);

    if (existingStatus?.status === "applied") {
      const sameAction =
        existingStatus.actionType === actionType &&
        String(existingStatus.productId) === String(productId) &&
        String(existingStatus.variantId ?? "") === String(variantId ?? "") &&
        existingStatus.previousValue === previousValue &&
        existingStatus.appliedValue === appliedValue;

      return {
        document,
        alreadyApplied: true,
        sameAction,
      };
    }

    return {
      document,
      alreadyApplied: false,
      sameAction: false,
    };
  },

  /**
   * Record a successfully completed Slow-Moving Items action.
   */
  async completeSlowItemAction(
    key,
    {
      suggestionId,
      actionType,
      productId,
      variantId = null,
      discountId = null,
      offerId = null,
    },
  ) {
    const identity = keyOf(key);
    const now = new Date();

    const itemFilter = {
      ...identity,
      items: {
        $elemMatch: {
          id: suggestionId,
        },
      },
    };

    const actionDetails = {
      actionType,
      productId,
      variantId,
      discountId: actionType === "discount-applied" ? discountId : null,
      offerId: actionType === "freebie-created" ? offerId : null,
    };

    const existingDocument = await AIInsights.findOne(identity).lean();

    console.log("[slow-item completion debug]", {
      identity,
      requestedSuggestionId: suggestionId,
      documentFound: Boolean(existingDocument),
      storedSuggestionIds: existingDocument?.items?.map((item) => ({
        id: item?.id,
        ref: item?.ref,
      })),
    });

    let document = await AIInsights.findOneAndUpdate(
      {
        ...itemFilter,
        itemStatuses: {
          $elemMatch: {
            suggestionId,
            status: "dismissed",
          },
        },
      },
      {
        $set: {
          "itemStatuses.$[entry].status": "applied",
          "itemStatuses.$[entry].actionType": actionDetails.actionType,
          "itemStatuses.$[entry].productId": actionDetails.productId,
          "itemStatuses.$[entry].variantId": actionDetails.variantId,
          "itemStatuses.$[entry].discountId": actionDetails.discountId,
          "itemStatuses.$[entry].offerId": actionDetails.offerId,
          "itemStatuses.$[entry].previousValue": null,
          "itemStatuses.$[entry].appliedValue": null,
          "itemStatuses.$[entry].appliedAt": now,
          "itemStatuses.$[entry].dismissedAt": null,
        },
      },
      {
        new: true,
        runValidators: true,
        arrayFilters: [
          {
            "entry.suggestionId": suggestionId,
            "entry.status": "dismissed",
          },
        ],
      },
    );

    if (document) {
      return {
        document,
        alreadyApplied: false,
        sameAction: true,
      };
    }

    document = await AIInsights.findOneAndUpdate(
      {
        ...itemFilter,
        itemStatuses: {
          $not: {
            $elemMatch: {
              suggestionId,
            },
          },
        },
      },
      {
        $push: {
          itemStatuses: {
            suggestionId,
            status: "applied",
            ...actionDetails,
            previousValue: null,
            appliedValue: null,
            appliedAt: now,
            dismissedAt: null,
          },
        },
      },
      {
        new: true,
        runValidators: true,
      },
    );

    if (document) {
      return {
        document,
        alreadyApplied: false,
        sameAction: true,
      };
    }

    document = await AIInsights.findOne(identity);

    if (!hasSuggestion(document, suggestionId)) {
      return {
        document: null,
        alreadyApplied: false,
        sameAction: false,
      };
    }

    const existingStatus = findItemStatus(document, suggestionId);

    if (existingStatus?.status === "applied") {
      const sameAction =
        existingStatus.actionType === actionDetails.actionType &&
        String(existingStatus.productId ?? "") ===
          String(actionDetails.productId ?? "") &&
        String(existingStatus.variantId ?? "") ===
          String(actionDetails.variantId ?? "") &&
        String(existingStatus.discountId ?? "") ===
          String(actionDetails.discountId ?? "") &&
        String(existingStatus.offerId ?? "") ===
          String(actionDetails.offerId ?? "");

      return {
        document,
        alreadyApplied: true,
        sameAction,
      };
    }

    return {
      document,
      alreadyApplied: false,
      sameAction: false,
    };
  },

  /**
   * Dismiss a Pricing Opportunities suggestion.
   */
  async dismissPricingItem(key, { suggestionId }) {
    const identity = keyOf(key);

    const itemFilter = {
      ...identity,
      items: {
        $elemMatch: {
          id: suggestionId,
        },
      },
    };

    const now = new Date();

    let document = await AIInsights.findOneAndUpdate(
      {
        ...itemFilter,
        itemStatuses: {
          $elemMatch: {
            suggestionId,
            status: "dismissed",
          },
        },
      },
      {
        $set: {
          "itemStatuses.$[entry].dismissedAt": now,
        },
      },
      {
        new: true,
        arrayFilters: [
          {
            "entry.suggestionId": suggestionId,
            "entry.status": "dismissed",
          },
        ],
      },
    );

    if (document) return document;

    document = await AIInsights.findOneAndUpdate(
      {
        ...itemFilter,
        itemStatuses: {
          $not: {
            $elemMatch: {
              suggestionId,
            },
          },
        },
      },
      {
        $push: {
          itemStatuses: {
            suggestionId,
            status: "dismissed",
            dismissedAt: now,
          },
        },
      },
      {
        new: true,
        runValidators: true,
      },
    );

    if (document) return document;

    document = await AIInsights.findOne(identity);

    if (!hasSuggestion(document, suggestionId)) {
      return null;
    }

    return document;
  },

  /**
   * Record one successfully completed POS action for an insight suggestion.
   * A suggestion can have a maximum of two executable actions.
   */

  async recordCompletedAction(
    key,
    {
      suggestionId,
      actionId,
      actionType,
      productId = null,
      variantId = null,
      discountId = null,
      offerId = null,
      addonId = null,
      previousValue = null,
      appliedValue = null,
      details = null,
      expectedActionCount,
    },
  ) {
    const identity = keyOf(key);
    const isMenuSuggestions = identity.section === "menu-suggestions";

    if (![1, 2].includes(expectedActionCount)) {
      throw new Error("expectedActionCount must be 1 or 2");
    }

    const action = {
      actionId,
      actionType,
      status: "completed",
      productId,
      variantId,
      discountId,
      offerId,
      addonId,
      previousValue,
      appliedValue,
      details,
      completedAt: new Date(),
    };

    const itemFilter = {
      ...identity,
      items: {
        $elemMatch: { id: suggestionId },
      },
    };

    const validStatusFilter = {
      suggestionId,
      status: { $nin: ["dismissed", "disapproved"] },
    };

    /**
     * Checks the existing status entry, its planned count, completed action
     * count, and duplicate action ID in the same atomic database operation.
     */
    const buildExistingStatusFilter = (expectedExistingCount) => ({
      ...itemFilter,

      itemStatuses: {
        $elemMatch: validStatusFilter,
      },

      $expr: {
        $let: {
          vars: {
            matchingStatuses: {
              $filter: {
                input: { $ifNull: ["$itemStatuses", []] },
                as: "entry",
                cond: {
                  $eq: ["$$entry.suggestionId", suggestionId],
                },
              },
            },
          },

          in: {
            $let: {
              vars: {
                entry: {
                  $arrayElemAt: ["$$matchingStatuses", 0],
                },
              },

              in: {
                $and: [
                  {
                    $eq: [{ $size: "$$matchingStatuses" }, 1],
                  },
                  {
                    $in: [
                      "$$entry.plannedActionCount",
                      [null, expectedActionCount],
                    ],
                  },
                  {
                    $eq: [
                      {
                        $size: {
                          $ifNull: ["$$entry.actions", []],
                        },
                      },
                      expectedExistingCount,
                    ],
                  },
                  {
                    $not: [
                      {
                        $in: [
                          actionId,
                          {
                            $map: {
                              input: {
                                $ifNull: ["$$entry.actions", []],
                              },
                              as: "existingAction",
                              in: "$$existingAction.actionId",
                            },
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
      },
    });

    const updateOptions = {
      new: true,
      runValidators: true,
      arrayFilters: [
        {
          $and: [
            { "entry.suggestionId": suggestionId },
            {
              "entry.status": {
                $nin: ["dismissed", "disapproved"],
              },
            },
            {
              $or: [
                { "entry.plannedActionCount": null },
                {
                  "entry.plannedActionCount": expectedActionCount,
                },
              ],
            },
          ],
        },
      ],
    };

    /**
     * Append an action only when the existing count and planned count match.
     * The document filter and update happen atomically.
     *
     * Menu Suggestions retain their legacy "added" status and entity IDs
     * when their action plan is fully completed.
     */
    const appendExistingAction = async (expectedExistingCount, status) => {
      const isFinalAction = expectedExistingCount + 1 === expectedActionCount;

      const finalStatus = isMenuSuggestions && isFinalAction ? "added" : status;

      const statusUpdates = {
        "itemStatuses.$[entry].plannedActionCount": expectedActionCount,
        "itemStatuses.$[entry].status": finalStatus,
      };

      if (isMenuSuggestions && isFinalAction) {
        statusUpdates["itemStatuses.$[entry].addedAt"] = action.completedAt;

        if (actionType === "catalogue-item-created" && productId) {
          statusUpdates["itemStatuses.$[entry].addedProductId"] = productId;
        }

        if (["addon-created", "addon-added"].includes(actionType) && addonId) {
          statusUpdates["itemStatuses.$[entry].addedAddonId"] = addonId;
        }

        // addon-added associates an existing product with the add-on.
        if (actionType === "addon-added" && productId) {
          statusUpdates["itemStatuses.$[entry].addedProductId"] = productId;
        }
      }

      return AIInsights.findOneAndUpdate(
        buildExistingStatusFilter(expectedExistingCount),
        {
          $push: {
            "itemStatuses.$[entry].actions": action,
          },
          $set: statusUpdates,
        },
        updateOptions,
      );
    };

    // The final action completes the plan.
    let document = await appendExistingAction(
      expectedActionCount - 1,
      "applied",
    );

    // For a two-action plan, the first action leaves it partially applied.
    if (!document && expectedActionCount === 2) {
      document = await appendExistingAction(0, "partially_applied");
    }

    if (document) {
      const savedStatus = findItemStatus(document, suggestionId);

      return {
        document,
        alreadyRecorded: false,
        sameAction: true,
        limitReached: false,
        planCompleted:
          (savedStatus?.actions?.length ?? 0) >= expectedActionCount,
      };
    }

    // Create the first status entry when no status exists yet.
    const planCompleted = expectedActionCount === 1;

    const initialStatus =
      isMenuSuggestions && planCompleted
        ? "added"
        : planCompleted
          ? "applied"
          : "partially_applied";

    const initialStatusEntry = {
      suggestionId,
      status: initialStatus,
      plannedActionCount: expectedActionCount,
      actions: [action],
    };

    if (isMenuSuggestions && planCompleted) {
      initialStatusEntry.addedAt = action.completedAt;

      if (actionType === "catalogue-item-created" && productId) {
        initialStatusEntry.addedProductId = productId;
      }

      if (["addon-created", "addon-added"].includes(actionType) && addonId) {
        initialStatusEntry.addedAddonId = addonId;
      }

      if (actionType === "addon-added" && productId) {
        initialStatusEntry.addedProductId = productId;
      }
    }

    document = await AIInsights.findOneAndUpdate(
      {
        ...itemFilter,
        itemStatuses: {
          $not: {
            $elemMatch: { suggestionId },
          },
        },
      },
      {
        $push: {
          itemStatuses: initialStatusEntry,
        },
      },
      {
        new: true,
        runValidators: true,
      },
    );

    if (document) {
      return {
        document,
        alreadyRecorded: false,
        sameAction: true,
        limitReached: false,
        planCompleted,
      };
    }

    /**
     * Another request may have created the status between our first update
     * and the insert. Retry the atomic append before reporting a conflict.
     */
    document = await appendExistingAction(expectedActionCount - 1, "applied");

    if (!document && expectedActionCount === 2) {
      document = await appendExistingAction(0, "partially_applied");
    }

    if (document) {
      const savedStatus = findItemStatus(document, suggestionId);

      return {
        document,
        alreadyRecorded: false,
        sameAction: true,
        limitReached: false,
        planCompleted:
          (savedStatus?.actions?.length ?? 0) >= expectedActionCount,
      };
    }

    // Determine why the action could not be recorded.
    document = await AIInsights.findOne(identity);

    if (!hasSuggestion(document, suggestionId)) {
      return {
        document: null,
        alreadyRecorded: false,
        sameAction: false,
        limitReached: false,
        planCompleted: false,
      };
    }

    const existingStatus = findItemStatus(document, suggestionId);
    const existingActions = existingStatus?.actions ?? [];

    const duplicateAction = existingActions.find(
      (entry) => String(entry.actionId) === String(actionId),
    );

    if (duplicateAction) {
      const comparableDetails = (value) =>
        value == null ? null : JSON.stringify(value);

      const sameAction =
        duplicateAction.actionType === actionType &&
        String(duplicateAction.productId ?? "") === String(productId ?? "") &&
        String(duplicateAction.variantId ?? "") === String(variantId ?? "") &&
        String(duplicateAction.discountId ?? "") === String(discountId ?? "") &&
        String(duplicateAction.offerId ?? "") === String(offerId ?? "") &&
        String(duplicateAction.addonId ?? "") === String(addonId ?? "") &&
        duplicateAction.previousValue === previousValue &&
        duplicateAction.appliedValue === appliedValue &&
        comparableDetails(duplicateAction.details) ===
          comparableDetails(details);

      return {
        document,
        alreadyRecorded: true,
        sameAction,
        limitReached: false,
        planCompleted:
          existingActions.length >=
          (existingStatus.plannedActionCount ?? expectedActionCount),
      };
    }

    const plannedCount = existingStatus?.plannedActionCount ?? null;
    const planMismatch =
      plannedCount !== null && plannedCount !== expectedActionCount;

    return {
      document,
      alreadyRecorded: false,
      sameAction: false,
      limitReached: existingActions.length >= 2,
      planCompleted:
        plannedCount !== null && existingActions.length >= plannedCount,
      planMismatch,
      invalidTransition: ["dismissed", "disapproved"].includes(
        existingStatus?.status,
      ),
    };
  },

  /**
   * Record an owner's review decision for a Sales Recommendation.
   *
   * Approval reveals the proposed solution in the frontend.
   * Disapproval records the decision without deleting the recommendation.
   *
   * Only existing review decisions can be changed.
   */
  async reviewSalesRecommendation(key, { suggestionId, decision }) {
    const identity = keyOf(key);
    const now = new Date();

    const status = decision === "approved" ? "approved" : "disapproved";
    const reviewStatuses = ["approved", "disapproved"];

    const itemFilter = {
      ...identity,
      items: {
        $elemMatch: {
          id: suggestionId,
        },
      },
    };

    // Update an existing review decision.
    let document = await AIInsights.findOneAndUpdate(
      {
        ...itemFilter,
        itemStatuses: {
          $elemMatch: {
            suggestionId,
            status: { $in: reviewStatuses },
          },
        },
      },
      {
        $set: {
          "itemStatuses.$[entry].status": status,
          "itemStatuses.$[entry].reviewedAt": now,
        },
      },
      {
        new: true,
        runValidators: true,
        arrayFilters: [
          {
            "entry.suggestionId": suggestionId,
            "entry.status": { $in: reviewStatuses },
          },
        ],
      },
    );

    if (document) return { document, invalidTransition: false };

    // Create the first review decision if no status exists.
    document = await AIInsights.findOneAndUpdate(
      {
        ...itemFilter,
        itemStatuses: {
          $not: {
            $elemMatch: {
              suggestionId,
            },
          },
        },
      },
      {
        $push: {
          itemStatuses: {
            suggestionId,
            status,
            reviewedAt: now,
          },
        },
      },
      {
        new: true,
        runValidators: true,
      },
    );

    if (document) return { document, invalidTransition: false };

    // Distinguish missing recommendations from invalid status transitions.
    document = await AIInsights.findOne(identity);

    if (!hasSuggestion(document, suggestionId)) {
      return {
        document: null,
        invalidTransition: false,
      };
    }

    const existingStatus = findItemStatus(document, suggestionId);

    return {
      document,
      invalidTransition: Boolean(
        existingStatus && !reviewStatuses.includes(existingStatus.status),
      ),
    };
  },

  /**
   * Record a successfully applied Sales Recommendation action.
   *
   * A recommendation can be applied directly or transition from approved
   * to applied. Disapproved and dismissed recommendations cannot be applied.
   */
  async completeSalesRecommendationAction(
    key,
    {
      suggestionId,
      actionType,
      productId,
      previousValue,
      appliedValue,
      discountId,
      offerId,
    },
  ) {
    const identity = keyOf(key);
    const now = new Date();

    const itemFilter = {
      ...identity,
      items: {
        $elemMatch: {
          id: suggestionId,
        },
      },
    };

    // Store only the fields relevant to the selected action.
    const actionDetails = {
      status: "applied",
      actionType,
      productId: productId ?? null,
      variantId: null,
      discountId: discountId ?? null,
      offerId: offerId ?? null,
      previousValue: previousValue ?? null,
      appliedValue: appliedValue ?? null,
      appliedAt: now,
      dismissedAt: null,
    };

    // Allow an approved recommendation to become applied.
    let document = await AIInsights.findOneAndUpdate(
      {
        ...itemFilter,
        itemStatuses: {
          $elemMatch: {
            suggestionId,
            status: "approved",
          },
        },
      },
      {
        $set: {
          "itemStatuses.$[entry].status": "applied",
          "itemStatuses.$[entry].actionType": actionType,
          "itemStatuses.$[entry].productId": actionDetails.productId,
          "itemStatuses.$[entry].variantId": null,
          "itemStatuses.$[entry].discountId": actionDetails.discountId,
          "itemStatuses.$[entry].offerId": actionDetails.offerId,
          "itemStatuses.$[entry].previousValue": actionDetails.previousValue,
          "itemStatuses.$[entry].appliedValue": actionDetails.appliedValue,
          "itemStatuses.$[entry].appliedAt": now,
          "itemStatuses.$[entry].dismissedAt": null,
        },
      },
      {
        new: true,
        runValidators: true,
        arrayFilters: [
          {
            "entry.suggestionId": suggestionId,
            "entry.status": "approved",
          },
        ],
      },
    );

    if (document) {
      return {
        document,
        alreadyApplied: false,
        sameAction: true,
        invalidTransition: false,
      };
    }

    // Create an applied status when no status exists yet.
    document = await AIInsights.findOneAndUpdate(
      {
        ...itemFilter,
        itemStatuses: {
          $not: {
            $elemMatch: {
              suggestionId,
            },
          },
        },
      },
      {
        $push: {
          itemStatuses: {
            suggestionId,
            ...actionDetails,
          },
        },
      },
      {
        new: true,
        runValidators: true,
      },
    );

    if (document) {
      return {
        document,
        alreadyApplied: false,
        sameAction: true,
        invalidTransition: false,
      };
    }

    // Check whether this is a repeat request or an invalid transition.
    document = await AIInsights.findOne(identity);

    if (!hasSuggestion(document, suggestionId)) {
      return {
        document: null,
        alreadyApplied: false,
        sameAction: false,
        invalidTransition: false,
      };
    }

    const existingStatus = findItemStatus(document, suggestionId);

    if (existingStatus?.status === "applied") {
      let sameAction = false;

      switch (actionType) {
        case "price-updated":
        case "cost-price-updated":
          sameAction =
            existingStatus.actionType === actionType &&
            String(existingStatus.productId ?? "") ===
              String(productId ?? "") &&
            Number(existingStatus.previousValue) === Number(previousValue) &&
            Number(existingStatus.appliedValue) === Number(appliedValue);
          break;

        case "discount-applied":
          sameAction =
            existingStatus.actionType === actionType &&
            String(existingStatus.productId ?? "") ===
              String(productId ?? "") &&
            String(existingStatus.discountId ?? "") ===
              String(discountId ?? "");
          break;

        case "promotion-created":
          sameAction =
            existingStatus.actionType === actionType &&
            String(existingStatus.offerId ?? "") === String(offerId ?? "");
          break;
      }

      return {
        document,
        alreadyApplied: true,
        sameAction,
        invalidTransition: false,
      };
    }

    return {
      document,
      alreadyApplied: false,
      sameAction: false,
      invalidTransition: true,
    };
  },
};

module.exports = {
  aiInsightsStore,
};
