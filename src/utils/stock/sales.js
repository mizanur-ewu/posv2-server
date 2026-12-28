const dayjs = require("dayjs");
const { r2, r3, r6, toDate, ymd, today, pastDay } = require("../helperFunction");
const { fail, lotAvailable, allocate, nextNo } = require("./stockWork");
const { takeSerials, markSold, backInStock, checkUnnamed, logEvents, normSerial } = require("./serials");
const { postAdjustment } = require("./adjustment");
const { CASH } = require("./constants");
const { loadConverter } = require("../units");
const { NO_WARRANTY, usesWarranty, readTerms, termsOfProduct, sameTerms, endOf, lineTerms, lineColumns } = require("../warrantyTerms");

const recalcDue = (inv) => r2(inv.totalAmount - inv.returnedAmount - (inv.totalPaid - inv.refundedAmount));

const checkMethods = async (tx, ids) => {
  const list = [...new Set(ids.filter(Boolean))];
  if (!list.length) return;
  const found = await tx.paymentMethod.count({ where: { id: { in: list } } });
  if (found !== list.length) fail("Select a payment method");
};

/* ------------------------------------------------------------------ */
/* Sales invoice                                                       */
/* ------------------------------------------------------------------ */

/**
 * Create a sales invoice (POS, SR sale or delivery).
 * Every SKU line is allocated to lots FEFO → FIFO before anything changes (all or nothing).
 * One InvoiceDetails row per lot, with the lot's exact purchase price.
 * With issueId the goods come from that sales out's lots (issued → sold).
 *
 * POS (wholeTaka): the total is taken down to whole taka, the paisa counted as discount, so every
 * figure on the bill is a whole number and gross − discount + VAT still equals the total.
 * Payments: { paymentMethodId, amount, reference? } (reference = bKash / card transaction id).
 * Only cash can be more than the bill (the rest is change handed back); other methods are applied
 * first. allowDue = false: the bill must be paid in full.
 *
 * replace: { id, invoiceNo, paidLater } – an edited POS sale is written back into its own invoice (same number,
 * date and seller) instead of a new one; updateInvoice has already put its old goods back. paidLater: due
 * collected after the sale, which stays and counts as paid.
 *
 * Warranty: every line keeps the terms it was sold with. lines[].warranty = { months, days, by, note } is what the seller
 * gave instead of the product's (POS only); absent = the product's, or for an edited sale what the line already had
 * (replace.terms by SKU, replace.unitEnds by IMEI unit). warrantyFixed: this user may not change it.
 */
