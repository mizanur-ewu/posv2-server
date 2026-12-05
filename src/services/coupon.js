const dayjs = require("dayjs");
const apiError = require("../utils/apiError");
const { r2, today } = require("../utils/helperFunction");
const { factorOf } = require("../utils/units");

/**
 * Coupons: a shared code (EID20) the cashier types at POS.
 *
 *   couponDiscount()  – taka off an amount (whole taka, never more than the amount)
 *   billFigures()     – a POS bill after line and bill discounts (before VAT), and the part of it a coupon works on
 *   resolveCoupon()   – every check (on, dates, items, minimum, limits) → { coupon, discount }, or a plain error
 *   couponForSale()   – the POS sale hook: {} with no code, else { voucherAmount, couponId, couponCode }
 *   itemsText()       – "Glory Face Wash, Lux Soap +2 more": what an items coupon is for
 *
 * A coupon is on the whole bill (appliesTo "bill") or only on some items (appliesTo "items": chosen products,
 * categories, sub categories, brands; a product includes its variants). Only those lines count for an items coupon,
 * after their own discount and their share of the bill discount.
 *
 * The coupon's discount is saved in SalesInvoice.voucherAmount, which the sale code already takes off before VAT.
 * Uses are counted from the sales that carry couponId, so deleting a sale frees its use.
 */

const fail = (message) => {
  throw apiError.badRequest(message);
};

/** EID 20 / eid20 → EID20 */
const normCode = (code) => String(code || "").trim().toUpperCase().replace(/\s+/g, "");

const tk = (n) => r2(n).toLocaleString("en-IN", { maximumFractionDigits: 2 });
const day = (d) => dayjs(d).format("DD MMM YYYY");

/** "10% (max Tk 50)" or "Tk 100" */
const couponLabel = (c) => (c.type === "percent" ? `${r2(c.value)}%${Number(c.maxDiscount) > 0 ? ` (max Tk ${tk(c.maxDiscount)})` : ""}` : `Tk ${tk(c.value)}`);

/** Taka off `amount`: whole taka (POS bills are whole taka), never more than the amount. */
const couponDiscount = (c, amount) => {
  const base = Math.max(0, r2(amount));
  let off = c.type === "percent" ? (base * Number(c.value)) / 100 : Number(c.value);
  if (c.type === "percent" && Number(c.maxDiscount) > 0) off = Math.min(off, Number(c.maxDiscount));
  return Math.floor(Math.min(off, base) + 0.000001);
};

const forItems = (c) => c?.appliesTo === "items";
const has = (list, id) => !!id && Array.isArray(list) && list.includes(id);

/** Is this product one the coupon is for? (a variant counts as its parent product) */
const productMatches = (c, p) =>
  !!p && (has(c.productIds, p.id) || has(c.productIds, p.parentId) || has(c.categoryIds, p.categoryId) || has(c.subCategoryIds, p.subCategoryId) || has(c.brandIds, p.brandId));

/**
 * A POS bill. lines as the POS sends them: { skuId, quantity, unitPrice } or { skuId, saleUnitCode, saleQty, salePrice }.
 * A line without a price uses the SKU's selling price (as the sale code does).
 * Returns { amount, eligible, matched }:
 *   amount    the bill after line discounts and the bill discount, before VAT
 *   eligible  what the coupon works on: the whole amount, or (items coupon) its lines after their own discount and
 *             their share of the bill discount
 *   matched   items coupon: some line is one of its items
 */
const billFigures = async (client, storeId, lines, billDiscount, coupon = null) => {
  const list = Array.isArray(lines) ? lines : [];
  const items = forItems(coupon);
  const need = items ? list : list.filter((l) => (l.saleUnitCode ? l.salePrice == null : l.unitPrice == null));
  const skus = need.length
    ? await client.stockSummary.findMany({
        where: { storeId, id: { in: need.map((l) => l.skuId) } },
        select: {
          id: true,
          sellingPrice: true,
          product: { select: { id: true, parentId: true, categoryId: true, subCategoryId: true, brandId: true, unit: { select: { code: true } } } },
        },
      })
    : [];
  const sku = (id) => skus.find((s) => s.id === id);
  let gross = 0;
  let disc = 0;
  let itemNet = 0;
  let matched = false;
  list.forEach((l) => {
    const s = sku(l.skuId);
    let g;
    if (l.saleUnitCode) {
      const price = l.salePrice != null ? Number(l.salePrice) : Number(s?.sellingPrice || 0) * (factorOf(l.saleUnitCode, s?.product?.unit?.code) || 0);
      g = r2(Number(l.saleQty || 0) * price);
    } else {
      const price = l.unitPrice != null ? Number(l.unitPrice) : Number(s?.sellingPrice || 0);
      g = r2(Number(l.quantity || 0) * price);
    }
    const d = Number(l.discount) || 0;
    gross += g;
    disc += d;
    if (items && productMatches(coupon, s?.product)) {
      matched = true;
      itemNet += g - d;
    }
  });
  const afterLines = r2(gross - disc);
  const amount = Math.max(0, r2(afterLines - (Number(billDiscount) || 0)));
  // the bill discount is shared over the lines by their amount (as the reports share it)
  const eligible = items ? (afterLines > 0 ? Math.max(0, r2((itemNet * amount) / afterLines)) : 0) : amount;
  return { amount, eligible, matched: items ? matched : true };
};

