const { logger } = require("../utils/logger");
const { prisma } = require("../config/db");
const apiError = require("../utils/apiError");
const { r2, tenant, toDate, today } = require("../utils/helperFunction");
const { normCode, couponLabel, itemsText, itemsTexts, resolveCoupon } = require("../services/coupon");

/**
 * Marketing → Coupons. A coupon is a shared code (EID20) for a discount on the whole POS bill:
 * a percent (optionally capped) or a fixed amount, between two dates, with optional limits.
 */

const int = (v) => (v === undefined || v === null || v === "" ? null : Number(v));
const money = (v) => (v === undefined || v === null || v === "" ? null : r2(v));

/** Today's state of a coupon: active | scheduled | ended | used_up | inactive */
const stateOf = (c, used) => {
  if (c.status !== "active") return "inactive";
  const d = today();
  if (d > c.endDate) return "ended";
  if (c.usageLimit && used >= c.usageLimit) return "used_up";
  if (d < c.startDate) return "scheduled";
  return "active";
};

/** Body → coupon fields, every check with a plain message. */
const couponFields = (b) => {
  const code = normCode(b.code);
  if (!code) throw apiError.badRequest("Enter a coupon code");
  if (!/^[A-Z0-9_-]{3,20}$/.test(code)) throw apiError.badRequest("Coupon code: 3 to 20 letters or numbers, no spaces");
  const type = b.type === "amount" ? "amount" : b.type === "percent" ? "percent" : null;
  if (!type) throw apiError.badRequest("Choose percent or fixed amount");
  const value = r2(b.value);
  if (!(value > 0)) throw apiError.badRequest("Enter the discount");
  if (type === "percent" && value > 100) throw apiError.badRequest("A percent discount can't be more than 100%");
  const maxDiscount = type === "percent" ? money(b.maxDiscount) : null;
  if (maxDiscount !== null && !(maxDiscount > 0)) throw apiError.badRequest("Most discount must be more than 0");
  const minPurchase = money(b.minPurchase);
  if (minPurchase !== null && minPurchase < 0) throw apiError.badRequest("Minimum bill can't be negative");
  if (!b.startDate || !b.endDate) throw apiError.badRequest("Choose the first and last day");
  const startDate = toDate(b.startDate);
  const endDate = toDate(b.endDate);
  if (endDate < startDate) throw apiError.badRequest("The last day can't be before the first day");
  const usageLimit = int(b.usageLimit);
  if (usageLimit !== null && !(Number.isInteger(usageLimit) && usageLimit >= 1 && usageLimit <= 1000000)) throw apiError.badRequest("Total uses must be a whole number, 1 or more");
  const perCustomerLimit = int(b.perCustomerLimit);
  if (perCustomerLimit !== null && !(Number.isInteger(perCustomerLimit) && perCustomerLimit >= 1 && perCustomerLimit <= 1000000)) throw apiError.badRequest("Uses per customer must be a whole number, 1 or more");
  return {
    code,
    title: String(b.title || "").trim().slice(0, 80) || null,
    type,
    value,
    maxDiscount,
    minPurchase,
    startDate,
    endDate,
    usageLimit,
    perCustomerLimit,
    status: b.status === "inactive" ? "inactive" : "active",
    appliesTo: b.appliesTo === "items" ? "items" : "bill",
  };
};

const ids = (v) => (Array.isArray(v) ? [...new Set(v.filter(Boolean).map(String))] : []);

/**
 * What an "items" coupon is for: products, categories, sub categories, brands of this shop only (unknown ids are
 * dropped). At least one is needed. A whole-bill coupon keeps every list empty.
 */
const itemFields = async (storeId, b, appliesTo) => {
  const none = { productIds: [], categoryIds: [], subCategoryIds: [], brandIds: [] };
  if (appliesTo !== "items") return none;
  const own = async (model, list) => (list.length ? (await prisma[model].findMany({ where: { storeId, id: { in: list } }, select: { id: true } })).map((x) => x.id) : []);
  const [productIds, categoryIds, subCategoryIds, brandIds] = await Promise.all([
    own("product", ids(b.productIds)),
    own("category", ids(b.categoryIds)),
    own("subCategory", ids(b.subCategoryIds)),
    own("brand", ids(b.brandIds)),
  ]);
  if (!productIds.length && !categoryIds.length && !subCategoryIds.length && !brandIds.length) {
    throw apiError.badRequest("Choose the products, categories or brands the coupon is for");
  }
  return { productIds, categoryIds, subCategoryIds, brandIds };
};