const createInvoice = async (work, payload) => {
  const { tx, ctx } = work;
  const {
    channel = "pos",
    soldToId = null,
    srId = null,
    deliveryManId = null,
    issueId = null,
    salesOrderId = null,
    lines: rawLines = [],
    billDiscount = 0,
    voucherAmount = 0,
    couponId = null, // POS coupon (src/services/coupon.js): its discount is voucherAmount
    couponCode = null,
    vatPercent = 0,
    payments = [],
    soldDate,
    remark = "",
    viaApp = false,
    fromSettlement = false,
    wholeTaka = false,
    allowDue = true,
    replace = null,
    keep = null, // { invoiceNo, soldById } of the invoice this one replaces (an edited sales return)
    warrantyFixed = false,
  } = payload;
  const paidLater = r2(replace?.paidLater || 0);
  const lines = (Array.isArray(rawLines) ? rawLines : []).filter(Boolean);

  if (!lines.length) fail("Invoice has no lines");
  const issue = issueId ? await work.loadIssue(issueId) : null;
  if (issueId && !issue) fail("Issue not found");
  if (issue && issue.status !== "open") fail("Issue is already settled");
  if (soldToId && !(await tx.customer.findFirst({ where: { ...work.where, id: soldToId }, select: { id: true } }))) {
    fail("Customer not found");
  }
  await checkMethods(tx, payments.filter((p) => Number(p.amount) > 0).map((p) => p.paymentMethodId));
  await work.loadProducts();
  await work.loadSkus(lines.map((l) => l.skuId));
  // lines sold in another standard unit (shop option "unit conversion"): { saleUnitCode, saleQty, salePrice? }
  const conv = lines.some((l) => l.saleUnitCode) ? await loadConverter(tx, ctx.storeId, fail) : null;

  const store = await tx.store.findUnique({ where: { id: ctx.storeId }, select: { useWarranty: true, useSerials: true } });
  const withWarranty = usesWarranty(store);
  const when = soldDate ? dayjs(soldDate) : dayjs();
  /** The warranty a line is sold with: { terms, until, changed, asBefore } (asBefore: an edited sale's line, not touched). */
  const warrantyOf = (ln, sku) => {
    const product = work.product(sku.productId);
    const usual = withWarranty ? termsOfProduct(product) : { ...NO_WARRANTY };
    const had = replace?.terms?.get(sku.id) || null;
    const base = had || { ...usual, changed: false };
    const given = channel === "pos" && ln.warranty && (withWarranty || had) ? readTerms(ln.warranty) : null;
    if (!given || sameTerms(given, base)) return { terms: base, until: had ? had.until : endOf(when, base), changed: !!base.changed, asBefore: !!had };
    if (warrantyFixed) fail(`${work.pName(sku.productId)}: only an Admin can change the warranty in this shop`);
    return { terms: given, until: endOf(when, given), changed: !sameTerms(given, usual), asBefore: false };
  };

  // 1) allocate every SKU line before touching anything
  const pending = new Map();
  const plan = lines.map((raw) => {
    const sku = work.sku(raw.skuId);
    if (!sku) fail("SKU not found");
    let ln = raw;
    let su = null; // the sale unit: what the customer saw (500 gram × 72/kg); the stock moves in the product's unit
    if (raw.saleUnitCode) {
      const label = work.pName(sku.productId);
      // an edited sale keeps the units it was sold in, even if the shop turned unit conversion off since
      const u = conv.of(work.product(sku.productId), raw.saleUnitCode, label, !!replace?.keptUnits?.has(`${sku.id}|${raw.saleUnitCode}`));
      const saleQty = r3(raw.saleQty);
      if (!(saleQty > 0)) fail(`${label}: quantity must be greater than 0`);
      const salePrice = r6(raw.salePrice ?? sku.sellingPrice * u.factor);
      if (!(salePrice >= 0)) fail("Price can't be negative");
      const quantity = r3(saleQty * u.factor);
      if (!(quantity > 0)) fail(`${label}: quantity is too small`);
      su = { ...u, saleQty, salePrice, gross: r2(saleQty * salePrice) };
      ln = { ...raw, quantity, unitPrice: r2(salePrice / u.factor) };
    }
    if (!(r3(ln.quantity) > 0)) fail(`${work.pName(sku.productId)}: quantity must be greater than 0`);
    if (ln.unitPrice !== undefined && ln.unitPrice !== null && !(Number(ln.unitPrice) >= 0)) fail("Price can't be negative");
    let picks;
    if (issue) {
      const dets = issue.details.filter((d) => d.stockSummaryId === sku.id);
      picks = allocate(
        dets.map((d) => ({ ...work.lot(d.stockDetailsId), _det: d })),
        ln.quantity,
        (l) => r3(l._det.issuedQuantity - l._det.soldQuantity - l._det.returnedQuantity - l._det.shortQuantity - (pending.get(l._det.id) || 0)),
      );
      if (picks) picks.forEach((p) => pending.set(p.lot._det.id, r3((pending.get(p.lot._det.id) || 0) + p.q)));
    } else {
      const lots = work.skuLots(sku.id).filter((l) => l.status === "active");
      picks = allocate(lots, ln.quantity, (l) => r3(lotAvailable(l) - (pending.get(l.id) || 0)));
      if (picks) picks.forEach((p) => pending.set(p.lot.id, r3((pending.get(p.lot.id) || 0) + p.q)));
    }
    if (!picks) fail(`Not enough stock for ${work.pName(sku.productId)} @ ${sku.sellingPrice}`);
    return { ln, sku, picks, su, warranty: warrantyOf(ln, sku) };
  });

  // IMEI / serial products: the units sold may be named on the line (IMEI is optional); units without one
  // must be units that have no IMEI in the register
  const serialRows = [];
  const unnamed = new Map();
  for (const { ln, sku, warranty } of plan) {
    const product = work.product(sku.productId);
    if (!product?.trackSerial) continue;
    if (issue) fail(`${work.pName(product.id)} has IMEI / serial numbers: sell it from POS, not through a sales out`);
    const rows = await takeSerials(tx, ctx, { product: { ...product, name: work.pName(product.id) }, serials: ln.serials, quantity: ln.quantity });
    const twice = rows.find((r) => serialRows.some((s) => s.rows.some((x) => x.id === r.id)));
    if (twice) fail(`IMEI / serial ${twice.serial} is on two lines of this bill`);
    if (rows.length) serialRows.push({ rows, warranty });
    unnamed.set(product.id, (unnamed.get(product.id) || 0) + Number(ln.quantity) - rows.length);
  }
  for (const [productId, n] of unnamed) await checkUnnamed(work, productId, n);

  // 2) build invoice lines and move the stock
  const details = [];
  let subtotal = 0;
  let lineDiscounts = 0;
  plan.forEach(({ ln, sku, picks, su, warranty }) => {
    const unitPrice = r2(ln.unitPrice ?? sku.sellingPrice);
    const lineQty = r3(ln.quantity);
    // the line's amount (in the unit it was sold in), shared over its lots by quantity: the last lot takes the rest,
    // so the lots always add up to the line the customer saw
    const lineGross = su?.gross ?? r2(lineQty * unitPrice);
    const lineDiscount = r2(ln.discount || 0);
    if (!(lineDiscount >= 0)) fail("Discount can't be negative");
    if (lineDiscount > lineGross + 0.005) fail(`${work.pName(sku.productId)}: the discount can't be more than the price`);
    let discLeft = lineDiscount;
    let grossLeft = lineGross;
    let saleQtyLeft = su?.saleQty ?? 0;
    picks.forEach((p, idx) => {
      const lot = work.lot(p.lot.id);
      const last = idx === picks.length - 1;
      const share = last ? discLeft : Math.min(discLeft, r2((lineDiscount * p.q) / lineQty));
      discLeft = r2(discLeft - share);
      const gross = last ? grossLeft : Math.min(grossLeft, r2((lineGross * p.q) / lineQty));
      grossLeft = r2(grossLeft - gross);
      let saleFields = {};
      if (su) {
        const saleQty = last ? saleQtyLeft : r3((su.saleQty * p.q) / lineQty);
        saleQtyLeft = r3(saleQtyLeft - saleQty);
        saleFields = { saleUnitCode: su.code, saleUnitName: su.name, saleFactor: su.factor, saleQty, salePrice: su.salePrice };
      }
      details.push({
        ...saleFields,
        ...work.tenant,
        stockDetailsId: lot.id,
        stockSummaryId: sku.id,
        productId: sku.productId,
        salesQuantity: p.q,
        unitPrice,
        purchasePrice: lot.purchasePrice,
        discountAmount: share,
        total: r2(gross - share),
        returnedQuantity: 0,
        ...lineColumns(warranty.terms, warranty.until, warranty.changed),
      });
      subtotal += gross;
      lineDiscounts += share;
      if (issue) {
        p.lot._det.soldQuantity = r3(p.lot._det.soldQuantity + p.q);
        lot.issuedQuantity = r3(lot.issuedQuantity - p.q);
      }
      lot.soldQuantity = r3(lot.soldQuantity + p.q);
    });
    work.recalc(sku.id);
  });

  const inv = {
    subtotal: r2(subtotal),
    vatPercent: Number(vatPercent) || 0,
    voucherAmount: r2(voucherAmount),
    couponId: couponId || null,
    couponCode: couponCode || null,
    returnedAmount: 0,
    refundedAmount: 0,
  };
  inv.totalDiscount = r2(lineDiscounts + Number(billDiscount || 0) + Number(voucherAmount || 0));
  // discounts can take the bill down to 0, never below: more would be saved as a discount that was never given
  if (!(Number(billDiscount || 0) >= 0)) fail("Discount can't be negative");
  if (inv.totalDiscount > inv.subtotal + 0.005) fail("Discount can't be more than the bill");
  if (!(inv.vatPercent >= 0 && inv.vatPercent <= 100)) fail("VAT must be between 0 and 100%");
  const taxable = Math.max(0, inv.subtotal - inv.totalDiscount);
  inv.vatAmount = r2((taxable * inv.vatPercent) / 100);
  inv.totalAmount = r2(taxable + inv.vatAmount);
  inv.roundOff = 0;
  if (wholeTaka) {
    const whole = Math.floor(inv.totalAmount + 0.000001);
    // the paisa dropped stay in totalDiscount (the totals add up) and are kept apart in roundOff: not a discount given
    inv.roundOff = r2(inv.totalAmount - whole);
    inv.totalDiscount = r2(inv.totalDiscount + inv.roundOff);
    inv.totalAmount = whole;
  }

  if (payments.some((p) => Number(p.amount) < 0)) fail("Payment can't be negative");
  const given = payments.map((p) => ({ ...p, amount: r2(Number(p.amount) || 0) })).filter((p) => p.amount > 0);
  const paidTotal = r2(given.reduce((a, p) => a + p.amount, 0));
  const nonCash = r2(given.filter((p) => p.paymentMethodId !== CASH).reduce((a, p) => a + p.amount, 0));
  if (paidLater > inv.totalAmount + 0.001) fail(`Due of ${paidLater} was already collected on this sale, more than the new total ${inv.totalAmount}`);
  // what is still to pay at the sale (an edited sale: less what was collected later)
  const billNow = r2(inv.totalAmount - paidLater);
  if (nonCash > billNow + 0.001) fail("Only cash can be more than the bill. Lower the bKash / card amount.");
  if (paidTotal + 0.001 < billNow) {
    // a due needs someone who owes it: without a customer it would be counted nowhere
    if (!soldToId) fail(channel === "pos" ? "Walk-in customer must pay the full amount" : "A sale with no retailer must be paid in full. Put the due on a retailer memo.");
    if (!allowDue) fail("This shop doesn't sell on due. Take the full amount.");
  }

  // other methods first, cash last: what is over the bill is cash handed back as change
  let toApply = Math.min(paidTotal, billNow);
  const paymentRows = [];
  [...given.filter((p) => p.paymentMethodId !== CASH), ...given.filter((p) => p.paymentMethodId === CASH)].forEach((p) => {
    const amt = r2(Math.min(p.amount, toApply));
    toApply = r2(toApply - amt);
    if (amt > 0) {
      paymentRows.push({
        ...work.tenant,
        customerId: soldToId,
        issueId,
        amount: amt,
        paymentMethodId: p.paymentMethodId,
        date: toDate(when),
        remark: p.reference ? String(p.reference).trim().slice(0, 60) || null : null,
        // an edited sale's money stays in the drawer of the person who sold it (as its date and number do)
        createdById: replace?.soldById || ctx.userId,
      });
    }
  });
  inv.totalPaid = r2(paymentRows.reduce((a, p) => a + p.amount, 0) + paidLater);
  inv.changeReturned = r2(Math.max(0, paidTotal - billNow));
  inv.totalDue = recalcDue(inv);

  // units that stay on an edited sale keep their own end date, unless the seller changed the line's warranty
  const unitEnd = (warranty) => (row) => (warranty.asBefore && replace?.unitEnds?.has(row.id) ? replace.unitEnds.get(row.id) : warranty.until);

  if (replace) {
    const updated = await tx.salesInvoice.update({
      where: { id: replace.id },
      data: {
        ...inv,
        soldToId,
        remark: remark || "",
        details: { create: details },
        payments: { create: paymentRows },
      },
      include: { details: { orderBy: { line: "asc" } }, payments: { orderBy: { line: "asc" } } },
    });
    for (const { rows, warranty } of serialRows) {
      await markSold(tx, rows, { invoiceId: updated.id, customerId: soldToId, soldAt: when, warrantyUntil: unitEnd(warranty) });
    }
    await logUnnamed(tx, ctx, unnamed, updated, dayjs(), " (sale edited)");
    return updated;
  }

  const created = await tx.salesInvoice.create({
    data: {
      ...work.tenant,
      ...inv,
      invoiceNo: keep?.invoiceNo || (await nextNo(tx, ctx, "SI")),
      channel,
      soldById: keep?.soldById || ctx.userId,
      soldToId,
      srId,
      deliveryManId,
      issueId,
      salesOrderId,
      soldDate: when.toISOString(),
      remark: remark || "",
      viaApp,
      fromSettlement,
      details: { create: details },
      payments: { create: paymentRows },
    },
    include: { details: { orderBy: { line: "asc" } }, payments: { orderBy: { line: "asc" } } },
  });
  for (const { rows, warranty } of serialRows) {
    await markSold(tx, rows, { invoiceId: created.id, customerId: soldToId, soldAt: when, warrantyUntil: warranty.until });
  }
  await logEvents(tx, ctx, serialRows.flatMap(({ rows }) => rows.map((r) => ({ serialId: r.id, productId: r.productId, type: "sold", refNo: created.invoiceNo, invoiceId: created.id, at: when }))));
  await logUnnamed(tx, ctx, unnamed, created, when);
  return created;
};

