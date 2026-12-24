/**
 * The business data of a shop, children first (some links are RESTRICT). Used by "Clear all data" and by the
 * platform's reset / delete, so a new table is added here once. Users, roles, billing and SMS credits are not in it.
 */
const BUSINESS_MODELS = [
  "salesReturnDetails", "salesReturn", "customerPayment", "invoiceDetails", "salesInvoice", "salesOrderDetails", "salesOrder",
  "issueExpense", "productIssueDetails", "productIssue", "stockAdjustment", "discount", "supplierPayment", "stockDetails",
  "stockSummary", "stock", "serialEvent", "warrantyClaim", "serialNumber", "product", "unit", "subCategory", "category", "brand",
  "supplier", "expense", "expenseCategory", "staffDue", "cashClosing", "coupon", "smsCampaign", "customer", "route", "area",
  "notification", "counter",
];

/** Empties every business table of a shop (inside a transaction). */
const wipeBusinessData = async (tx, storeId) => {
  for (const m of BUSINESS_MODELS) await tx[m].deleteMany({ where: { storeId } });
};

module.exports = { BUSINESS_MODELS, wipeBusinessData };
