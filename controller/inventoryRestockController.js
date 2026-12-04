const { AIInsightCache } = require("../models");
const { generateWithFallback } = require("../helpers/aiProviders/fallback");
const { runOnce } = require("../helpers/inFlight");

const RESTOCK_CACHE_VERSION = "v2";
const RESTOCK_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const getKathmanduDate = () =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kathmandu",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());

const getRestockCacheKey = (today, version = RESTOCK_CACHE_VERSION) =>
  `inventory-restock:${version}:${today}`;

const settingsSignature = ({ providerId, credentials }) =>
  `${providerId}:${credentials?.model || ""}`;

const getReceiptStatus = (receivedQuantity, suggestedRestock) => {
  if (receivedQuantity >= suggestedRestock) {
    return "completed";
  }

  if (receivedQuantity > 0) {
    return "partially_completed";
  }

  return "pending";
};

/**
 * Preserve receiving progress when suggestions are regenerated.
 *
 * Only actual restock recommendations retain receiving progress.
 * Watchlist items and removed suggestions cannot have restock progress.
 */
const preserveReceiptProgress = (newInsights, previousInsights) => {
  const oldProgress = Array.isArray(previousInsights?.receiptProgress)
    ? previousInsights.receiptProgress
    : [];

  const newSuggestions = Array.isArray(newInsights?.suggestions)
    ? newInsights.suggestions
    : [];

  const receiptProgress = oldProgress.flatMap((progress) => {
    const updatedSuggestion = newSuggestions.find(
      (item) => item.stockUnitId === progress.stockUnitId,
    );

    // Preserve progress only while the item remains a restock recommendation.
    if (!updatedSuggestion || updatedSuggestion.type !== "restock") {
      return [];
    }

    const suggestedRestock = updatedSuggestion.suggestedRestock;

    if (!Number.isSafeInteger(suggestedRestock) || suggestedRestock <= 0) {
      return [];
    }

    const receivedQuantity = Number.isSafeInteger(progress.receivedQuantity)
      ? progress.receivedQuantity
      : 0;

    const receipts = Array.isArray(progress.receipts) ? progress.receipts : [];

    return [
      {
        ...progress,
        suggestedRestock,
        receivedQuantity,
        remainingQuantity: Math.max(suggestedRestock - receivedQuantity, 0),
        status: getReceiptStatus(receivedQuantity, suggestedRestock),
        receipts,
      },
    ];
  });

  return {
    ...newInsights,
    receiptProgress,
  };
};

const toCacheResponse = (record, today) => ({
  insights: record.insights,
  model: record.model,
  provider: record.provider,
  usage: null,
  generatedAt: record.generatedAt.toISOString(),
  cached: true,
  today,
});

/**
 * Assign a server-controlled daily cache key before the existing
 * aiInsightsController.prepare middleware runs.
 */
const attachCacheKey = (req, res, next) => {
  const today = getKathmanduDate();
  const cacheKey = getRestockCacheKey(today);

  req.inventoryRestock = { today, cacheKey };

  req.body = {
    ...req.body,
    cacheKey,
  };

  next();
};

/**
 * Save a received stock quantity against today's restock suggestion.
 *
 * This endpoint must be called only after the POS stock update succeeds.
 */
const recordReceipt = async (req, res) => {
  try {
    const { stockUnitId, receiptId, receivedQuantity } = req.body || {};

    if (
      typeof stockUnitId !== "string" ||
      !stockUnitId.trim() ||
      typeof receiptId !== "string" ||
      !receiptId.trim() ||
      receiptId.length > 100 ||
      !Number.isSafeInteger(receivedQuantity) ||
      receivedQuantity <= 0
    ) {
      return res.status(400).json({
        error: "INVALID_RECEIPT_DATA",
      });
    }

    const normalizedStockUnitId = stockUnitId.trim();
    const normalizedReceiptId = receiptId.trim();

    const today = getKathmanduDate();
    const cacheKey = getRestockCacheKey(today);

    // Separate lock from generation because the operations return
    // different result shapes.
    const lockKey = `${req.businessId}:${cacheKey}:receipt`;

    const { result } = await runOnce(lockKey, async () => {
      const record = await AIInsightCache.findOne({
        businessId: req.businessId,
        cacheKey,
        expiresAt: { $gt: new Date() },
      });

      if (!record) {
        return {
          ok: false,
          status: 404,
          error: "RESTOCK_RECORD_NOT_FOUND",
        };
      }

      const insights = record.insights || {};

      const suggestions = Array.isArray(insights.suggestions)
        ? insights.suggestions
        : [];

      const suggestion = suggestions.find(
        (item) => item.stockUnitId === normalizedStockUnitId,
      );

      if (!suggestion) {
        return {
          ok: false,
          status: 404,
          error: "RESTOCK_SUGGESTION_NOT_FOUND",
        };
      }

      // Only actual restock recommendations can have receiving progress.
      if (suggestion.type !== "restock") {
        return {
          ok: false,
          status: 400,
          error: "RECEIPT_NOT_ALLOWED_FOR_WATCHLIST",
        };
      }

      const suggestedRestock = suggestion.suggestedRestock;

      if (!Number.isSafeInteger(suggestedRestock) || suggestedRestock <= 0) {
        return {
          ok: false,
          status: 400,
          error: "INVALID_RESTOCK_QUANTITY",
        };
      }

      const receiptProgress = Array.isArray(insights.receiptProgress)
        ? [...insights.receiptProgress]
        : [];

      const existingProgressIndex = receiptProgress.findIndex(
        (item) => item.stockUnitId === normalizedStockUnitId,
      );

      const existingProgress =
        existingProgressIndex >= 0
          ? receiptProgress[existingProgressIndex]
          : null;

      const receipts = Array.isArray(existingProgress?.receipts)
        ? [...existingProgress.receipts]
        : [];

      // Prevent the same receipt request from being counted twice.
      if (receipts.some((item) => item.receiptId === normalizedReceiptId)) {
        return {
          ok: true,
          duplicate: true,
          progress: existingProgress,
        };
      }

      const previousReceived = existingProgress?.receivedQuantity || 0;
      const totalReceived = previousReceived + receivedQuantity;

      if (!Number.isSafeInteger(totalReceived)) {
        return {
          ok: false,
          status: 400,
          error: "INVALID_RESTOCK_QUANTITY",
        };
      }

      const remainingQuantity = Math.max(suggestedRestock - totalReceived, 0);

      const status = getReceiptStatus(totalReceived, suggestedRestock);

      const receivedAt = new Date();

      receipts.push({
        receiptId: normalizedReceiptId,
        quantity: receivedQuantity,
        receivedAt,
      });

      const updatedProgress = {
        stockUnitId: normalizedStockUnitId,
        suggestedRestock,
        receivedQuantity: totalReceived,
        remainingQuantity,
        status,
        receipts,
        updatedAt: receivedAt,
      };

      if (existingProgressIndex >= 0) {
        receiptProgress[existingProgressIndex] = updatedProgress;
      } else {
        receiptProgress.push(updatedProgress);
      }

      // Preserve all other insight data and update only receipt progress.
      record.set("insights", {
        ...insights,
        receiptProgress,
      });

      await record.save();

      return {
        ok: true,
        duplicate: false,
        progress: updatedProgress,
      };
    });

    if (!result.ok) {
      return res.status(result.status).json({
        error: result.error,
      });
    }

    return res.json({
      data: {
        today,
        duplicate: result.duplicate,
        progress: result.progress,
      },
    });
  } catch (err) {
    console.error(
      "[inventory-restock] receipt update failed:",
      err?.message ?? err,
    );

    return res.status(500).json({
      error: "INVENTORY_RESTOCK_RECEIPT_FAILED",
    });
  }
};