/** Uses and discount given per coupon (from the sales). */
const usage = async (storeId, ids) => {
  if (!ids.length) return new Map();
  const rows = await prisma.salesInvoice.groupBy({ by: ["couponId"], where: { storeId, couponId: { in: ids } }, _count: { _all: true }, _sum: { voucherAmount: true, totalAmount: true } });
  return new Map(rows.map((r) => [r.couponId, { used: r._count._all, given: r2(r._sum.voucherAmount || 0), sales: r2(r._sum.totalAmount || 0) }]));
};

/** items: what an items coupon is for ("Glory Face Wash, Lux Soap"), "" for the whole bill. */
const view = (c, u = {}, items = "") => {
  const used = u.used || 0;
  return { ...c, label: couponLabel(c), items, used, given: u.given || 0, sales: u.sales || 0, state: stateOf(c, used) };
};
const viewOne = async (storeId, c) => {
  const [u, items] = await Promise.all([usage(storeId, [c.id]), itemsText(prisma, storeId, c)]);
  return view(c, u.get(c.id), items);
};

exports.getCoupons = async (req, res, next) => {
  try {
    const list = await prisma.coupon.findMany({ where: { storeId: req.storeId }, orderBy: { createdAt: "desc" } });
    const [u, items] = await Promise.all([usage(req.storeId, list.map((c) => c.id)), itemsTexts(prisma, req.storeId, list)]);
    return res.status(200).json({ status: "success", data: list.map((c) => view(c, u.get(c.id), items.get(c.id))) });
  } catch (error) {
    next(error);
  }
};

const duplicate = async (storeId, code, notId) => {
  const ex = await prisma.coupon.findFirst({ where: { storeId, code, ...(notId ? { id: { not: notId } } : {}) }, select: { id: true } });
  if (ex) throw apiError.conflict(`Coupon ${code} already exists`);
};

exports.createCoupon = async (req, res, next) => {
  try {
    const data = couponFields(req.body);
    Object.assign(data, await itemFields(req.storeId, req.body, data.appliesTo));
    await duplicate(req.storeId, data.code);
    const c = await prisma.coupon.create({ data: { ...tenant(req), ...data, createdById: req.user.id } });
    logger.info(`Coupon ${c.code} created by ${req.user.id}`);
    return res.status(201).json({ status: "success", message: `Coupon ${c.code} saved`, data: await viewOne(req.storeId, c) });
  } catch (error) {
    next(error);
  }
};

exports.updateCoupon = async (req, res, next) => {
  try {
    const old = await prisma.coupon.findFirst({ where: { id: req.params.id, storeId: req.storeId } });
    if (!old) throw apiError.notFound("Coupon not found");
    const data = couponFields(req.body);
    Object.assign(data, await itemFields(req.storeId, req.body, data.appliesTo));
    await duplicate(req.storeId, data.code, old.id);
    const c = await prisma.coupon.update({ where: { id: old.id }, data });
    return res.status(200).json({ status: "success", message: `Coupon ${c.code} saved`, data: await viewOne(req.storeId, c) });
  } catch (error) {
    next(error);
  }
};

/** Only a coupon no sale used can be deleted; a used one can be turned off instead. */
exports.deleteCoupon = async (req, res, next) => {
  try {
    const c = await prisma.coupon.findFirst({ where: { id: req.params.id, storeId: req.storeId } });
    if (!c) throw apiError.notFound("Coupon not found");
    const used = await prisma.salesInvoice.count({ where: { storeId: req.storeId, couponId: c.id } });
    if (used) throw apiError.badRequest(`Coupon ${c.code} was used on ${used} sale(s), so it can't be deleted. Turn it off instead.`);
    await prisma.coupon.delete({ where: { id: c.id } });
    return res.status(200).json({ status: "success", message: `Coupon ${c.code} deleted`, data: { id: c.id } });
  } catch (error) {
    next(error);
  }
};

/**
 * POS: what a coupon gives on the bill now. Body: { code, lines, billDiscount, customerId, invoiceId? }
 * (invoiceId: the sale being edited). The amount is worked out the same way the sale does when it is saved.
 */
exports.checkCoupon = async (req, res, next) => {
  try {
    const { code, lines, billDiscount, customerId, invoiceId } = req.body;
    let keepId = null;
    if (invoiceId) {
      const inv = await prisma.salesInvoice.findFirst({ where: { id: invoiceId, storeId: req.storeId }, select: { couponId: true } });
      keepId = inv?.couponId || null;
    }
    const { coupon, discount, amount, eligible, items } = await resolveCoupon(prisma, req.storeId, code, { lines, billDiscount, customerId: customerId || null, excludeInvoiceId: invoiceId || null, keepId });
    return res.status(200).json({ status: "success", data: { id: coupon.id, code: coupon.code, title: coupon.title, label: couponLabel(coupon), items, discount, amount, eligible } });
  } catch (error) {
    next(error);
  }
};