/** The bill after line and bill discounts (before VAT). */
const billAmount = async (client, storeId, lines, billDiscount) => (await billFigures(client, storeId, lines, billDiscount)).amount;

/** Names of what items coupons are for: Map couponId → "Glory Face Wash, Lux Soap +2 more" ("" for a whole-bill coupon). */
const itemsTexts = async (client, storeId, coupons) => {
  const list = coupons.filter(forItems);
  const out = new Map(coupons.map((c) => [c.id, ""]));
  if (!list.length) return out;
  const ids = (k) => [...new Set(list.flatMap((c) => c[k] || []))];
  const named = async (model, k) => (ids(k).length ? client[model].findMany({ where: { storeId, id: { in: ids(k) } }, select: { id: true, name: true } }) : []);
  const [products, categories, subCategories, brands] = await Promise.all([named("product", "productIds"), named("category", "categoryIds"), named("subCategory", "subCategoryIds"), named("brand", "brandIds")]);
  const nameOf = new Map([...products, ...categories, ...subCategories, ...brands].map((x) => [x.id, x.name]));
  list.forEach((c) => {
    const names = [...(c.productIds || []), ...(c.categoryIds || []), ...(c.subCategoryIds || []), ...(c.brandIds || [])].map((id) => nameOf.get(id)).filter(Boolean);
    out.set(c.id, names.length > 3 ? `${names.slice(0, 3).join(", ")} +${names.length - 3} more` : names.join(", "));
  });
  return out;
};
const itemsText = async (client, storeId, coupon) => (await itemsTexts(client, storeId, [coupon])).get(coupon.id) || "";

/**
 * Check a coupon for a bill. Returns { coupon, discount, amount, eligible, items } or throws a plain message.
 *   lines / billDiscount  the bill, as the POS sends it
 *   customerId            the bill's customer (needed when the coupon has a per-customer limit)
 *   excludeInvoiceId      editing a sale: that sale doesn't count against the limits
 *   keepId                editing a sale that already had this coupon: it stays valid even if it was turned off,
 *                         ended or used up since
 */
const resolveCoupon = async (client, storeId, code, { lines = [], billDiscount = 0, customerId = null, excludeInvoiceId = null, keepId = null } = {}) => {
  const want = normCode(code);
  if (!want) fail("Enter a coupon code");
  const c = await client.coupon.findFirst({ where: { storeId, code: want } });
  if (!c) fail(`Coupon ${want} not found`);
  const kept = !!keepId && c.id === keepId;
  const notThis = excludeInvoiceId ? { id: { not: excludeInvoiceId } } : {};

  if (!kept) {
    if (c.status !== "active") fail(`Coupon ${c.code} is turned off`);
    const d = today();
    if (d < c.startDate) fail(`Coupon ${c.code} starts on ${day(c.startDate)}`);
    if (d > c.endDate) fail(`Coupon ${c.code} ended on ${day(c.endDate)}`);
    if (c.usageLimit) {
      const used = await client.salesInvoice.count({ where: { storeId, couponId: c.id, ...notThis } });
      if (used >= c.usageLimit) fail(`Coupon ${c.code} is used up`);
    }
  }
  const { amount, eligible, matched } = await billFigures(client, storeId, lines, billDiscount, c);
  const items = forItems(c) ? await itemsText(client, storeId, c) : "";
  if (!matched) fail(`Coupon ${c.code} is only for ${items || "some products"}. None of them is on this bill.`);
  if (c.minPurchase && r2(amount) + 0.001 < Number(c.minPurchase)) fail(`Coupon ${c.code} needs a bill of at least Tk ${tk(c.minPurchase)}`);
  if (c.perCustomerLimit) {
    if (!customerId) fail(`Choose the customer to use coupon ${c.code}`);
    const usedBy = await client.salesInvoice.count({ where: { storeId, couponId: c.id, soldToId: customerId, ...notThis } });
    if (usedBy >= c.perCustomerLimit) fail(`This customer already used coupon ${c.code}`);
  }
  const discount = couponDiscount(c, eligible);
  if (!(discount > 0)) fail(`Coupon ${c.code} gives no discount on this bill`);
  return { coupon: c, discount, amount, eligible, items };
};

/**
 * The POS sale hook. No couponCode: {} (the sale is saved exactly as before).
 * With one: { voucherAmount, couponId, couponCode } for createInvoice / updateInvoice.
 * expected (the discount the cashier saw): if the bill changed and the coupon now gives a different amount,
 * the sale is stopped so the total on screen is never different from the one saved.
 */
const couponForSale = async (client, storeId, { couponCode, couponDiscount: expected, lines, billDiscount, customerId, excludeInvoiceId = null, keepId = null }) => {
  if (!normCode(couponCode)) return {};
  const { coupon, discount } = await resolveCoupon(client, storeId, couponCode, { lines, billDiscount, customerId: customerId || null, excludeInvoiceId, keepId });
  if (expected !== undefined && expected !== null && Math.abs(Number(expected) - discount) > 0.001) {
    fail(`Coupon ${coupon.code} now gives Tk ${tk(discount)} off this bill. Check the bill and try again.`);
  }
  return { voucherAmount: discount, couponId: coupon.id, couponCode: coupon.code };
};

module.exports = { normCode, couponLabel, couponDiscount, billFigures, billAmount, itemsTexts, itemsText, resolveCoupon, couponForSale };
