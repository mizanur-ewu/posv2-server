const { prisma } = require("../config/db");
const { fail, stockTransaction } = require("./stock/stockWork");
const { deleteStock } = require("./stock/stockEntry");
const { removeUploads } = require("./uploads");
const { r3 } = require("./helperFunction");

/**
 * Deleting a product. It is only for a product that was never really used: anything that has it (a sale, order,
 * sales out, purchase, damage / return / other adjustment, warranty claim, discount, coupon, IMEI) stops it, because
 * those records, the reports and the supplier due are worked out from it. Such a product is made inactive instead.
 * The "Opening stock" entry made with the product itself goes with it.
 */
const OPENING = "Opening stock";
const REASON_TEXT = {
  sale: "sold in",
  salesOut: "sent out in",
  order: "ordered in",
  purchase: "bought in",
  adjustment: "in stock adjustment",
  warranty: "in warranty claim",
  discount: "in discount",
  coupon: "used by coupon",
  imei: "has IMEI / serial",
  lastVariant: "the only variant; delete the main product instead",
};

const uniq = (list) => [...new Set(list.filter(Boolean))];

/** What stops the delete, and what goes with it. `client`: prisma or a transaction. null when the product isn't there. */
const productDeleteCheck = async (client, storeId, id) => {
  const product = await client.product.findFirst({ where: { id, storeId } });
  if (!product) return null;
  const kids = await client.product.findMany({ where: { storeId, parentId: id } });
  const family = [product, ...kids];
  const ids = family.map((p) => p.id);
  const byProduct = { storeId, productId: { in: ids } };
  const skus = await client.stockSummary.findMany({ where: byProduct, select: { id: true } });
  const skuIds = skus.map((s) => s.id);

  const [lots, sales, outs, orders, adjustments, claims, discounts, coupons, serials, siblings] = await Promise.all([
    client.stockDetails.findMany({ where: byProduct, select: { rootStockId: true, stockId: true, quantity: true } }),
    client.invoiceDetails.findMany({ where: byProduct, select: { salesInvoiceId: true } }),
    client.productIssueDetails.findMany({ where: byProduct, select: { issue: { select: { issueNo: true } } } }),
    client.salesOrderDetails.findMany({ where: byProduct, select: { order: { select: { orderNo: true } } } }),
    client.stockAdjustment.findMany({ where: { storeId, stockSummaryId: { in: skuIds } }, select: { id: true, refNo: true } }),
    client.warrantyClaim.findMany({ where: byProduct, select: { claimNo: true } }),
    client.discount.findMany({ where: byProduct, select: { code: true } }),
    client.coupon.findMany({ where: { storeId, productIds: { hasSome: ids } }, select: { code: true } }),
    client.serialNumber.findMany({ where: byProduct, select: { serial: true, stockId: true } }),
    product.parentId ? client.product.count({ where: { storeId, parentId: product.parentId, id: { not: id } } }) : 1,
  ]);
  const invoiceIds = uniq(sales.map((s) => s.salesInvoiceId));
  const stockIds = uniq(lots.map((l) => l.rootStockId || l.stockId));
  const [invoices, entries, paid] = await Promise.all([
    invoiceIds.length ? client.salesInvoice.findMany({ where: { storeId, id: { in: invoiceIds } }, select: { invoiceNo: true } }) : [],
    stockIds.length ? client.stock.findMany({ where: { storeId, id: { in: stockIds } }, select: { id: true, code: true, supplierId: true, remark: true, details: { select: { productId: true } } } }) : [],
    stockIds.length ? client.supplierPayment.findMany({ where: { storeId, stockId: { in: stockIds } }, select: { stockId: true } }) : [],
  ]);
  // the entry made by "opening stock" on the product form: no supplier, nothing paid, only this product in it
  const isOpening = (e) => !e.supplierId && e.remark === OPENING && !paid.some((p) => p.stockId === e.id) && e.details.every((d) => ids.includes(d.productId));
  const opening = entries.filter(isOpening);

  const reasons = [];
  const add = (kind, refs, count = refs.length) => count > 0 && reasons.push({ kind, count, refs: refs.slice(0, 5) });
  add("sale", uniq(invoices.map((i) => i.invoiceNo)), invoiceIds.length);
  add("salesOut", uniq(outs.map((d) => d.issue?.issueNo)), outs.length ? uniq(outs.map((d) => d.issue?.issueNo)).length || 1 : 0);
  add("order", uniq(orders.map((d) => d.order?.orderNo)), orders.length ? uniq(orders.map((d) => d.order?.orderNo)).length || 1 : 0);
  add("purchase", entries.filter((e) => !isOpening(e)).map((e) => e.code), stockIds.length - opening.length);
  add("adjustment", uniq(adjustments.map((a) => a.refNo)), adjustments.length ? uniq(adjustments.map((a) => a.refNo || a.id)).length : 0);
  add("warranty", uniq(claims.map((c) => c.claimNo)));
  add("discount", uniq(discounts.map((d) => d.code)));
  add("coupon", uniq(coupons.map((c) => c.code)));
  // units of a purchase go with that purchase, which is listed already
  add("imei", serials.filter((s) => !s.stockId || !stockIds.includes(s.stockId)).map((s) => s.serial));
  if (!siblings) reasons.push({ kind: "lastVariant", count: 1, refs: [] });

  const openingQty = r3(lots.filter((l) => opening.some((e) => e.id === (l.rootStockId || l.stockId))).reduce((a, l) => a + Number(l.quantity), 0));
  return {
    canDelete: !reasons.length,
    reasons,
    removes: { variants: kids.length, openingStock: opening.map((e) => e.code), openingQty },
    family,
    openingIds: opening.map((e) => e.id),
  };
};

const reasonText = (r) => `${REASON_TEXT[r.kind]}${r.refs.length ? ` ${r.refs.join(", ")}${r.count > r.refs.length ? ` and ${r.count - r.refs.length} more` : ""}` : ""}`;

/** Check again inside the shop's stock lock (no sale or purchase can slip in between), then delete. */
const deleteProduct = async (ctx, id) => {
  const done = await stockTransaction(ctx, async (work) => {
    const { tx } = work;
    const check = await productDeleteCheck(tx, ctx.storeId, id);
    if (!check) fail("Product not found");
    const [product] = check.family;
    const name = product.variantName ? `${product.name} (${product.variantName})` : product.name;
    if (!check.canDelete) fail(`${name} can't be deleted: ${check.reasons.map(reasonText).join("; ")}`);
    for (const stockId of check.openingIds) await deleteStock(work, stockId);
    const ids = check.family.map((p) => p.id);
    const where = { storeId: ctx.storeId, productId: { in: ids } };
    await tx.serialEvent.deleteMany({ where });
    await tx.stockSummary.deleteMany({ where });
    await tx.product.deleteMany({ where: { storeId: ctx.storeId, parentId: id } });
    await tx.product.delete({ where: { id } });
    return { id, name, code: product.code, images: uniq(check.family.map((p) => p.imagePath)) };
  });
  // the photo file goes last, and only when no other product (e.g. the main product of a variant) shows it
  for (const imagePath of done.images) {
    if (!(await prisma.product.count({ where: { imagePath } }))) await removeUploads(imagePath);
  }
  return { id: done.id, name: done.name, code: done.code };
};

module.exports = { productDeleteCheck, deleteProduct };
