const { aiFail, aiSuccess, aiInternalError } = require("../helpers/aiResponse");

const { aiInsightsStore } = require("../data/aiInsightsStore");

const AISettings = require("../models/aiSettings");
const AIInsightCache = require("../models/aiInsightCache");

const { DEFAULT_PROVIDER } = require("../helpers/aiProviders");
const { generateWithFallback } = require("../helpers/aiProviders/fallback");

const { runOnce } = require("../helpers/inFlight");

const {
  DEFAULT_PERIOD_KIND,
  describePeriod,
  isPeriodKind,
  periodCatalogue,
  previousClosedPeriod,
  recentClosedPeriods,
} = require("../helpers/analyticsPeriods");

const {
  PERIOD_SECTIONS,
  isPeriodSection,
  isPromptVersion,
  isSectionName,
  supportsMore,
} = require("../helpers/insightSections");

const isValidMongoId = (value) =>
  typeof value === "string" && /^[a-f\d]{24}$/i.test(value);

/**
 * Insights about a completed analytics period, stored once and read back after.
 *
 * September's figures are final, so an answer about September is final too.
 * Reading costs nothing and is open to any staff member; generating spends
 * the merchant's provider quota and is the admin's decision alone.
 *
 * The caller builds the briefing from POS reports. This controller decides
 * whether an answer is needed, generates it, caches the raw answer, and stores
 * the finished cards when the caller sends them back.
 *
 * Provider generation uses automatic fallback when the selected provider
 * encounters an eligible quota, rate-limit, payment, model, or availability
 * failure and another explicitly enabled fallback provider is configured.
 */

/** Roughly four thousand tokens of input, as on the day-scoped route. */
const MAX_BRIEFING_CHARS = 16_000;
const MAX_INSTRUCTION_CHARS = 8_000;

/** Matches MAX_MORE_BATCHES in the frontend's sections/shared.ts. */
const MAX_BATCHES = 5;

/** A note of what the answer was based on, not a second briefing. */
const MAX_BASIS_KEYS = 24;

/**
 * How long a paid draft is kept while the caller joins it onto the figures.
 *
 * A day, not a few minutes: it is there so that the store half failing costs
 * a retry rather than another provider call.
 */
const DRAFT_TTL_MS = 26 * 60 * 60 * 1000;

const internalError = (res, err) => aiInternalError(res, err);

/**
 * Identifies the provider and model used for a generated answer.
 *
 * This is used to determine whether a cached draft still belongs to the
 * currently selected provider/model configuration.
 */
const signatureOf = (providerId, credentials) =>
  `${providerId}:${credentials?.model || ""}`;

/**
 * Split a parsed answer into the cards and everything else.
 *
 * `items` is stored as its own array so a further batch can be appended
 * atomically; the rest of whatever the section's schema asked for — `windows`,
 * `reason` — travels beside it untouched.
 */
const splitAnswer = (parsed) => {
  if (Array.isArray(parsed)) {
    return { items: parsed, extra: null };
  }

  if (parsed && typeof parsed === "object") {
    const { items, ...extra } = parsed;

    return {
      items: Array.isArray(items) ? items : [],
      extra: Object.keys(extra).length > 0 ? extra : null,
    };
  }

  // A section with no schema has no cards to store; keep the text as extra so
  // nothing is silently dropped.
  return {
    items: [],
    extra: parsed == null ? null : { text: parsed },
  };
};