/** IMEI products sold without naming an IMEI (old units that have none): one log row per product, kept for checking. */
const logUnnamed = (tx, ctx, unnamed, invoice, when, note = "") =>
  logEvents(
    tx,
    ctx,
    [...unnamed].filter(([, n]) => n > 0).map(([productId, n]) => ({ productId, type: "sold_without_imei", refNo: invoice.invoiceNo, invoiceId: invoice.id, note: `${n} unit(s) sold without IMEI (old stock)${note}`, at: when })),
  );

/** Claims that hold their sale: still open, or the customer got another unit. */
const HOLDING_CLAIMS = ["received", "at_service", "ready", "replaced"];
const OPEN_CLAIMS = ["received", "at_service", "ready"];

/**
 * Why warranty work holds a sale (it can't be edited or deleted), or null: an IMEI unit was replaced under warranty, or
 * a unit (with or without IMEI) has an open / replaced warranty claim. Undoing the sale would undo that work too.
 */
const warrantyLock = async (client, where, invoiceId) => {
  const noImei = await client.warrantyClaim.findFirst({ where: { ...where, invoiceId, serialId: null, productId: { not: null }, status: { in: HOLDING_CLAIMS } }, select: { claimNo: true, productName: true } });
  if (noImei) return `${noImei.productName} has warranty claim ${noImei.claimNo}`;
  const units = await client.serialNumber.findMany({ where: { ...where, invoiceId }, select: { id: true, serial: true, replacedFromId: true, replacedById: true } });
  if (!units.length) return null;
  // the unit given for a faulty one holds the sale of that faulty unit, not a later sale of its own
  // (it came back in good condition and was sold again)
  const hit = units.find((u) => u.replacedById || (u.replacedFromId && units.some((x) => x.id === u.replacedFromId)));
  if (hit) return `IMEI ${hit.serial} was replaced under warranty`;
  const claim = await client.warrantyClaim.findFirst({
    where: { ...where, serialId: { in: units.map((u) => u.id) }, status: { in: HOLDING_CLAIMS } },
    select: { claimNo: true, serial: true },
  });
  return claim ? `IMEI ${claim.serial} has warranty claim ${claim.claimNo}` : null;
};