const inventoryRestockController = {
  attachCacheKey,
  recordReceipt,

  async generate(req, res) {
    try {
      const { today, cacheKey } = req.inventoryRestock;
      const insight = req.insight;

      const lockKey = `${req.businessId}:${cacheKey}`;

      const { shared, result: outcome } = await runOnce(lockKey, async () => {
        // Check today's v2 cache again inside the lock.
        const existing = await AIInsightCache.findOne({
          businessId: req.businessId,
          cacheKey,
          expiresAt: { $gt: new Date() },
        }).lean();

        const currentSignature = settingsSignature(insight);

        if (
          existing &&
          !insight.refresh &&
          existing.settingsModel === currentSignature
        ) {
          return {
            ok: true,
            data: toCacheResponse(existing, today),
          };
        }

        const generated = await generateWithFallback({
          businessId: req.businessId,
          settings: insight.settings,
          providerId: insight.providerId,
          credentials: insight.credentials,
          options: {
            briefing: insight.briefing,
            systemInstruction: insight.systemInstruction || undefined,
            responseSchema: insight.responseSchema || undefined,
          },
        });

        if (!generated.ok) {
          return {
            ok: false,
            error: generated.error,
          };
        }

        let insights = generated.text;

        if (insight.responseSchema) {
          try {
            insights = JSON.parse(generated.text);
          } catch {
            return {
              ok: false,
              error: "AI_MALFORMED_RESPONSE",
            };
          }
        }

        if (
          !insights ||
          typeof insights !== "object" ||
          Array.isArray(insights)
        ) {
          return {
            ok: false,
            error: "AI_MALFORMED_RESPONSE",
          };
        }

        // Prefer existing v2 progress. If this is the first v2 generation,
        // migrate receipt history from today's v1 record.
        const previous =
          existing ||
          (await AIInsightCache.findOne({
            businessId: req.businessId,
            cacheKey: getRestockCacheKey(today, "v1"),
          }).lean());

        insights = preserveReceiptProgress(insights, previous?.insights);

        const generatedAt = new Date();
        const effectiveProviderId = generated.providerId || insight.providerId;

        const effectiveCredentials =
          generated.credentials || insight.credentials;

        const saved = await AIInsightCache.findOneAndUpdate(
          {
            businessId: req.businessId,
            cacheKey,
          },
          {
            adminId: req.adminId,
            insights,
            model: generated.model,
            provider: effectiveProviderId,
            settingsModel: settingsSignature({
              providerId: effectiveProviderId,
              credentials: effectiveCredentials,
            }),
            generatedAt,
            expiresAt: new Date(generatedAt.getTime() + RESTOCK_CACHE_TTL_MS),
          },
          {
            upsert: true,
            new: true,
            setDefaultsOnInsert: true,
          },
        ).lean();

        return {
          ok: true,
          data: {
            insights: saved.insights,
            model: saved.model,
            provider: saved.provider,
            usage: generated.usage,
            generatedAt: saved.generatedAt.toISOString(),
            cached: false,
            today,
          },
        };
      });

      if (!outcome.ok) {
        return res.status(502).json({
          error: outcome.error,
        });
      }

      return res.json({
        data: {
          ...outcome.data,
          // A caller that joined an existing run did not generate another
          // provider request.
          cached: outcome.data.cached || shared,
          shared,
        },
      });
    } catch (err) {
      console.error(
        "[inventory-restock] generation failed:",
        err?.message ?? err,
      );

      return res.status(500).json({
        error: "INVENTORY_RESTOCK_FAILED",
      });
    }
  },
};

module.exports = { inventoryRestockController };
