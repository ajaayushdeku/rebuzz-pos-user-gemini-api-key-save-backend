const express = require("express");
const axios = require("axios");
const moment = require("moment-timezone");

const requireBusiness = require("../../middlewares/requireBusiness");

const router = express.Router();

const POS_API_URL = process.env.POS_API_URL;
const TIMEZONE = "Asia/Kathmandu";

const round2 = (value) =>
  Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;

const toNumber = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
};

const isValidDate = (value) =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  moment.tz(value, "YYYY-MM-DD", true, TIMEZONE).isValid();

const isValidObjectId = (value) =>
  typeof value === "string" && /^[a-f\d]{24}$/i.test(value);

const normalizeVariantName = (name) =>
  String(name ?? "")
    .toLowerCase()
    .replace(/[,/|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const getProductData = (response) => {
  const body = response?.data;

  return body?.data?.product ?? body?.data ?? body?.product ?? body ?? null;
};

const getProductCategoryId = (product) => {
  const categories = product?.categories;

  if (Array.isArray(categories)) {
    return categories
      .map((category) =>
        typeof category === "object"
          ? String(category._id ?? category.id ?? "")
          : String(category),
      )
      .filter(Boolean);
  }

  if (categories && typeof categories === "object") {
    return String(categories._id ?? categories.id ?? "");
  }

  if (categories) {
    return String(categories);
  }

  const category = product?.category;

  if (category && typeof category === "object") {
    return String(category._id ?? category.id ?? "");
  }

  return product?.categoryId
    ? String(product.categoryId)
    : category
      ? String(category)
      : null;
};

// Extract current variants from the separate variants object
// returned by the Beta POS product API.
const getCurrentVariants = (variantsData) => {
  const variants = variantsData?.variantItems;

  if (!Array.isArray(variants)) {
    return [];
  }

  return variants.map((variant) => ({
    id: String(variant._id ?? variant.id ?? ""),

    name: Array.isArray(variant.optionValues)
      ? variant.optionValues.join(", ")
      : String(variant.name ?? ""),

    optionValues: variant.optionValues ?? [],

    sellingPrice: toNumber(variant.price),
    costPrice: toNumber(variant.costPrice),

    stock: variant.inStock ?? variant.stock ?? null,
    lowStock: variant.lowStock ?? null,

    isAvailable: variant.isAvailable ?? null,
    showInPos: variant.showInPos ?? null,
    showInOrdering: variant.showInOrdering ?? null,
  }));
};

// Resolve a historical bill variant against current product variants.
// Match by ID first, then fall back to its option name.

const resolveVariant = (
  historicalVariant,
  currentVariants,
  productName,
  parentProductName,
) => {
  const historicalId =
    typeof historicalVariant?.variant === "object"
      ? String(
          historicalVariant.variant?._id ?? historicalVariant.variant?.id ?? "",
        )
      : String(historicalVariant?.variant ?? "");

  let historicalName = String(historicalVariant?.name ?? "").trim();

  // If historical variant information is missing,
  // attempt to extract the variant name from productName.
  if (!historicalName && productName && parentProductName) {
    const escapedProductName = parentProductName.replace(
      /[.*+?^${}()|[\]\\]/g,
      "\\$&",
    );

    const match = String(productName).match(
      new RegExp(`^${escapedProductName}\\s*\\((.+)\\)$`, "i"),
    );

    if (match) {
      historicalName = match[1].trim();
    }
  }

  // No historical variant information available.
  if (!historicalId && !historicalName) {
    return null;
  }

  // First match using historical variant ID.
  let currentVariant = currentVariants.find(
    (variant) => variant.id && variant.id === historicalId,
  );

  // Then match using normalized variant name.
  if (!currentVariant && historicalName) {
    const normalizedName = normalizeVariantName(historicalName);

    currentVariant = currentVariants.find(
      (variant) => normalizeVariantName(variant.name) === normalizedName,
    );
  }

  return {
    id: historicalId || currentVariant?.id || null,

    // Prefer the current configured name for consistent labels.
    name: currentVariant?.name || historicalName || "Unknown variant",

    currentVariantId: currentVariant?.id ?? null,
  };
};

// Aggregate a collection of sales records.
const aggregateSales = (records) => {
  const result = records.reduce(
    (acc, sale) => {
      acc.totalQuantitySold += sale.quantitySold;
      acc.totalRevenue += sale.totalRevenue;
      acc.totalTax += sale.totalTax;
      acc.totalCost += sale.totalCost;
      acc.totalDiscount += sale.totalDiscount;
      acc.netProfit += sale.netProfit;

      acc.totalSellingAmount += sale.sellingPrice * sale.quantitySold;

      acc.totalBills.add(sale.billId);

      return acc;
    },
    {
      totalQuantitySold: 0,
      totalRevenue: 0,
      totalTax: 0,
      totalCost: 0,
      totalDiscount: 0,
      netProfit: 0,
      totalSellingAmount: 0,
      totalBills: new Set(),
    },
  );

  return {
    quantitySold: result.totalQuantitySold,

    averageSellingPrice: result.totalQuantitySold
      ? round2(result.totalSellingAmount / result.totalQuantitySold)
      : 0,

    averageCostPrice: result.totalQuantitySold
      ? round2(result.totalCost / result.totalQuantitySold)
      : 0,

    totalRevenue: round2(result.totalRevenue),
    totalTax: round2(result.totalTax),
    totalCost: round2(result.totalCost),
    totalDiscount: round2(result.totalDiscount),
    netProfit: round2(result.netProfit),

    totalBills: result.totalBills.size,
  };
};

// Group variant sales and calculate their individual performance.
const buildVariantBreakdown = (records) => {
  const variantMap = new Map();

  for (const sale of records) {
    if (!sale.variant) continue;

    const variantKey =
      sale.variant.currentVariantId ||
      sale.variant.id ||
      normalizeVariantName(sale.variant.name);

    if (!variantKey) continue;

    if (!variantMap.has(variantKey)) {
      variantMap.set(variantKey, {
        variantId: sale.variant.currentVariantId || sale.variant.id || null,

        variantName: sale.variant.name,

        currentVariantId: sale.variant.currentVariantId,

        records: [],
      });
    }

    const variant = variantMap.get(variantKey);
    variant.records.push(sale);

    if (
      variant.variantName === "Unknown variant" &&
      sale.variant.name !== "Unknown variant"
    ) {
      variant.variantName = sale.variant.name;
    }
  }

  return [...variantMap.values()]
    .map((variant) => {
      const metrics = aggregateSales(variant.records);

      return {
        variantId: variant.variantId,
        variantName: variant.variantName,

        ...(variant.currentVariantId
          ? { currentVariantId: variant.currentVariantId }
          : {}),

        ...metrics,
      };
    })
    .sort((a, b) => a.variantName.localeCompare(b.variantName));
};

// Build daily performance, including individual variant breakdowns.
const buildDailySales = (records, hasVariants) => {
  const dailyMap = new Map();

  for (const sale of records) {
    if (!dailyMap.has(sale.date)) {
      dailyMap.set(sale.date, []);
    }

    dailyMap.get(sale.date).push(sale);
  }

  return [...dailyMap.entries()]
    .sort(([dateA], [dateB]) => dateA.localeCompare(dateB))
    .map(([date, dayRecords]) => {
      const metrics = aggregateSales(dayRecords);

      return {
        date,

        quantitySold: metrics.quantitySold,

        averageSellingPrice: metrics.averageSellingPrice,
        averageCostPrice: metrics.averageCostPrice,

        totalRevenue: metrics.totalRevenue,
        totalTax: metrics.totalTax,
        totalCost: metrics.totalCost,
        totalDiscount: metrics.totalDiscount,
        netProfit: metrics.netProfit,

        totalBills: metrics.totalBills,

        ...(hasVariants
          ? {
              variantBreakdown: buildVariantBreakdown(dayRecords),
            }
          : {}),
      };
    });
};

// Build payment method performance.
const buildPaymentMethods = (records) => {
  const paymentMap = new Map();

  for (const sale of records) {
    const payment = String(sale.paymentMethod || "other").toLowerCase();

    if (!paymentMap.has(payment)) {
      paymentMap.set(payment, []);
    }

    paymentMap.get(payment).push(sale);
  }

  return [...paymentMap.entries()].map(([paymentMethod, sales]) => {
    const metrics = aggregateSales(sales);

    return {
      paymentMethod,
      quantitySold: metrics.quantitySold,
      totalRevenue: metrics.totalRevenue,
      totalBills: metrics.totalBills,
    };
  });
};

router.get("/:id/salesHistory", requireBusiness, async (req, res) => {
  try {
    const { id: productId } = req.params;
    const { startDate, endDate, variantId } = req.query;

    // Validate product ID, optional variant ID, and dates.
    if (
      !isValidObjectId(productId) ||
      !isValidDate(startDate) ||
      !isValidDate(endDate) ||
      (variantId && !isValidObjectId(variantId))
    ) {
      return res.status(400).json({
        status: "error",
        message:
          "Invalid product ID, variant ID, or date format. Use YYYY-MM-DD.",
      });
    }

    const start = moment.tz(startDate, TIMEZONE).startOf("day");
    const end = moment.tz(endDate, TIMEZONE).endOf("day");
    const today = moment.tz(TIMEZONE).endOf("day");

    if (start.isAfter(end)) {
      return res.status(400).json({
        status: "error",
        message: "startDate cannot be after endDate",
      });
    }

    if (end.isAfter(today)) {
      return res.status(400).json({
        status: "error",
        message: "Future dates are not allowed",
      });
    }

    if (!POS_API_URL) {
      throw new Error("POS_API_URL is not configured");
    }

    const headers = {
      Authorization: `Bearer ${req.posToken}`,
    };

    // --------------------------------------------------
    // 1. Fetch current product details and variants.
    // --------------------------------------------------

    let currentProduct = null;
    let currentVariants = [];

    try {
      const productResponse = await axios.get(
        `${POS_API_URL}/business/products/${productId}`,
        {
          headers,
          timeout: 20000,
        },
      );

      const productData = getProductData(productResponse);

      // IMPORTANT:
      // The Beta POS API returns variants separately from product.
      // Actual structure:
      // data: {
      //   product: { ... },
      //   variants: { variantItems: [...] }
      // }
      const variantsData = productResponse.data?.data?.variants;

      if (
        productData &&
        String(productData._id ?? productData.id) === productId
      ) {
        currentVariants = getCurrentVariants(variantsData);

        currentProduct = {
          id: String(productData._id ?? productData.id),

          name: productData.name ?? null,

          categoryId: getProductCategoryId(productData),

          sellingPrice: toNumber(productData.sellingPrice ?? productData.price),

          costPrice: toNumber(productData.costPrice),

          description: productData.description ?? null,
          sku: productData.sku ?? null,
          barcode: productData.barcode ?? null,

          soldBy: productData.soldBy ?? null,
          isTaxable: productData.isTaxable ?? null,
          usesStocks: productData.usesStocks ?? null,

          stock: productData.inStock ?? productData.stock ?? null,

          hasVariants: currentVariants.length > 0,

          variants: currentVariants,
        };
      }
    } catch (error) {
      // A 404 means the product may have been deleted.
      if (error.response?.status !== 404) {
        throw error;
      }
    }

    const hasVariants = currentVariants.length > 0;

    // --------------------------------------------------
    // 2. Fetch bills from Beta POS API.
    // --------------------------------------------------

    const billsResponse = await axios.get(
      `${POS_API_URL}/business/ticket/bills`,
      {
        headers,
        params: {
          startDate,
          endDate,
          limit: 500,
        },
        timeout: 20000,
      },
    );

    const bills = billsResponse.data?.data?.bill ?? [];

    // Exclude refunded bills.
    const eligibleBills = bills.filter((bill) => !bill.isRefunded);

    // Fetch individual bill details.
    const detailResults = await Promise.allSettled(
      eligibleBills.map((bill) =>
        axios.get(`${POS_API_URL}/business/ticket/${bill.invoiceNo}/bill`, {
          headers,
          timeout: 20000,
        }),
      ),
    );

    const salesRecords = [];
    let failedBillDetails = 0;

    // --------------------------------------------------
    // 3. Extract product and variant sales.
    // --------------------------------------------------

    for (const result of detailResults) {
      if (result.status !== "fulfilled") {
        failedBillDetails++;
        continue;
      }

      const bill = result.value.data?.data?.bill;

      if (!bill || bill.isRefunded) continue;

      const paidAt = moment.tz(bill.paidAt, TIMEZONE);

      if (!paidAt.isValid() || paidAt.isBefore(start) || paidAt.isAfter(end)) {
        continue;
      }

      const items = (bill.items ?? []).flatMap((entry) => entry.item ?? []);

      for (const item of items) {
        if (String(item.product) !== productId) continue;

        const quantity = toNumber(item.quantity);

        if (quantity <= 0) continue;

        const historicalVariant = item.variantItems ?? null;

        const resolvedVariant = resolveVariant(
          historicalVariant,
          currentVariants,
          item.productName,
          currentProduct?.name,
        );

        // If a variant ID was requested, include only matching sales.
        if (variantId) {
          if (!resolvedVariant) continue;

          const matchesVariant =
            resolvedVariant.id === variantId ||
            resolvedVariant.currentVariantId === variantId;

          if (!matchesVariant) continue;
        }

        // Use historical prices from the bill snapshot.
        // Variant-specific prices take priority.
        const sellingPrice = toNumber(
          historicalVariant?.unitPrice ?? item.preTaxPrice ?? item.unitPrice,
        );

        const costPrice = toNumber(
          historicalVariant?.costPrice ?? item.costPrice,
        );

        // Based on the existing salesByItems calculation,
        // taxAmount and discount are treated as per-unit amounts.
        const unitTax = toNumber(item.taxAmount);
        const unitDiscount = toNumber(item.discount);

        const totalTax = unitTax * quantity;

        // Revenue includes tax, matching the existing endpoint.
        const totalRevenue = sellingPrice * quantity + totalTax;

        const totalCost = costPrice * quantity;
        const totalDiscount = unitDiscount * quantity;

        const netProfit = totalRevenue - totalTax - totalCost;

        salesRecords.push({
          billId: bill._id,
          invoiceNo: bill.invoiceNo,

          date: paidAt.format("YYYY-MM-DD"),
          paidAt: paidAt.toISOString(),

          productId: String(item.product),
          productName: item.productName ?? currentProduct?.name ?? null,

          ...(resolvedVariant
            ? {
                variant: resolvedVariant,
              }
            : {}),

          quantitySold: quantity,

          sellingPrice: round2(sellingPrice),
          costPrice: round2(costPrice),

          totalRevenue: round2(totalRevenue),
          totalTax: round2(totalTax),
          totalCost: round2(totalCost),
          totalDiscount: round2(totalDiscount),
          netProfit: round2(netProfit),

          paymentMethod: bill.paymentMethod || "other",
        });
      }
    }

    // Avoid returning incomplete totals.
    if (failedBillDetails > 0) {
      console.warn(
        `[PRODUCT_SALES_HISTORY] ${failedBillDetails} bill detail requests failed`,
      );

      return res.status(502).json({
        status: "error",
        message: "Unable to retrieve all bill details. Please retry.",
        failedBillDetails,
      });
    }

    // --------------------------------------------------
    // 4. Calculate overall summary.
    // --------------------------------------------------

    const summary = aggregateSales(salesRecords);

    // --------------------------------------------------
    // 5. Calculate overall variant breakdown.
    // --------------------------------------------------

    const variantBreakdown = hasVariants
      ? buildVariantBreakdown(salesRecords)
      : undefined;

    // --------------------------------------------------
    // 6. Calculate daily sales.
    // --------------------------------------------------

    const dailySales = buildDailySales(salesRecords, hasVariants && !variantId);

    // --------------------------------------------------
    // 7. Calculate payment method breakdown.
    // --------------------------------------------------

    const paymentMethods = buildPaymentMethods(salesRecords);

    // --------------------------------------------------
    // 8. Build response.
    // --------------------------------------------------

    const data = {
      product: currentProduct,

      ...(variantId
        ? {
            variant: (() => {
              const selectedVariant = currentVariants.find(
                (variant) => variant.id === variantId,
              );

              const historicalSale = salesRecords.find(
                (sale) =>
                  sale.variant?.id === variantId ||
                  sale.variant?.currentVariantId === variantId,
              );

              return selectedVariant
                ? {
                    ...selectedVariant,
                  }
                : historicalSale?.variant
                  ? {
                      id: historicalSale.variant.id,
                      name: historicalSale.variant.name,

                      ...(historicalSale.variant.currentVariantId
                        ? {
                            currentVariantId:
                              historicalSale.variant.currentVariantId,
                          }
                        : {}),
                    }
                  : {
                      id: variantId,
                      name: null,
                    };
            })(),
          }
        : {}),

      summary: {
        totalQuantitySold: summary.quantitySold,
        totalRevenue: summary.totalRevenue,
        totalTax: summary.totalTax,
        totalCost: summary.totalCost,
        totalDiscount: summary.totalDiscount,
        netProfit: summary.netProfit,
        totalBills: summary.totalBills,
      },

      ...(hasVariants && !variantId
        ? {
            variantBreakdown,
          }
        : {}),

      paymentMethods,

      dailySales,

      salesRecords,
    };

    return res.json({
      status: "success",
      data,
    });
  } catch (error) {
    console.error(
      "[PRODUCT_SALES_HISTORY]",
      error.response?.data?.message || error.message,
    );

    return res.status(500).json({
      status: "error",
      message: "Failed to fetch product sales history",
    });
  }
});

module.exports = router;