/** Due paid after the sale. `collectionId` groups the invoices one due collection paid off. */
const receivePayment = async (tx, ctx, invoiceId, { amount, paymentMethodId, date, remark, collectionId }) => {
  const inv = await tx.salesInvoice.findFirst({ where: { storeId: ctx.storeId, id: invoiceId } });
  if (!inv) fail("Invoice not found");
  const amt = r2(Number(amount) || 0);
  if (!(amt > 0)) fail("Enter an amount");
  if (amt > inv.totalDue + 0.001) fail("Amount is more than due");
  const day = pastDay(date, { min: inv.soldDate, minText: `The date can't be before the sale (${inv.invoiceNo})` });
  await checkMethods(tx, [paymentMethodId || "x"]);
  await tx.customerPayment.create({
    data: {
      storeId: ctx.storeId,
      companyId: ctx.companyId,
      customerId: inv.soldToId,
      salesInvoiceId: inv.id,
      issueId: null,
      amount: amt,
      paymentMethodId,
      date: toDate(day),
      createdById: ctx.userId,
      dueCollection: true,
      collectionId: collectionId || null,
      remark: remark || null,
    },
  });
  const totalPaid = r2(inv.totalPaid + amt);
  return tx.salesInvoice.update({
    where: { id: inv.id },
    data: { totalPaid, totalDue: recalcDue({ ...inv, totalPaid }) },
  });
};