const periodInsightsController = {
  /**
   * Turn `:kind/:id` into a period, or refuse.
   *
   * `latest` is accepted as the id and means "the most recent completed one".
   *
   * Only closed periods are allowed. An open one's figures are still moving,
   * so storing an answer permanently would make stale information permanent.
   */
  resolvePeriod(req, res, next) {
    const { kind, id } = req.params;

    if (!isPeriodKind(kind)) {
      return aiFail(res, 400, "INVALID_PERIOD_KIND");
    }

    const period =
      id === "latest" ? previousClosedPeriod(kind) : describePeriod(kind, id);

    if (!period) {
      return aiFail(res, 400, "INVALID_PERIOD");
    }

    if (!period.closed) {
      return aiFail(res, 400, "PERIOD_NOT_CLOSED", {
        detail: `${period.label} has not finished yet.`,
      });
    }

    req.period = period;
    next();
  },

  /**
   * The periods a business can look at, and which already have insights.
   *
   * Two things joined: what the calendar offers, and what has been generated.
   */
  async listPeriods(req, res) {
    try {
      const kind = isPeriodKind(req.query?.kind)
        ? req.query.kind
        : DEFAULT_PERIOD_KIND;

      // 12 months, 4 quarters, 2 years.
      const depth = { month: 12, quarter: 4, year: 2 }[kind] ?? 12;

      const [periods, stored] = await Promise.all([
        Promise.resolve(recentClosedPeriods(kind, depth)),
        aiInsightsStore.listPeriods(req.businessId, kind, depth),
      ]);

      const byId = new Map(stored.map((row) => [row.id, row]));

      aiSuccess(res, {
        kinds: periodCatalogue(),
        kind,
        default: previousClosedPeriod(kind).id,
        totalSections: PERIOD_SECTIONS.length,

        periods: periods.map((period) => {
          const row = byId.get(period.id);

          return {
            kind: period.kind,
            id: period.id,
            label: period.label,
            from: period.from,
            to: period.to,
            generatedSections: row?.sectionCount ?? 0,
            lastGeneratedAt: row?.lastGeneratedAt ?? null,
          };
        }),
      });
    } catch (err) {
      internalError(res, err);
    }
  },

  /**
   * List saved insights for the Saved Insights management page.
   *
   * Reading is free, so any authenticated business member can view this.
   * Each row represents one period + section, regardless of prompt versions.
   */
  async listSavedInsights(req, res) {
    try {
      const {
        kind,
        section,
        search,
        page: pageParam,
        limit: limitParam,
      } = req.query ?? {};

      // Optional period-kind filter.
      if (kind && !isPeriodKind(kind)) {
        return aiFail(res, 400, "INVALID_PERIOD_KIND");
      }

      // Optional section filter.
      if (section && (!isSectionName(section) || !isPeriodSection(section))) {
        return aiFail(res, 400, "INVALID_SECTION");
      }

      // Validate pagination rather than silently accepting malformed values.
      const page = pageParam === undefined ? 1 : Number(pageParam);
      const limit = limitParam === undefined ? 10 : Number(limitParam);

      if (!Number.isInteger(page) || page < 1) {
        return aiFail(res, 400, "INVALID_PAGE");
      }

      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        return aiFail(res, 400, "INVALID_LIMIT");
      }

      if (
        search !== undefined &&
        (typeof search !== "string" || search.length > 100)
      ) {
        return aiFail(res, 400, "INVALID_SEARCH");
      }

      const result = await aiInsightsStore.listSavedInsights(req.businessId, {
        periodKind: kind,
        section,
        search,
        page,
        limit,
      });

      return aiSuccess(res, result);
    } catch (err) {
      return internalError(res, err);
    }
  },

  /**
   * Everything stored for one period.
   *
   * No AI call, no spend, whoever is asking.
   */
  async readPeriod(req, res) {
    try {
      const stored = await aiInsightsStore.readPeriod(
        req.businessId,
        req.period,
      );

      /**
       * One entry per section — the newest, when a section has answers under
       * more than one prompt version.
       */
      const sections = {};

      for (const document of stored) {
        const current = sections[document.section];

        if (current && new Date(current.generatedAt) > document.generatedAt) {
          continue;
        }

        sections[document.section] = document.formatted();
      }

      aiSuccess(res, {
        period: {
          kind: req.period.kind,
          id: req.period.id,
          label: req.period.label,
          from: req.period.from,
          to: req.period.to,

          // The caller fetches the POS reports, so it needs both windows.
          previous: req.period.previous,
        },

        sections,

        missing: PERIOD_SECTIONS.filter((name) => !sections[name]),

        totalSections: PERIOD_SECTIONS.length,
      });
    } catch (err) {
      internalError(res, err);
    }
  },

  async deleteSection(req, res) {
    try {
      const { section } = req.params;

      if (!isSectionName(section) || !isPeriodSection(section)) {
        return aiFail(res, 400, "INVALID_SECTION");
      }

      const result = await aiInsightsStore.deleteSection({
        businessId: req.businessId,
        period: req.period,
        section,
      });

      return aiSuccess(res, {
        success: true,
        deletedCount: result.deletedCount,
      });
    } catch (err) {
      return internalError(res, err);
    }
  },

  /**
   * Everything that can refuse a draft before anything is spent.
   *
   * Runs after requireAdmin: reading is for everyone, generating is not.
   */
  async prepareDraft(req, res, next) {
    try {
      const { section } = req.params;

      if (!isSectionName(section) || !isPeriodSection(section)) {
        return aiFail(res, 400, "INVALID_SECTION");
      }

      const promptVersion = req.body?.promptVersion;

      if (!isPromptVersion(promptVersion)) {
        return aiFail(res, 400, "INVALID_PROMPT_VERSION");
      }

      /**
       * The mode is checked here as well as at the save.
       *
       * This prevents paying for a further batch that the save would refuse.
       */
      const mode = req.body?.mode ?? "ensure";
      const purpose = req.body?.purpose ?? "insight";

      const supportsBatching = ["top-items", "sales-recommendations"].includes(
        section,
      );

      const batch =
        supportsBatching && mode === "more" ? Number(req.body?.batch) : null;

      if (
        supportsBatching &&
        mode === "more" &&
        (!Number.isInteger(batch) || batch < 1 || batch >= MAX_BATCHES)
      ) {
        return aiFail(res, 400, "INVALID_BATCH");
      }

      if (!["ensure", "regenerate", "more"].includes(mode)) {
        return aiFail(res, 400, "INVALID_MODE");
      }

      if (!["insight", "empty_state_guidance"].includes(purpose)) {
        return aiFail(res, 400, "INVALID_PURPOSE");
      }

      if (purpose === "empty_state_guidance" && mode === "more") {
        return aiFail(res, 400, "MORE_NOT_SUPPORTED");
      }

      if (mode === "more") {
        if (!supportsMore(section)) {
          return aiFail(res, 400, "MORE_NOT_SUPPORTED");
        }

        const existing = await aiInsightsStore.readSection({
          businessId: req.businessId,
          period: req.period,
          section,
          promptVersion,
        });

        if (!existing) {
          return aiFail(res, 404, "NOTHING_TO_EXTEND");
        }

        // Top Items batches must be requested sequentially.
        // The initial batch is 0, and the first additional batch is 1.
        if (supportsBatching && batch !== existing.batches) {
          return aiFail(res, 409, "INVALID_BATCH_SEQUENCE");
        }

        if (existing.resultType === "empty_state_guidance") {
          return aiFail(res, 400, "MORE_NOT_SUPPORTED");
        }

        if (existing.noMore) {
          return aiFail(res, 409, "NO_MORE_AVAILABLE");
        }

        if (existing.batches >= MAX_BATCHES) {
          return aiFail(res, 409, "BATCH_LIMIT_REACHED");
        }
      }

      const briefing =
        typeof req.body?.briefing === "string" ? req.body.briefing.trim() : "";

      if (!briefing) {
        return aiFail(res, 400, "BRIEFING_REQUIRED");
      }

      if (briefing.length > MAX_BRIEFING_CHARS) {
        return aiFail(res, 400, "BRIEFING_TOO_LONG");
      }

      const systemInstruction =
        typeof req.body?.systemInstruction === "string"
          ? req.body.systemInstruction.trim()
          : "";

      if (systemInstruction.length > MAX_INSTRUCTION_CHARS) {
        return aiFail(res, 400, "INSTRUCTION_TOO_LONG", {
          detail: `System instruction contains ${systemInstruction.length} characters. Maximum allowed is ${MAX_INSTRUCTION_CHARS}.`,
        });
      }

      const responseSchema =
        req.body?.responseSchema && typeof req.body.responseSchema === "object"
          ? req.body.responseSchema
          : null;

      if (!responseSchema) {
        return aiFail(res, 400, "SCHEMA_REQUIRED");
      }

      /**
       * Load the complete settings document.
       *
       * The fallback helper needs access to the other configured providers
       * and their allowAutomaticFallback settings.
       */
      const settings = await AISettings.findOne({
        businessId: req.businessId,
      });

      const providerId = settings?.provider ?? DEFAULT_PROVIDER;
      const credentials = settings?.[providerId];

      if (!credentials?.apiKey) {
        return aiFail(res, 424, "NOT_CONFIGURED");
      }

      if (!credentials.enabled) {
        return aiFail(res, 424, "AI_DISABLED");
      }

      req.generation = {
        section,
        promptVersion,
        purpose,
        briefing,
        systemInstruction,
        responseSchema,

        // Primary provider and its credentials.
        providerId,
        credentials,

        // Complete settings are needed by generateWithFallback.
        settings,
        batch,
        // Cards already on screen, so a further batch does not repeat them.
        exclude: Array.isArray(req.body?.exclude) ? req.body.exclude : [],
      };

      next();
    } catch (err) {
      internalError(res, err);
    }
  },

  /**
   * Ask the model, and return the answer without storing it.
   *
   * The caller joins the model's advice onto the period's own figures and
   * sends the finished cards to be stored.
   *
   * The raw paid answer is cached for a day, so a failure during the second
   * half of that process costs a retry rather than another provider call.
   */
  async draft(req, res) {
    const { section, promptVersion, purpose = "insight" } = req.generation;
    const mode = req.body?.mode ?? "ensure";

    try {
      const cacheKey = [
        "draft",
        req.period.kind,
        req.period.id,
        section,
        promptVersion,
        ...(purpose === "insight" ? [] : [purpose]),
        ...(["top-items", "sales-recommendations"].includes(section)
          ? [`batch-${mode === "more" ? req.generation.batch : 0}`]
          : []),
      ].join(":");

      const cached = await AIInsightCache.findOne({
        businessId: req.businessId,
        cacheKey,
        expiresAt: { $gt: new Date() },
      }).lean();

      /**
       * A cached draft is reusable only when it was generated under the
       * currently selected provider/model configuration.
       *
       * This matters after fallback: the fallback helper persists the
       * successfully used provider as the selected provider. The next request
       * therefore loads that provider and can safely reuse its cached answer.
       *
       * Older cache records without settingsModel are deliberately ignored.
       */
      const currentSettingsModel = signatureOf(
        req.generation.providerId,
        req.generation.credentials,
      );

      const cacheMatchesCurrentSettings =
        cached?.settingsModel === currentSettingsModel;

      // Regenerate always means ask again.
      const canReuseCachedDraft =
        mode === "ensure" ||
        (["top-items", "sales-recommendations"].includes(section) &&
          mode === "more");

      if (cached && cacheMatchesCurrentSettings && canReuseCachedDraft) {
        return aiSuccess(res, {
          answer: cached.insights,
          model: cached.model,
          provider: cached.provider ?? req.generation.providerId,
          settingsModel: cached.settingsModel,
          generatedAt: cached.generatedAt,
          spent: false,
          shared: false,
        });
      }

      const lockKey = [
        req.businessId,
        req.period.kind,
        req.period.id,
        section,
        promptVersion,
        ...(purpose === "insight" ? [] : [purpose]),
        mode,
        ...(["top-items", "sales-recommendations"].includes(section) &&
        mode === "more"
          ? [`batch-${req.generation.batch}`]
          : []),
      ].join("|");

      const { shared, result } = await runOnce(lockKey, async () => {
        const generated = await periodInsightsController.callProvider(req);

        if (!generated.ok) return generated;

        return {
          ...generated,
          generatedAt: new Date(),
        };
      });

      if (!result.ok) {
        console.warn(
          JSON.stringify({
            level: "warn",
            event: "period_insights.draft_failed",
            businessId: req.businessId,
            period: `${req.period.kind}:${req.period.id}`,
            section,
            provider: result.providerId ?? req.generation.providerId,
            model:
              result.credentials?.model ??
              req.generation.credentials?.model ??
              null,
            error: result.error,
          }),
        );

        if (result.error === "KEY_UNREADABLE") {
          return aiFail(res, 500, "KEY_UNREADABLE");
        }

        /**
         * Preserve provider details and retry information when available.
         */
        return aiFail(res, 502, result.error, {
          ...(result.detail ? { detail: result.detail } : {}),
          ...(result.retryAfter ? { retryAfter: result.retryAfter } : {}),
        });
      }

      /**
       * The fallback helper returns the provider and credentials that
       * actually succeeded.
       *
       * Do not use req.generation.providerId here: it may be the provider
       * that failed before fallback succeeded.
       */
      const actualProviderId = result.providerId ?? req.generation.providerId;

      const actualCredentials =
        result.credentials ?? req.generation.credentials;

      const actualSettingsModel = signatureOf(
        actualProviderId,
        actualCredentials,
      );

      const generatedAt = new Date();

      try {
        await AIInsightCache.findOneAndUpdate(
          {
            businessId: req.businessId,
            cacheKey,
          },
          {
            adminId: req.adminId,
            insights: result.insights,
            model: result.model,

            // Store the provider that actually generated this answer.
            provider: actualProviderId,

            // Store the provider/model signature used for this answer.
            settingsModel: actualSettingsModel,

            generatedAt,
            expiresAt: new Date(generatedAt.getTime() + DRAFT_TTL_MS),
          },
          { upsert: true },
        );
      } catch (error) {
        /**
         * A cache write failing must not lose the answer that was just paid
         * for. The generated answer is still returned to the caller.
         */
        console.warn(
          `[period-insights] draft cache write failed: ${error?.message}`,
        );
      }

      console.info(
        JSON.stringify({
          level: "info",
          event: "period_insights.drafted",
          businessId: req.businessId,
          period: `${req.period.kind}:${req.period.id}`,
          section,
          purpose,
          mode,
          provider: actualProviderId,
          model: result.model,
          usage: result.usage,
          fallback: result.fallback === true,
          fallbackFrom: result.fallbackFrom ?? null,
          providerPersisted:
            result.fallback === true ? result.providerPersisted === true : null,
          shared,
        }),
      );

      aiSuccess(res, {
        answer: result.insights,
        model: result.model,
        usage: result.usage,

        // Report the provider that actually answered.
        provider: actualProviderId,
        settingsModel: actualSettingsModel,
        generatedAt,
        // Additional fallback information for the frontend if needed.
        fallback: result.fallback === true,
        ...(result.fallback
          ? {
              fallbackFrom: result.fallbackFrom,
              providerPersisted: result.providerPersisted,
            }
          : {}),

        spent: !shared,
        shared,
      });
    } catch (err) {
      if (res.headersSent) {
        console.error("[error]", err?.message ?? err);
        return;
      }

      internalError(res, err);
    }
  },

  /**
   * Keep the finished cards — the second half of a generation.
   *
   * `items` are the cards as the caller resolved them, never the model's raw
   * answer. A period with no sales is stored with `empty: true`, and no
   * provider is called for it.
   */
  async save(req, res) {
    try {
      const { section } = req.params;

      if (!isSectionName(section) || !isPeriodSection(section)) {
        return aiFail(res, 400, "INVALID_SECTION");
      }

      const promptVersion = req.body?.promptVersion;

      if (!isPromptVersion(promptVersion)) {
        return aiFail(res, 400, "INVALID_PROMPT_VERSION");
      }

      const mode = req.body?.mode ?? "ensure";
      const resultType = req.body?.resultType ?? "insight";

      const supportsBatching = ["top-items", "sales-recommendations"].includes(
        section,
      );

      const batch =
        supportsBatching && mode === "more" ? Number(req.body?.batch) : null;

      if (
        supportsBatching &&
        mode === "more" &&
        (!Number.isInteger(batch) || batch < 1 || batch >= MAX_BATCHES)
      ) {
        return aiFail(res, 400, "INVALID_BATCH");
      }

      if (!["ensure", "regenerate", "more"].includes(mode)) {
        return aiFail(res, 400, "INVALID_MODE");
      }

      if (!["insight", "empty_state_guidance"].includes(resultType)) {
        return aiFail(res, 400, "INVALID_RESULT_TYPE");
      }

      if (mode === "more" && resultType !== "insight") {
        return aiFail(res, 400, "MORE_NOT_SUPPORTED");
      }

      if (mode === "more" && !supportsMore(section)) {
        return aiFail(res, 400, "MORE_NOT_SUPPORTED");
      }

      /**
       * A period with nothing in it.
       *
       * Stored as an answer so the page can say "no sales in September"
       * and never ask again. Nothing is paid for.
       */
      const empty = req.body?.empty === true;

      if (empty && resultType !== "insight") {
        return aiFail(res, 400, "INVALID_EMPTY_RESULT_TYPE");
      }

      const items = Array.isArray(req.body?.items) ? req.body.items : null;

      if (mode === "more" && (!items || empty)) {
        return aiFail(res, 400, "ITEMS_REQUIRED");
      }

      if (!empty && !items) {
        return aiFail(res, 400, "ITEMS_REQUIRED");
      }

      if (resultType === "empty_state_guidance") {
        const explanation = req.body?.extra?.explanation;
        const recommendations = req.body?.extra?.recommendations;

        if (
          typeof explanation !== "string" ||
          !explanation.trim() ||
          !Array.isArray(recommendations) ||
          recommendations.length !== 3 ||
          recommendations.some(
            (item) => typeof item !== "string" || !item.trim(),
          )
        ) {
          return aiFail(res, 400, "INVALID_GUIDANCE");
        }
      }

      const extra =
        req.body?.extra && typeof req.body.extra === "object"
          ? req.body.extra
          : null;

      // System-calculated analytics are only supported by Top Items.
      let analytics;

      if (req.body?.analytics !== undefined) {
        if (
          section !== "top-items" ||
          !req.body.analytics ||
          typeof req.body.analytics !== "object" ||
          Array.isArray(req.body.analytics)
        ) {
          return aiFail(res, 400, "INVALID_ANALYTICS");
        }

        analytics = req.body.analytics;
      }

      const basis =
        req.body?.basis && typeof req.body.basis === "object"
          ? Object.fromEntries(
              Object.entries(req.body.basis).slice(0, MAX_BASIS_KEYS),
            )
          : null;

      const key = {
        businessId: req.businessId,
        period: req.period,
        section,
        promptVersion,
      };

      const existing = await aiInsightsStore.readSection(key);

      if (mode === "more") {
        if (!existing) {
          return aiFail(res, 404, "NOTHING_TO_EXTEND");
        }

        if (supportsBatching && batch !== existing.batches) {
          return aiFail(res, 409, "INVALID_BATCH_SEQUENCE");
        }

        if (existing.resultType === "empty_state_guidance") {
          return aiFail(res, 400, "MORE_NOT_SUPPORTED");
        }

        if (existing.noMore) {
          return aiFail(res, 409, "NO_MORE_AVAILABLE");
        }

        if (existing.batches >= MAX_BATCHES) {
          return aiFail(res, 409, "BATCH_LIMIT_REACHED");
        }

        // Cards already present are dropped rather than shown twice.
        const getItemIdentity = (item) => {
          if (!item || typeof item !== "object") return null;

          if (section === "sales-recommendations") {
            return typeof item.candidateId === "string"
              ? item.candidateId
              : null;
          }

          return item.id ?? null;
        };

        const seen = new Set(
          existing.items.map(getItemIdentity).filter(Boolean),
        );

        const fresh = items.filter((item) => {
          const identity = getItemIdentity(item);

          if (!identity) return true;
          if (seen.has(identity)) return false;

          seen.add(identity);
          return true;
        });

        const appended = await aiInsightsStore.appendItems(key, {
          items: fresh,
          model: req.body?.model ?? existing.model,
          generatedAt: new Date(),
          noMore: req.body?.noMore === true || fresh.length === 0,
          trackBatch: section === "top-items",
          incrementBatch: fresh.length > 0,
        });
        return aiSuccess(res, appended.formatted());
      }

      const storedItems = empty ? [] : items;

      const written = {
        resultType,

        items: storedItems,

        // Top Items keeps its batch boundaries separately.
        ...(section === "top-items"
          ? {
              itemBatches: storedItems.length > 0 ? [storedItems] : [],
            }
          : {}),

        // System-calculated analytics, separate from AI-generated cards.
        ...(analytics !== undefined ? { analytics } : {}),

        extra: empty
          ? {
              reason: req.body?.reason ?? "NO_SALES",
              ...(extra ?? {}),
            }
          : extra,

        basis,

        model: empty ? null : (req.body?.model ?? null),
        provider: empty ? null : (req.body?.provider ?? null),
        settingsModel: empty ? null : (req.body?.settingsModel ?? null),

        generatedAt: new Date(),
        noMore:
          ["top-items", "sales-recommendations"].includes(section) &&
          req.body?.noMore === true,
      };

      const stored =
        existing && mode === "regenerate"
          ? await aiInsightsStore.replace(key, written)
          : await aiInsightsStore.store(key, {
              adminId: req.adminId,
              periodStart: req.period.start,
              periodEnd: req.period.end,
              ...written,
            });

      console.info(
        JSON.stringify({
          level: "info",
          event: "period_insights.saved",
          businessId: req.businessId,
          period: `${req.period.kind}:${req.period.id}`,
          section,
          mode,
          resultType,
          empty,
          items: stored.items.length,
          revision: stored.revision,
        }),
      );

      aiSuccess(res, stored.formatted());
    } catch (err) {
      internalError(res, err);
    }
  },

  /**
   * Associate a generated menu suggestion with a product or add-on
   * created through the existing POS API.
   *
   * This service stores the association only. It does not create either.
   */
  async markItemAdded(req, res) {
    try {
      const { section, promptVersion, suggestionId } = req.params;
      const { productId, addonId } = req.body ?? {};

      if (section !== "menu-suggestions" || !isPeriodSection(section)) {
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

      // Exactly one association must be supplied.
      if (Boolean(productId) === Boolean(addonId)) {
        return aiFail(res, 400, "PRODUCT_OR_ADDON_REQUIRED");
      }

      if (productId && !isValidMongoId(productId)) {
        return aiFail(res, 400, "INVALID_PRODUCT_ID");
      }

      if (addonId && !isValidMongoId(addonId)) {
        return aiFail(res, 400, "INVALID_ADDON_ID");
      }

      const result = await aiInsightsStore.markItemAdded(
        {
          businessId: req.businessId,
          period: req.period,
          section,
          promptVersion,
        },
        {
          suggestionId,
          ...(productId ? { productId } : { addonId }),
        },
      );

      if (!result.document) {
        return aiFail(res, 404, "SUGGESTION_NOT_FOUND");
      }

      if (result.alreadyAdded && !result.sameAssociation) {
        return aiFail(res, 409, "SUGGESTION_ALREADY_ADDED", {
          data: result.document.formatted(),
        });
      }

      return aiSuccess(res, {
        data: result.document.formatted(),
        alreadyAdded: result.alreadyAdded,
      });
    } catch (err) {
      return internalError(res, err);
    }
  },

  /**
   * Dismiss a generated suggestion without deleting it.
   */
  async dismissItem(req, res) {
    try {
      const { section, promptVersion, suggestionId } = req.params;

      if (section !== "menu-suggestions" || !isPeriodSection(section)) {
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

      const document = await aiInsightsStore.dismissItem(
        {
          businessId: req.businessId,
          period: req.period,
          section,
          promptVersion,
        },
        { suggestionId },
      );

      if (!document) {
        return aiFail(res, 404, "SUGGESTION_NOT_FOUND");
      }

      const status = document.itemStatuses.find(
        (entry) => entry.suggestionId === suggestionId,
      );

      // Dismissal must never override an existing product association.
      if (status?.status === "added") {
        return aiFail(res, 409, "SUGGESTION_ALREADY_ADDED", {
          data: document.formatted(),
        });
      }

      return aiSuccess(res, {
        data: document.formatted(),
      });
    } catch (err) {
      return internalError(res, err);
    }
  },

  /**
   * Record a successfully applied Pricing Opportunities action.
   *
   * The actual product update happens through the POS API.
   * This endpoint only records the completed action.
   */
  async applyPricingAction(req, res) {
    try {
      const { section, promptVersion, suggestionId } = req.params;

      const { actionType, productId, variantId, previousValue, appliedValue } =
        req.body ?? {};

      if (section !== "pricing" || !isPeriodSection(section)) {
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

      if (!["price-updated", "discount-removed"].includes(actionType)) {
        return aiFail(res, 400, "INVALID_ACTION_TYPE");
      }

      if (!isValidMongoId(productId)) {
        return aiFail(res, 400, "INVALID_PRODUCT_ID");
      }

      if (variantId != null && !isValidMongoId(variantId)) {
        return aiFail(res, 400, "INVALID_VARIANT_ID");
      }

      if (
        previousValue !== null &&
        previousValue !== undefined &&
        (typeof previousValue !== "number" || !Number.isFinite(previousValue))
      ) {
        return aiFail(res, 400, "INVALID_PREVIOUS_VALUE");
      }

      if (
        appliedValue !== null &&
        appliedValue !== undefined &&
        (typeof appliedValue !== "number" || !Number.isFinite(appliedValue))
      ) {
        return aiFail(res, 400, "INVALID_APPLIED_VALUE");
      }

      if (
        actionType === "price-updated" &&
        (typeof previousValue !== "number" ||
          typeof appliedValue !== "number" ||
          appliedValue <= 0)
      ) {
        return aiFail(res, 400, "INVALID_PRICE_VALUES");
      }

      const result = await aiInsightsStore.applyPricingAction(
        {
          businessId: req.businessId,
          period: req.period,
          section,
          promptVersion,
        },
        {
          suggestionId,
          actionType,
          productId,
          variantId: variantId ?? null,
          previousValue: previousValue ?? null,
          appliedValue: appliedValue ?? null,
        },
      );

      if (!result.document) {
        return aiFail(res, 404, "SUGGESTION_NOT_FOUND");
      }

      if (result.alreadyApplied && !result.sameAction) {
        return aiFail(res, 409, "SUGGESTION_ALREADY_APPLIED", {
          data: result.document.formatted(),
        });
      }

      return aiSuccess(res, {
        data: result.document.formatted(),
        alreadyApplied: result.alreadyApplied,
      });
    } catch (err) {
      return internalError(res, err);
    }
  },

  async completeSlowItemAction(req, res) {
    try {
      const { promptVersion, suggestionId } = req.params;

      const { actionType, productId, variantId, discountId, offerId } =
        req.body ?? {};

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

      if (!["discount-applied", "freebie-created"].includes(actionType)) {
        return aiFail(res, 400, "INVALID_ACTION_TYPE");
      }

      if (!isValidMongoId(productId)) {
        return aiFail(res, 400, "INVALID_PRODUCT_ID");
      }

      if (variantId != null && !isValidMongoId(variantId)) {
        return aiFail(res, 400, "INVALID_VARIANT_ID");
      }

      if (actionType === "discount-applied" && !isValidMongoId(discountId)) {
        return aiFail(res, 400, "INVALID_DISCOUNT_ID");
      }

      if (actionType === "freebie-created" && !isValidMongoId(offerId)) {
        return aiFail(res, 400, "INVALID_OFFER_ID");
      }

      const key = {
        businessId: req.businessId,
        period: req.period,
        section: "slow-items",
        promptVersion,
      };

      const result = await aiInsightsStore.completeSlowItemAction(key, {
        suggestionId,
        actionType,
        productId,
        variantId: variantId ?? null,
        discountId: actionType === "discount-applied" ? discountId : null,
        offerId: actionType === "freebie-created" ? offerId : null,
      });

      if (!result.document) {
        return aiFail(res, 404, "SUGGESTION_NOT_FOUND");
      }

      if (result.alreadyApplied && !result.sameAction) {
        return aiFail(res, 409, "SUGGESTION_ALREADY_APPLIED", {
          data: result.document.formatted(),
        });
      }

      return aiSuccess(res, {
        data: result.document.formatted(),
        alreadyApplied: result.alreadyApplied,
      });
    } catch (err) {
      return internalError(res, err);
    }
  },

  /**
   * Record a successfully completed POS action for an insight suggestion.
   * The POS operation itself is handled by the frontend through existing APIs.
   */
  async recordCompletedAction(req, res) {
    try {
      const { section, promptVersion, suggestionId } = req.params;

      const {
        actionId,
        actionType,
        expectedActionCount,
        productId,
        variantId,
        discountId,
        offerId,
        addonId,
        previousValue,
        appliedValue,
        details,
      } = req.body ?? {};

      const allowedActions = {
        pricing: [
          "price-updated",
          "discount-removed",
          "promotion-created",
          "discount-created",
        ],
        "slow-items": [
          "price-updated",
          "discount-created",
          "promotion-created",
        ],
        "no-sales": ["price-updated", "discount-created", "promotion-created"],
        "no-sales-items": [
          "price-updated",
          "discount-created",
          "promotion-created",
        ],
        "sales-recommendations": [
          "price-updated",
          "cost-price-updated",
          "inventory-updated",
        ],
        "menu-suggestions": [
          "catalogue-item-created",
          "addon-created",
          "addon-added",
        ],
      };

      if (!isSectionName(section) || !isPeriodSection(section)) {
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
        actionId.length > 100
      ) {
        return aiFail(res, 400, "INVALID_ACTION_ID");
      }

      if (!allowedActions[section]?.includes(actionType)) {
        return aiFail(res, 400, "INVALID_ACTION_TYPE");
      }

      if (![1, 2].includes(expectedActionCount)) {
        return aiFail(res, 400, "INVALID_EXPECTED_ACTION_COUNT");
      }

      const ids = {
        productId,
        variantId,
        discountId,
        offerId,
        addonId,
      };

      for (const [field, value] of Object.entries(ids)) {
        if (value != null && !isValidMongoId(value)) {
          return aiFail(
            res,
            400,
            `INVALID_${field.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`,
          );
        }
      }

      for (const [field, value] of Object.entries({
        previousValue,
        appliedValue,
      })) {
        if (
          value != null &&
          (typeof value !== "number" || !Number.isFinite(value) || value < 0)
        ) {
          return aiFail(res, 400, `INVALID_${field.toUpperCase()}`);
        }
      }

      if (["price-updated", "cost-price-updated"].includes(actionType)) {
        const invalidValues =
          !productId ||
          typeof previousValue !== "number" ||
          typeof appliedValue !== "number" ||
          previousValue === appliedValue ||
          (actionType === "price-updated" && appliedValue <= 0);

        if (invalidValues) {
          return aiFail(res, 400, "INVALID_ACTION_VALUES");
        }
      }

      if (
        ["discount-removed", "discount-created"].includes(actionType) &&
        (!productId || !discountId)
      ) {
        return aiFail(res, 400, "PRODUCT_AND_DISCOUNT_REQUIRED");
      }

      if (actionType === "promotion-created" && !offerId) {
        return aiFail(res, 400, "OFFER_ID_REQUIRED");
      }

      if (actionType === "catalogue-item-created" && !productId) {
        return aiFail(res, 400, "PRODUCT_ID_REQUIRED");
      }

      if (actionType === "addon-created" && !addonId) {
        return aiFail(res, 400, "ADDON_ID_REQUIRED");
      }

      if (actionType === "addon-added" && (!addonId || !productId)) {
        return aiFail(res, 400, "PRODUCT_AND_ADDON_REQUIRED");
      }

      if (actionType === "inventory-updated" && !productId) {
        return aiFail(res, 400, "PRODUCT_ID_REQUIRED");
      }

      if (
        details != null &&
        (typeof details !== "object" ||
          Array.isArray(details) ||
          JSON.stringify(details).length > 4000)
      ) {
        return aiFail(res, 400, "INVALID_ACTION_DETAILS");
      }

      const result = await aiInsightsStore.recordCompletedAction(
        {
          businessId: req.businessId,
          period: req.period,
          section,
          promptVersion,
        },
        {
          suggestionId,
          actionId,
          actionType,
          expectedActionCount,
          productId: productId ?? null,
          variantId: variantId ?? null,
          discountId: discountId ?? null,
          offerId: offerId ?? null,
          addonId: addonId ?? null,
          previousValue: previousValue ?? null,
          appliedValue: appliedValue ?? null,
          details: details ?? null,
        },
      );

      if (!result.document) {
        return aiFail(res, 404, "SUGGESTION_NOT_FOUND");
      }

      const data = result.document.formatted();

      if (result.planMismatch) {
        return aiFail(res, 409, "ACTION_PLAN_MISMATCH", { data });
      }

      if (result.limitReached) {
        return aiFail(res, 409, "ACTION_LIMIT_REACHED", { data });
      }

      if (result.invalidTransition) {
        return aiFail(res, 409, "INVALID_ACTION_TRANSITION", { data });
      }

      if (result.alreadyRecorded && !result.sameAction) {
        return aiFail(res, 409, "ACTION_ALREADY_RECORDED", { data });
      }

      return aiSuccess(res, {
        data,
        alreadyRecorded: result.alreadyRecorded === true,
      });
    } catch (err) {
      console.error("[recordCompletedAction] Error:", err);
      console.error(err.stack);

      return internalError(res, err);
    }
  },

  /**
   * Dismiss a Pricing Opportunities suggestion.
   *
   * An applied pricing action cannot be dismissed.
   */
  async dismissPricingItem(req, res) {
    try {
      const { section, promptVersion, suggestionId } = req.params;

      if (section !== "pricing" || !isPeriodSection(section)) {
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

      const document = await aiInsightsStore.dismissPricingItem(
        {
          businessId: req.businessId,
          period: req.period,
          section,
          promptVersion,
        },
        { suggestionId },
      );

      if (!document) {
        return aiFail(res, 404, "SUGGESTION_NOT_FOUND");
      }

      const status = document.itemStatuses.find(
        (entry) => entry.suggestionId === suggestionId,
      );

      if (status?.status === "applied") {
        return aiFail(res, 409, "SUGGESTION_ALREADY_APPLIED", {
          data: document.formatted(),
        });
      }

      return aiSuccess(res, {
        data: document.formatted(),
      });
    } catch (err) {
      return internalError(res, err);
    }
  },

  /**
   * Record an owner's review decision for a Sales Recommendation.
   */
  async reviewSalesRecommendation(req, res) {
    try {
      const { section, promptVersion, suggestionId } = req.params;
      const { decision } = req.body ?? {};

      if (section !== "sales-recommendations" || !isPeriodSection(section)) {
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

      if (!["approved", "disapproved"].includes(decision)) {
        return aiFail(res, 400, "INVALID_REVIEW_DECISION");
      }

      const result = await aiInsightsStore.reviewSalesRecommendation(
        {
          businessId: req.businessId,
          period: req.period,
          section,
          promptVersion,
        },
        {
          suggestionId,
          decision,
        },
      );

      if (!result.document) {
        return aiFail(res, 404, "SUGGESTION_NOT_FOUND");
      }

      if (result.invalidTransition) {
        return aiFail(res, 409, "INVALID_REVIEW_TRANSITION", {
          data: result.document.formatted(),
        });
      }

      return aiSuccess(res, {
        data: result.document.formatted(),
      });
    } catch (err) {
      return internalError(res, err);
    }
  },

  /**
   * Record a successfully applied Sales Recommendation action.
   *
   * The actual product price/cost update happens through the POS API.
   * This endpoint only records the completed action.
   */
  async completeSalesRecommendationAction(req, res) {
    try {
      const { section, promptVersion, suggestionId } = req.params;

      const {
        actionType,
        productId,
        previousValue,
        appliedValue,
        discountId,
        offerId,
      } = req.body ?? {};

      if (section !== "sales-recommendations" || !isPeriodSection(section)) {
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

      const supportedActions = [
        "price-updated",
        "cost-price-updated",
        "discount-applied",
        "promotion-created",
      ];

      if (!supportedActions.includes(actionType)) {
        return aiFail(res, 400, "INVALID_ACTION_TYPE");
      }

      // Price and cost updates.
      if (
        actionType === "price-updated" ||
        actionType === "cost-price-updated"
      ) {
        if (!isValidMongoId(productId)) {
          return aiFail(res, 400, "INVALID_PRODUCT_ID");
        }

        if (
          typeof previousValue !== "number" ||
          !Number.isFinite(previousValue) ||
          previousValue < 0
        ) {
          return aiFail(res, 400, "INVALID_PREVIOUS_VALUE");
        }

        if (
          typeof appliedValue !== "number" ||
          !Number.isFinite(appliedValue) ||
          appliedValue <= 0
        ) {
          return aiFail(res, 400, "INVALID_APPLIED_VALUE");
        }

        if (previousValue === appliedValue) {
          return aiFail(res, 400, "VALUE_UNCHANGED");
        }
      }

      // Product-specific discount.
      if (actionType === "discount-applied") {
        if (!isValidMongoId(productId)) {
          return aiFail(res, 400, "INVALID_PRODUCT_ID");
        }

        if (!isValidMongoId(discountId)) {
          return aiFail(res, 400, "INVALID_DISCOUNT_ID");
        }
      }

      // Whole-order promotional offer.
      if (actionType === "promotion-created" && !isValidMongoId(offerId)) {
        return aiFail(res, 400, "INVALID_OFFER_ID");
      }

      const result = await aiInsightsStore.completeSalesRecommendationAction(
        {
          businessId: req.businessId,
          period: req.period,
          section,
          promptVersion,
        },
        {
          suggestionId,
          actionType,
          productId: productId ?? null,
          previousValue: previousValue ?? null,
          appliedValue: appliedValue ?? null,
          discountId: discountId ?? null,
          offerId: offerId ?? null,
        },
      );

      if (!result.document) {
        return aiFail(res, 404, "SUGGESTION_NOT_FOUND");
      }

      if (result.invalidTransition) {
        return aiFail(res, 409, "INVALID_ACTION_TRANSITION", {
          data: result.document.formatted(),
        });
      }

      if (result.alreadyApplied && !result.sameAction) {
        return aiFail(res, 409, "SUGGESTION_ALREADY_APPLIED", {
          data: result.document.formatted(),
        });
      }

      return aiSuccess(res, {
        data: result.document.formatted(),
        alreadyApplied: result.alreadyApplied,
      });
    } catch (err) {
      return internalError(res, err);
    }
  },

  /**
   * The provider call itself.
   *
   * The fallback helper handles:
   * - Decrypting the selected provider's key.
   * - Calling the selected provider first.
   * - Checking whether the failure is eligible for fallback.
   * - Trying explicitly enabled fallback providers.
   * - Persisting the successful fallback provider selection.
   *
   * This controller then parses the JSON answer and returns it in the format
   * expected by the period-insights workflow.
   */
  async callProvider(req) {
    const {
      briefing,
      systemInstruction,
      responseSchema,
      providerId,
      credentials,
      settings,
      exclude,
    } = req.generation;

    // const instruction = exclude.length
    //   ? `${systemInstruction}\n\nAlready shown, do not repeat:\n${exclude
    //       .slice(0, 50)
    //       .map((line) => `- ${String(line).slice(0, 200)}`)
    //       .join("\n")}`
    //   : systemInstruction;

    const instruction = systemInstruction;

    /**
     * generateWithFallback returns the actual successful provider and its
     * credentials, not necessarily the originally selected provider.
     */
    const result = await generateWithFallback({
      businessId: req.businessId,
      settings: req.generation.settings,
      providerId,
      credentials,
      options: {
        briefing,
        systemInstruction: instruction || undefined,
        responseSchema: responseSchema || undefined,
      },
    });

    if (!result.ok) {
      return result;
    }

    /**
     * The fallback helper checks JSON validity before permanently switching
     * to an alternate provider when a response schema is supplied.
     *
     * Keep this final parse here because the controller needs the parsed
     * object as `insights`, not just the provider's raw text.
     */
    try {
      return {
        ...result,
        insights: JSON.parse(result.text),
      };
    } catch {
      return {
        ...result,
        ok: false,
        error: "AI_MALFORMED_RESPONSE",
        detail: String(result.text ?? "").slice(0, 200),
      };
    }
  },
};

module.exports = {
  periodInsightsController,
  MAX_BATCHES,
};