/** Why an invoice can't be deleted, or null. SR sale / delivery invoices belong to a sales out. */
const invoiceDeleteBlockReason = (inv, { issueNo, orderNo } = {}) => {
  if (inv.issueId) return `Part of a Sales Out${issueNo ? ` (${issueNo})` : ""}. Change it from its Sales Return instead.`;
  if (inv.salesOrderId) return `Delivery of a sales order${orderNo ? ` (${orderNo})` : ""}. Change it from the order instead.`;
  if (inv.channel !== "pos") return "Only POS sales can be deleted";
  return null;
};

/** Why a sale can't be edited, or null: as for deleting, and not once goods came back from it. */
const invoiceEditBlockReason = (inv, { issueNo, orderNo, returns = 0 } = {}) => {
  const r = invoiceDeleteBlockReason(inv, { issueNo, orderNo });
  if (r) return r.replace("can be deleted", "can be edited");
  if (returns > 0 || inv.returnedAmount > 0) return "Goods were returned from this sale, so it can't be edited. Make another return or a new sale instead.";
  return null;
};

/**
 * Edit a POS sale: its goods go back to their lots (and IMEIs back in stock), then the new lines are sold
 * into the same invoice – same number, date and seller – with the same checks as a new sale. Payments taken
 * at the sale are replaced by the new ones; due collected later stays (its customer can't change then).
 * payload: as createInvoice for POS (soldToId, lines, billDiscount, vatPercent, payments).
 */
const updateInvoice = async (work, invoiceId, payload) => {
  const { tx } = work;
  const inv = await tx.salesInvoice.findFirst({ where: { ...work.where, id: invoiceId }, include: { details: true, payments: true } });
  if (!inv) fail("Invoice not found");
  const returns = await tx.salesReturn.count({ where: { ...work.where, invoiceId } });
  const reason = invoiceEditBlockReason(inv, { returns });
  if (reason) fail(`${inv.invoiceNo}: ${reason}`);
  const lock = await warrantyLock(tx, work.where, invoiceId);
  if (lock) fail(`${inv.invoiceNo}: ${lock}, so this sale can't be edited. Make a customer return instead.`);
  const later = inv.payments.filter((p) => p.dueCollection);
  const paidLater = r2(later.reduce((a, p) => a + p.amount, 0));
  if (later.length && (payload.soldToId || null) !== (inv.soldToId || null)) {
    fail(`Due was collected on ${inv.invoiceNo} after the sale, so its customer can't change`);
  }

  // 1) the old goods go back to the same lots, its IMEIs back in stock
  await work.loadLots(inv.details.map((d) => d.stockDetailsId));
  inv.details.forEach((d) => {
    const lot = work.lot(d.stockDetailsId);
    if (lot) lot.soldQuantity = r3(Math.max(0, lot.soldQuantity - d.salesQuantity));
    work.recalc(d.stockSummaryId);
  });
  const before = await tx.serialNumber.findMany({ where: { ...work.where, invoiceId, status: "sold" }, select: { id: true, productId: true, warrantyUntil: true } });
  // the warranty the sale was made with stays on it (by SKU: a bill has one line per SKU), whatever the product says now
  await work.loadProducts();
  const terms = new Map();
  inv.details.forEach((d) => {
    if (terms.has(d.stockSummaryId)) return;
    terms.set(d.stockSummaryId, lineTerms(d, work.product(d.productId), inv.soldDate, before.find((u) => u.productId === d.productId) || null));
  });
  await backInStock(tx, { ...work.where, invoiceId, status: "sold" });
  await tx.invoiceDetails.deleteMany({ where: { salesInvoiceId: inv.id } });
  await tx.customerPayment.deleteMany({ where: { salesInvoiceId: inv.id, dueCollection: false } });

  // 2) the new lines, sold into the same invoice
  const saved = await createInvoice(work, {
    ...payload,
    channel: "pos",
    wholeTaka: true,
    soldDate: inv.soldDate,
    remark: inv.remark,
    replace: { id: inv.id, invoiceNo: inv.invoiceNo, soldById: inv.soldById, paidLater, keptUnits: new Set(inv.details.filter((d) => d.saleUnitCode).map((d) => `${d.stockSummaryId}|${d.saleUnitCode}`)), terms, unitEnds: new Map(before.map((u) => [u.id, u.warrantyUntil || null])) },
  });
  // history: units taken off the sale are back in stock, units added are sold
  const after = await tx.serialNumber.findMany({ where: { ...work.where, invoiceId, status: "sold" }, select: { id: true, productId: true } });
  const had = new Set(before.map((r) => r.id));
  const has = new Set(after.map((r) => r.id));
  await logEvents(tx, work.ctx, [
    ...before.filter((r) => !has.has(r.id)).map((r) => ({ serialId: r.id, productId: r.productId, type: "back_in_stock", refNo: inv.invoiceNo, note: "Taken off the sale when it was edited" })),
    ...after.filter((r) => !had.has(r.id)).map((r) => ({ serialId: r.id, productId: r.productId, type: "sold", refNo: inv.invoiceNo, invoiceId, note: "Added when the sale was edited" })),
  ]);
  return saved;
};

/**
 * Delete a POS sale for good. What is still sold goes back to the same lots; its payments and
 * customer returns go with it.
 */
const deleteInvoice = async (work, invoiceId) => {
  const { tx } = work;
  const inv = await tx.salesInvoice.findFirst({ where: { ...work.where, id: invoiceId }, include: { details: true } });
  if (!inv) fail("Invoice not found");
  const reason = invoiceDeleteBlockReason(inv);
  if (reason) fail(`${inv.invoiceNo}: ${reason}`);
  const lock = await warrantyLock(tx, work.where, invoiceId);
  if (lock) fail(`${inv.invoiceNo}: ${lock}, so this sale can't be deleted. Make a customer return instead.`);
  await work.loadLots(inv.details.map((d) => d.stockDetailsId));
  inv.details.forEach((d) => {
    const lot = work.lot(d.stockDetailsId);
    // returned qty is already back in the lot
    if (lot) lot.soldQuantity = r3(Math.max(0, lot.soldQuantity - (d.salesQuantity - d.returnedQuantity)));
    work.recalc(d.stockSummaryId);
  });
  const returns = await tx.salesReturn.count({ where: { ...work.where, invoiceId } });
  const back = await tx.serialNumber.findMany({ where: { ...work.where, invoiceId, status: "sold" }, select: { id: true, productId: true } });
  await backInStock(tx, { ...work.where, invoiceId, status: "sold" });
  await logEvents(tx, work.ctx, back.map((r) => ({ serialId: r.id, productId: r.productId, type: "back_in_stock", refNo: inv.invoiceNo, note: "Sale deleted" })));
  await tx.salesInvoice.delete({ where: { id: invoiceId } }); // details, payments and returns cascade
  return { id: inv.id, invoiceNo: inv.invoiceNo, returns };
};

/* ------------------------------------------------------------------ */
/* Customer return                                                     */
/* ------------------------------------------------------------------ */

/** The product an IMEI unit stands for on its invoice: a warranty replacement stands in for the unit it replaced. */
const lineProductOf = async (client, where, unit) => {
  let u = unit;
  for (let i = 0; i < 10 && u.replacedFromId; i += 1) {
    const prev = await client.serialNumber.findFirst({ where: { ...where, id: u.replacedFromId }, select: { id: true, productId: true, replacedFromId: true } });
    if (!prev) break;
    u = prev;
  }
  return u.productId;
};

/** A unit with an open or replaced warranty claim comes back as defective unless the user says it is good. */
const hasWarrantyIssue = async (client, where, serialId) =>
  !!(await client.warrantyClaim.findFirst({ where: { ...where, serialId, status: { in: HOLDING_CLAIMS } }, select: { id: true } }));

/**
 * Units of a product the customer still has from a sale that have no IMEI: sold − returned, less the units that are
 * in the IMEI register. Claims on a product without IMEI are counted against these.
 */
const unitsWithoutImei = async (client, where, { invoiceId, productId }) => {
  const lines = await client.invoiceDetails.findMany({ where: { ...where, salesInvoiceId: invoiceId, productId }, select: { salesQuantity: true, returnedQuantity: true } });
  const left = lines.reduce((a, d) => a + d.salesQuantity - d.returnedQuantity, 0);
  const units = await client.serialNumber.findMany({ where: { ...where, invoiceId, status: "sold" }, select: { id: true, productId: true, replacedFromId: true } });
  let named = 0;
  for (const u of units) if ((await lineProductOf(client, where, u)) === productId) named += 1;
  return Math.max(0, Math.ceil(r3(left - named) - 0.0005));
};

/**
 * A return is made against invoice lines. Stock goes back to the SAME lot. The amount is
 * adjusted against the invoice due first, the rest is refunded.
 * IMEI products: lines[].serials = ["IMEI", …] or [{ serial, condition: "good" | "defective" }]. Good: the unit is
 * back in stock to sell again. Defective: not sellable and not counted in stock (its cost is a "defective" loss
 * until it goes back to the supplier). No condition: defective when the unit has an open or replaced claim.
 */
const createReturn = async (work, { invoiceId, lines = [], paymentMethodId, reason }) => {
  const { tx, ctx } = work;
  const inv = await tx.salesInvoice.findFirst({ where: { ...work.where, id: invoiceId }, include: { details: true } });
  if (!inv) fail("Invoice not found");
  const valid = (Array.isArray(lines) ? lines : []).filter((l) => Number(l?.quantity) > 0);
  if (!valid.length) fail("Enter return quantity for at least one line");
  if (paymentMethodId) await checkMethods(tx, [paymentMethodId]);
  await work.loadLots(inv.details.map((d) => d.stockDetailsId));
  await work.loadProducts();
  const returnedUnits = []; // { row, condition, detail }

  const rows = [];
  let total = 0;
  // the invoice total spread over its lines: bill discount / voucher taken off, VAT added
  const lineSum = inv.details.reduce((a, d) => a + d.total, 0);
  // late fees paid on an installment sale are not part of the goods, so they are not given back
  const plan = await tx.installmentPlan.findUnique({ where: { salesInvoiceId: inv.id }, select: { fees: { where: { status: "paid" }, select: { amount: true } } } });
  const bill = r2(inv.totalAmount - (plan?.fees || []).reduce((a, f) => a + f.amount, 0));
  const payFactor = lineSum > 0 ? bill / lineSum : 0;
  for (const l of valid) {
    const d = inv.details.find((x) => x.id === l.invoiceDetailsId);
    if (!d) fail("Invoice line not found");
    const q = r3(l.quantity);
    const left = r3(d.salesQuantity - d.returnedQuantity);
    if (q > left + 0.0005) fail("Return qty is more than sold qty");
    const product = work.product(d.productId);
    if (product?.trackSerial) {
      // the units that came back without an IMEI must have been sold without one (old stock)
      const given = (Array.isArray(l.serials) ? l.serials : [])
        .map((x) => (x && typeof x === "object" ? { serial: normSerial(x.serial), condition: x.condition || null } : { serial: normSerial(x), condition: null }))
        .filter((x) => x.serial);
      const list = given.map((x) => x.serial);
      if (new Set(list).size !== list.length) fail(`${work.pName(d.productId)}: an IMEI / serial is entered twice`);
      if (list.length > q) fail(`${work.pName(d.productId)}: ${list.length} IMEI / serial number(s) for ${q} unit(s)`);
      const rows = list.length ? await tx.serialNumber.findMany({ where: { ...work.where, invoiceId: inv.id, status: "sold", serial: { in: list } } }) : [];
      for (const x of given) {
        const r = rows.find((y) => y.serial === x.serial);
        if (!r || (await lineProductOf(tx, work.where, r)) !== d.productId) fail(`${work.pName(d.productId)}: IMEI / serial ${x.serial} was not sold on this invoice`);
        if (returnedUnits.some((u) => u.row.id === r.id)) fail(`IMEI / serial ${x.serial} is returned twice`);
        if (x.condition && !["good", "defective"].includes(x.condition)) fail("Choose Good or Defective for each IMEI");
        const condition = x.condition || ((await hasWarrantyIssue(tx, work.where, r.id)) ? "defective" : "good");
        if (condition === "good" && r.productId !== d.productId) fail(`IMEI ${r.serial} replaced a unit of another product, so it can only come back as Defective`);
        returnedUnits.push({ row: r, condition, detail: d });
      }
      if (list.length < q) {
        const soldLeft = inv.details.filter((x) => x.productId === d.productId).reduce((a, x) => a + x.salesQuantity - x.returnedQuantity, 0);
        // the units with an IMEI the customer still has for this product: a replacement of another product counts for the
        // unit it replaced, and the units already named on another line of this return are taken off (like soldLeft)
        const held = await tx.serialNumber.findMany({ where: { ...work.where, invoiceId: inv.id, status: "sold" }, select: { id: true, productId: true, replacedFromId: true } });
        let named = 0;
        for (const u of held) {
          if (returnedUnits.some((x) => x.row.id === u.id && x.detail.id !== d.id)) continue;
          if ((await lineProductOf(tx, work.where, u)) === d.productId) named += 1;
        }
        const free = Math.max(0, Math.round(soldLeft - named));
        if (q - list.length > free) fail(`${work.pName(d.productId)}: choose the IMEI / serial number(s) that came back`);
      }
    }
    const amount = r2((d.total / d.salesQuantity) * q * payFactor);
    const lot = work.lot(d.stockDetailsId);
    lot.soldQuantity = r3(lot.soldQuantity - q); // back to the same lot
    d.returnedQuantity = r3(d.returnedQuantity + q);
    await tx.invoiceDetails.update({ where: { id: d.id }, data: { returnedQuantity: d.returnedQuantity } });
    work.recalc(d.stockSummaryId);
    rows.push({
      ...work.tenant,
      invoiceDetailsId: d.id,
      stockDetailsId: d.stockDetailsId,
      stockSummaryId: d.stockSummaryId,
      productId: d.productId,
      returnQuantity: q,
      amount,
    });
    total += amount;
  }

  const returnNo = await nextNo(tx, ctx, "SR");
  if (returnedUnits.length) {
    // the sale stays in each unit's history (sales from before the history was kept get their row now)
    const ids = returnedUnits.map((u) => u.row.id);
    const logged = await tx.serialEvent.findMany({ where: { ...work.where, serialId: { in: ids }, invoiceId: inv.id, type: "sold" }, select: { serialId: true } });
    const has = new Set(logged.map((e) => e.serialId));
    const events = returnedUnits
      .filter((u) => !has.has(u.row.id))
      .map((u) => ({ serialId: u.row.id, productId: u.row.productId, type: "sold", refNo: inv.invoiceNo, invoiceId: inv.id, at: u.row.soldAt || inv.soldDate }));
    for (const u of returnedUnits) {
      if (u.condition === "good") {
        await backInStock(tx, { id: u.row.id });
        events.push({ serialId: u.row.id, productId: u.row.productId, type: "returned_good", refNo: returnNo, invoiceId: inv.id, note: "Back in stock" });
      } else {
        // back to its lot with the rest of the return, then out again as a defective loss (one ref per unit)
        const lot = work.lot(u.detail.stockDetailsId);
        const refNo = await nextNo(tx, ctx, "AD");
        await postAdjustment(work, { lot, type: "defective", quantity: 1, reason: `IMEI ${u.row.serial} returned defective (${returnNo}, ${inv.invoiceNo})`, date: today(), refNo });
        work.recalc(lot.stockSummaryId);
        await tx.serialNumber.update({
          where: { id: u.row.id },
          data: { status: "defective", invoiceId: null, customerId: null, soldAt: null, warrantyUntil: null, adjustmentRef: refNo },
        });
        events.push({ serialId: u.row.id, productId: u.row.productId, type: "returned_defective", refNo: returnNo, invoiceId: inv.id, note: `Defective, not sellable (${refNo})` });
      }
    }
    // a claim still open on a unit that came back is over: the customer got the money, not the repair
    const open = await tx.warrantyClaim.findMany({ where: { ...work.where, serialId: { in: ids }, status: { in: OPEN_CLAIMS } } });
    for (const c of open) {
      await tx.warrantyClaim.update({
        where: { id: c.id },
        data: { status: "rejected", deliveredDate: toDate(today()), note: [c.note, `Closed: the sale was returned (${returnNo})`].filter(Boolean).join(" · ").slice(0, 1000) },
      });
      events.push({ serialId: c.serialId, productId: c.productId, type: "claim_status", refNo: c.claimNo, claimId: c.id, note: "rejected" });
    }
    await logEvents(tx, ctx, events);
  }

  // products without IMEI: a claim still open on more units than the customer has left is over too (the last ones first)
  for (const productId of new Set(rows.map((r) => r.productId))) {
    const open = await tx.warrantyClaim.findMany({ where: { ...work.where, invoiceId: inv.id, productId, serialId: null, status: { in: OPEN_CLAIMS } }, orderBy: { createdAt: "desc" } });
    if (!open.length) continue;
    const held = await unitsWithoutImei(tx, work.where, { invoiceId: inv.id, productId });
    for (const c of open.slice(0, Math.max(0, open.length - held))) {
      await tx.warrantyClaim.update({
        where: { id: c.id },
        data: { status: "rejected", deliveredDate: toDate(today()), note: [c.note, `Closed: the sale was returned (${returnNo})`].filter(Boolean).join(" · ").slice(0, 1000) },
      });
    }
  }

  // never more than what is left of the invoice; when the last unit comes back, all that is left of it
  // (each line is rounded, so the lines can add up to a paisa more or less)
  const leftOfInvoice = Math.max(0, r2(bill - inv.returnedAmount));
  const allBack = inv.details.every((d) => d.salesQuantity - d.returnedQuantity <= 0.0005);
  const totalAmount = allBack && Math.abs(leftOfInvoice - total) < 1 ? leftOfInvoice : r2(Math.min(total, leftOfInvoice));
  const lastRow = rows[rows.length - 1];
  lastRow.amount = Math.max(0, r2(lastRow.amount + totalAmount - rows.reduce((a, r) => a + r.amount, 0)));
  const dueBefore = Math.max(0, inv.totalDue);
  const dueAdjusted = r2(Math.min(dueBefore, totalAmount));
  const refundAmount = r2(totalAmount - dueAdjusted);
  const returnedAmount = r2(inv.returnedAmount + totalAmount);
  const refundedAmount = r2(inv.refundedAmount + refundAmount);
  await tx.salesInvoice.update({
    where: { id: inv.id },
    data: { returnedAmount, refundedAmount, totalDue: recalcDue({ ...inv, returnedAmount, refundedAmount }) },
  });

  return tx.salesReturn.create({
    data: {
      ...work.tenant,
      returnNo,
      invoiceId,
      customerId: inv.soldToId,
      totalAmount,
      dueAdjusted,
      refundAmount,
      paymentMethodId: paymentMethodId || null,
      reason: reason || "",
      returnDate: new Date().toISOString(),
      createdById: ctx.userId,
      details: { create: rows },
    },
    include: { details: true },
  });
};

module.exports = {
  OPEN_CLAIMS,
  unitsWithoutImei,
  warrantyLock,
  updateInvoice,
  invoiceEditBlockReason,
  recalcDue,
  createInvoice,
  receivePayment,
  invoiceDeleteBlockReason,
  deleteInvoice,
  createReturn,
  ymd,
};
