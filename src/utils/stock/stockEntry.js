const dayjs = require("dayjs");
const { r2, r3, r6, toDate, today, pastDay, indexBy } = require("../helperFunction");
const { ADJUSTMENT_TYPES } = require("./constants");
const { loadConverter } = require("../units");
const { fail, lotAvailable, nextNo } = require("./stockWork");
const { addSerials, backInStock } = require("./serials");
const apiError = require("../apiError");

/* ------------------------------------------------------------------ */
/* helpers on the lots of one entry                                    */
/* ------------------------------------------------------------------ */

/** Quantity moved out of a lot by repricing / discount splits (to show the original received qty). */
const splitOutQty = (lot, entryLots) =>
  r3(
    entryLots
      .filter((l) => l.sourceStockDetailsId === lot.id)
      .reduce((a, l) => a + l.quantity + splitOutQty(l, entryLots), 0),
  );

/**
 * Lowest received qty an edited lot can have: what has already gone out of it, so its available
 * stays ≥ 0. A count gain (negative adjustQuantity) is stock that came in and lowers it.
 */
const lotMinQty = (lot, entryLots) =>
  r3(Math.max(0, splitOutQty(lot, entryLots) + lot.soldQuantity + lot.issuedQuantity + lot.adjustQuantity));

/**
 * What a line of an entry cost: received quantity × purchase price. Bought in another unit (100 gross at 1,000), the
 * lot's price per piece is rounded (6.944444), so the amount comes from what the entry said: 100 × 1,000.
 */
const lineValue = (l, receivedQty) => {
  const factor = Number(l.entryFactor) || 0;
  const entryQty = Number(l.entryQty) || 0;
  if (factor > 0 && entryQty > 0 && Math.abs(entryQty * factor - receivedQty) < 0.0005) {
    const price = r2(l.purchasePrice * factor);
    if (Math.abs(price - l.purchasePrice * factor) <= factor * 0.0000006) return entryQty * price;
  }
  return receivedQty * l.purchasePrice;
};

/** What the supplier takes off for goods sent back: their cost plus the entry's VAT (it was bought with VAT). Not rounded. */
const returnValue = (amount, stock) => amount * (1 + (Number(stock?.vatPercent) || 0) / 100);

/** Value of the new / edited lines of an entry, VAT included. */
const linesTotal = (lines, vatPercent) => {
  const sub = r2(lines.reduce((a, l) => a + lineValue({ ...l, purchasePrice: r6(l.purchasePrice) }, r3(l.quantity)), 0));
  return r2(sub + (sub * (Number(vatPercent) || 0)) / 100);
};

/**
 * Totals of one stock entry.
 * stock, entryLots (own + split lots), payments of the entry, supplier-return adjustments on its lots.
 */
const stockTotalsFrom = ({ stock, entryLots, payments, returns }) => {
  const own = entryLots.filter((l) => l.stockId === stock.id);
  const subtotal = r2(own.reduce((a, l) => a + lineValue(l, r3(l.quantity + splitOutQty(l, entryLots))), 0));
  const vat = r2((subtotal * (stock.vatPercent || 0)) / 100);
  const total = r2(subtotal + vat);
  const paid = r2(payments.reduce((a, p) => a + p.amount, 0));
  // sent back to this entry's supplier: with its VAT; to another one: at cost
  const returned = r2(returns.reduce((a, x) => a + ((x.supplierId || null) === (stock.supplierId || null) ? returnValue(x.amount, stock) : x.amount), 0));
  return { subtotal, vat, total, paid, returned, due: r2(total - returned - paid), lines: own.length };
};

/**
 * Lot ids that anything (sale, issue, adjustment, split) points at – they can't be removed or re-priced.
 * lots: the lots to test, entryLots: every lot of the entry (to find splits).
 */
const usedLotIds = async (client, storeId, lots, entryLots) => {
  const ids = lots.map((l) => l.id);
  if (!ids.length) return new Set();
  const [inv, iss, adj] = await Promise.all([
    client.invoiceDetails.findMany({ where: { storeId, stockDetailsId: { in: ids } }, distinct: ["stockDetailsId"], select: { stockDetailsId: true } }),
    client.productIssueDetails.findMany({ where: { storeId, stockDetailsId: { in: ids } }, distinct: ["stockDetailsId"], select: { stockDetailsId: true } }),
    client.stockAdjustment.findMany({ where: { storeId, stockDetailsId: { in: ids } }, distinct: ["stockDetailsId"], select: { stockDetailsId: true } }),
  ]);
  const used = new Set([...inv, ...iss, ...adj].map((x) => x.stockDetailsId));
  lots.forEach((l) => {
    if (l.soldQuantity > 0 || l.issuedQuantity > 0 || l.adjustQuantity !== 0 || entryLots.some((x) => x.sourceStockDetailsId === l.id)) used.add(l.id);
  });
  return used;
};

/**
 * What stops stock entries from being deleted, and what would be removed with them.
 * blockers: sales and sales outs on any of its lots (incl. split lots) – real sales history.
 * cascade: manual adjustments, split lots and discounts, removed together with the entry.
 * lotsByStock: Map stockId → entry lots. pName: product id → name.
 */
const stockChecks = async (client, storeId, lotsByStock, pName) => {
  const allIds = [...lotsByStock.values()].flatMap((lots) => lots.map((l) => l.id));
  const discountIds = [...new Set([...lotsByStock.values()].flatMap((lots) => lots.map((l) => l.discountId).filter(Boolean)))];
  // IMEI units of these entries that are no longer simply in stock (sold, given under warranty, taken out …)
  const units = lotsByStock.size
    ? await client.serialNumber.findMany({
        where: { storeId, stockId: { in: [...lotsByStock.keys()] }, OR: [{ status: { not: "in_stock" } }, { replacedById: { not: null } }, { replacedFromId: { not: null } }] },
        select: { serial: true, stockId: true, productId: true, status: true, invoiceId: true, adjustmentRef: true, replacedById: true, replacedFromId: true },
      })
    : [];
  const unitInvIds = [...new Set(units.map((u) => u.invoiceId).filter(Boolean))];
  const unitInvoices = unitInvIds.length ? new Map((await client.salesInvoice.findMany({ where: { storeId, id: { in: unitInvIds } }, select: { id: true, invoiceNo: true } })).map((i) => [i.id, i.invoiceNo])) : new Map();
  const [inv, iss, adjs, discounts] = allIds.length
    ? await Promise.all([
        client.invoiceDetails.findMany({
          where: { storeId, stockDetailsId: { in: allIds } },
          distinct: ["stockDetailsId"],
          select: { stockDetailsId: true, productId: true, invoice: { select: { invoiceNo: true } } },
        }),
        client.productIssueDetails.findMany({
          where: { storeId, stockDetailsId: { in: allIds } },
          distinct: ["stockDetailsId"],
          select: { stockDetailsId: true, productId: true, issue: { select: { issueNo: true } } },
        }),
        client.stockAdjustment.findMany({ where: { storeId, stockDetailsId: { in: allIds } } }),
        discountIds.length ? client.discount.findMany({ where: { storeId, id: { in: discountIds } } }) : [],
      ])
    : [[], [], [], []];

  const out = new Map();
  lotsByStock.forEach((lots, stockId) => {
    const ids = new Set(lots.map((l) => l.id));
    const lotById = (id) => lots.find((l) => l.id === id);
    const blockers = [];
    inv
      .filter((d) => ids.has(d.stockDetailsId))
      .forEach((d) => blockers.push({ kind: "sale", ref: d.invoice?.invoiceNo || null, product: pName(d.productId), lotSeq: lotById(d.stockDetailsId)?.seq }));
    iss
      .filter((d) => ids.has(d.stockDetailsId))
      .forEach((d) => blockers.push({ kind: "salesOut", ref: d.issue?.issueNo || null, product: pName(d.productId), lotSeq: lotById(d.stockDetailsId)?.seq }));
    if (!blockers.length) {
      const moved = lots.find((l) => l.soldQuantity > 0 || l.issuedQuantity > 0);
      if (moved) blockers.push({ kind: moved.soldQuantity > 0 ? "sale" : "salesOut", ref: null, product: pName(moved.productId), lotSeq: moved.seq });
    }

    const adjustments = adjs
      .filter((a) => ids.has(a.stockDetailsId))
      .map((a) => ({
        id: a.id,
        refNo: a.refNo,
        type: a.adjustmentType,
        label: ADJUSTMENT_TYPES[a.adjustmentType]?.label || a.adjustmentType,
        direction: a.direction || "out",
        quantity: a.quantity,
        product: pName(lotById(a.stockDetailsId)?.productId),
      }));
    // shortages only come from a sales out, which already blocks
    if (adjustments.some((a) => a.type === "shortage") && !blockers.length) {
      blockers.push({ kind: "salesOut", ref: null, product: adjustments.find((a) => a.type === "shortage").product });
    }
    // IMEI units of the entry given under warranty / returned defective: the units' history depends on these lots
    const warranty = adjs.find((a) => ids.has(a.stockDetailsId) && (["defective", "warranty_replacement"].includes(a.adjustmentType) || a.origin));
    if (warranty) blockers.push({ kind: "warranty", ref: warranty.refNo || null, product: pName(lotById(warranty.stockDetailsId)?.productId), lotSeq: lotById(warranty.stockDetailsId)?.seq });

    // sales take the oldest lot, whichever unit is handed over: a unit of this entry can be sold while its lots are untouched
    const refs = new Set(adjustments.map((a) => a.refNo).filter(Boolean));
    for (const u of units.filter((x) => x.stockId === stockId)) {
      const product = `${pName(u.productId)} (IMEI ${u.serial})`;
      if (u.status === "sold") blockers.push({ kind: "sale", ref: unitInvoices.get(u.invoiceId) || null, product });
      else if (u.status === "defective" || u.replacedById || u.replacedFromId) blockers.push({ kind: "warranty", ref: null, product });
      else if (!u.adjustmentRef || !refs.has(u.adjustmentRef)) blockers.push({ kind: "taken", ref: u.adjustmentRef || null, product });
    }

    const splits = lots.filter((l) => !l.stockId);
    const ownDiscounts = [...new Set(splits.map((l) => l.discountId).filter(Boolean))]
      .map((id) => discounts.find((d) => d.id === id))
      .filter(Boolean)
      .map((d) => ({
        id: d.id,
        code: d.code,
        quantity: r3(splits.filter((l) => l.discountId === d.id).reduce((a, l) => a + l.quantity, 0)),
        product: pName(d.productId),
      }));

    out.set(stockId, {
      blockers,
      cascade: { adjustments, splits: splits.map((l) => ({ id: l.id, seq: l.seq, discountId: l.discountId || null })), discounts: ownDiscounts },
    });
  });
  return out;
};

/** One sentence for the first blocker, e.g. "Mango Juice (lot #3) was sold in DHK-SI-00042". */
const stockDeleteBlockReason = (check) => {
  const b = check.blockers[0];
  if (!b) return null;
  const what = `${b.product}${b.lotSeq ? ` (lot #${b.lotSeq})` : ""}`;
  if (b.kind === "taken") return `${what} was taken out of stock${b.ref ? ` (${b.ref})` : ""}`;
  if (b.kind === "warranty") return `${what} has an IMEI unit given under warranty or returned defective${b.ref ? ` (${b.ref})` : ""}`;
  return b.kind === "sale"
    ? `${what} was sold${b.ref ? ` in ${b.ref}` : ""}`
    : `${what} was sent out${b.ref ? ` in Sales Out ${b.ref}` : ""}`;
};

/* ------------------------------------------------------------------ */
/* Selling price change popup (repricing)                              */
/* ------------------------------------------------------------------ */

/**
 * Show the popup when a line has the same purchase price as the product's latest lot but a
 * different selling price, and the old SKU still has stock. One answer per line: conflict info or null.
 */
const priceChangeConflicts = async (client, storeId, lines) => {
  const lasts = await client.stockDetails.findMany({
    where: { storeId, productId: { in: [...new Set(lines.map((l) => String(l.productId)))] }, stockId: { not: null } },
    orderBy: [{ date: "desc" }, { seq: "desc" }],
    distinct: ["productId"],
    select: { productId: true, purchasePrice: true, sellingPrice: true, stockSummaryId: true },
  });
  const lastOf = indexBy(lasts, "productId");
  const changed = lines.map((l) => {
    const last = lastOf.get(l.productId);
    return last && r2(last.purchasePrice) === r2(l.purchasePrice) && r2(last.sellingPrice) !== r2(l.sellingPrice) ? last : null;
  });
  const ids = [...new Set(changed.filter(Boolean).map((x) => x.stockSummaryId))];
  const skus = indexBy(ids.length ? await client.stockSummary.findMany({ where: { storeId, id: { in: ids } } }) : []);
  return lines.map((l, i) => {
    const oldSku = changed[i] && skus.get(changed[i].stockSummaryId);
    if (!oldSku || oldSku.stockQuantity <= 0) return null;
    return {
      productId: l.productId,
      oldSkuId: oldSku.id,
      oldSku: oldSku.sku,
      oldPrice: oldSku.sellingPrice,
      newPrice: r2(l.sellingPrice),
      availableQty: oldSku.stockQuantity,
    };
  });
};

/** Option A: split every lot of the old SKU that has stock into the new-price SKU. */
const repriceOldSku = async (work, oldSkuId, newPrice) => {
  await work.loadSkus([oldSkuId]);
  const oldSku = work.sku(oldSkuId);
  if (!oldSku || oldSku.discountId || r2(oldSku.sellingPrice) === r2(newPrice)) return;
  const newSku = await work.findOrCreateSku(oldSku.productId, newPrice);
  for (const lot of work.skuLots(oldSkuId).filter((l) => lotAvailable(l) > 0)) {
    const av = lotAvailable(lot);
    lot.quantity = r3(lot.quantity - av);
    await work.createLot({
      productId: lot.productId,
      stockSummaryId: newSku.id,
      purchasePrice: lot.purchasePrice,
      sellingPrice: newSku.sellingPrice,
      vatPercent: lot.vatPercent,
      quantity: av,
      expiryDate: lot.expiryDate,
      date: lot.date,
      sourceStockDetailsId: lot.id,
    });
  }
  work.recalc(oldSkuId);
  work.recalc(newSku.id);
};

/* ------------------------------------------------------------------ */
/* Stock entry                                                         */
/* ------------------------------------------------------------------ */

/**
 * Lines bought in another standard unit (shop option "unit conversion"): { unitCode, quantity, purchasePrice }
 * are per that unit (2 ton @ 94,000) → quantity and purchase price per product unit (2000 kg @ 94).
 * The selling price is always per product unit. What the entry said is kept on the lot (entry*).
 */
const toProductUnits = async (work, lines) => {
  if (!lines.some((l) => l.unitCode)) return lines;
  await work.loadProducts();
  const conv = await loadConverter(work.tx, work.ctx.storeId, fail);
  return lines.map((ln) => {
    if (!ln.unitCode) return ln;
    const product = work.product(ln.productId);
    if (!product) fail("Product not found");
    if (conv.baseCode(product) === ln.unitCode) return { ...ln, unitCode: null };
    const u = conv.of(product, ln.unitCode, work.pName(ln.productId));
    const entryQty = r3(ln.quantity);
    return {
      ...ln,
      quantity: r3(entryQty * u.factor),
      purchasePrice: r6((Number(ln.purchasePrice) || 0) / u.factor),
      entryUnitName: u.name,
      entryFactor: u.factor,
      entryQty,
    };
  });
};

const entryFields = (ln) => ({ entryUnitName: ln.entryUnitName || null, entryFactor: ln.entryFactor || null, entryQty: ln.entryQty ?? null });

const checkVat = (v) => {
  if (!(Number(v || 0) >= 0 && Number(v || 0) <= 100)) fail("VAT must be between 0 and 100%");
};

const checkLines = async (work, lines) => {
  const products = await work.loadProducts();
  lines.forEach((ln) => {
    checkVat(ln.vatPercent);
    if (ln.expiryDate && !dayjs(ln.expiryDate).isValid()) fail("Select a valid date");
    if (!products.has(ln.productId)) fail("Product not found");
    if (products.get(ln.productId).hasVariants) fail(`${work.pName(ln.productId)}: pick one of its variants (size, colour …)`);
    if (!(r3(ln.quantity) > 0)) fail("Quantity must be greater than 0");
    if (!(Number(ln.purchasePrice) >= 0) || !(Number(ln.sellingPrice) > 0)) fail(`${work.pName(ln.productId)}: enter the prices`);
  });
};

const checkMethod = async (tx, id) => {
  if (!id || !(await tx.paymentMethod.findUnique({ where: { id } }))) fail("Select a payment method");
};

/** Every line always becomes a new lot, under the SKU of (product, selling price). */
const createStock = async (work, payload) => {
  const { tx, ctx } = work;
  const { supplierId, supplierRefNo, date, vatPercent = 0, remark, payment } = payload;
  const given = (Array.isArray(payload.lines) ? payload.lines : []).filter(Boolean);
  if (!given.length) fail("Add at least one product line");
  checkVat(vatPercent);
  const day = pastDay(date);
  const lines = await toProductUnits(work, given);
  const refNo = supplierRefNo ? String(supplierRefNo).trim() : null;
  if (refNo && (await tx.stock.findFirst({ where: { ...work.where, supplierRefNo: refNo }, select: { id: true } }))) {
    fail(`Invoice no "${refNo}" already exists`);
  }
  if (supplierId && !(await tx.supplier.findFirst({ where: { ...work.where, id: supplierId }, select: { id: true } }))) {
    fail("Supplier not found");
  }
  await checkLines(work, lines);
  if (payment && payment.amount > 0) {
    await checkMethod(tx, payment.paymentMethodId);
    // more than the entry is worth would silently become an advance: pay that on Supplier Payments instead
    const total = linesTotal(lines, vatPercent);
    if (r2(payment.amount) > total + 0.005) fail(`Payment is more than the total (${total})`);
  }

  const stock = await tx.stock.create({
    data: {
      ...work.tenant,
      code: await nextNo(tx, ctx, "ST"),
      supplierRefNo: refNo,
      supplierId: supplierId || null,
      vatPercent: Number(vatPercent) || 0,
      date: toDate(day),
      remark: remark || "",
      createdById: ctx.userId,
    },
  });

  // SKUs and lots are read and written together, so 50 products take about as long to save as one
  await work.prepareSkus(lines);
  let waiting = []; // lots not written yet, in the order of the lines
  const writeLots = async () => {
    await work.createLots(waiting);
    waiting.forEach((l) => work.recalc(l.stockSummaryId));
    waiting = [];
  };
  for (const ln of lines) {
    if (ln.repriceOption === "A" && ln.oldSkuId) {
      await writeLots(); // the old stock is split as it is after the lines before this one
      await repriceOldSku(work, ln.oldSkuId, ln.sellingPrice);
    }
    const sku = await work.findOrCreateSku(ln.productId, ln.sellingPrice);
    waiting.push({
      stockId: stock.id,
      productId: ln.productId,
      stockSummaryId: sku.id,
      purchasePrice: ln.purchasePrice,
      sellingPrice: sku.sellingPrice,
      vatPercent: ln.vatPercent,
      quantity: ln.quantity,
      expiryDate: ln.expiryDate || null,
      date: stock.date,
      ...entryFields(ln),
    });
  }
  await writeLots();
  for (const ln of lines) {
    const product = work.product(ln.productId);
    if (product.trackSerial) {
      await addSerials(tx, ctx, {
        product: { ...product, name: work.pName(product.id) },
        serials: ln.serials,
        quantity: ln.quantity,
        stockId: stock.id,
        purchasePrice: ln.purchasePrice,
        event: { type: "purchased", refNo: stock.code },
      });
    }
  }

  if (payment && payment.amount > 0) {
    await tx.supplierPayment.create({
      data: {
        ...work.tenant,
        supplierId: stock.supplierId,
        stockId: stock.id,
        amount: r2(payment.amount),
        paymentMethodId: payment.paymentMethodId,
        date: toDate(stock.date),
        remark: ENTRY_PAYMENT_REMARK,
        createdById: ctx.userId,
      },
    });
  }
  return stock;
};

/**
 * The payment made in the stock entry form itself ("Paid with stock entry"). Editing the entry shows it
 * and changes it in place; payments made later on Supplier Payments against the entry stay as they are.
 * ("Paid while editing stock entry" is what older versions saved when an edit added a payment.)
 */
const ENTRY_PAYMENT_REMARK = "Paid with stock entry";
const isEntryPayment = (p) => p.remark === ENTRY_PAYMENT_REMARK || p.remark === "Paid while editing stock entry";
/** { amount, paymentMethodId, rows } of an entry's own payment, from the entry's payments. */
const entryPaymentOf = (payments) => {
  const rows = payments.filter(isEntryPayment).sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  return { amount: r2(rows.reduce((a, p) => a + Number(p.amount), 0)), paymentMethodId: rows[0]?.paymentMethodId || null, rows };
};

/** Payments and supplier returns of an entry (for its totals). */
const entryMoney = async (tx, storeId, stockId, entryLots) => {
  const [payments, returns] = await Promise.all([
    tx.supplierPayment.findMany({ where: { storeId, stockId } }),
    entryLots.length
      ? tx.stockAdjustment.findMany({
          where: { storeId, adjustmentType: "supplier_return", stockDetailsId: { in: entryLots.map((l) => l.id) } },
        })
      : [],
  ]);
  return { payments, returns };
};

/**
 * Edit a stock entry. Header fields can always change. Lines:
 *  - untouched lots: everything can change, or the line can be removed
 *  - used lots: only received quantity (not below what already went out) and expiry
 *  - new lines (no lotId) become new lots
 */
const updateStock = async (work, stockId, payload) => {
  const { tx, ctx } = work;
  const stock = await tx.stock.findFirst({ where: { ...work.where, id: stockId } });
  if (!stock) fail("Stock entry not found");
  const { supplierId, supplierRefNo, date, vatPercent = 0, remark, payment, updatedAt } = payload;
  // the page was opened before somebody else changed this entry: saving it would undo their change
  if (updatedAt && new Date(updatedAt).getTime() !== new Date(stock.updatedAt).getTime()) {
    throw apiError.conflict("This entry was changed since you opened it. Open it again and make your change.");
  }
  const given = (Array.isArray(payload.lines) ? payload.lines : []).filter(Boolean);
  if (!given.length) fail("Add at least one product line");
  checkVat(vatPercent);
  const day = date ? pastDay(date) : stock.date;
  // the entry's own lots first: a new line may move the old price's stock (option A) and must see them as edited
  const lines = (await toProductUnits(work, given)).sort((a, b) => !!b.lotId - !!a.lotId);
  const refNo = supplierRefNo ? String(supplierRefNo).trim() : null;
  if (refNo && (await tx.stock.findFirst({ where: { ...work.where, supplierRefNo: refNo, id: { not: stockId } }, select: { id: true } }))) {
    fail(`Invoice no "${refNo}" already exists`);
  }
  if (supplierId && !(await tx.supplier.findFirst({ where: { ...work.where, id: supplierId }, select: { id: true } }))) {
    fail("Supplier not found");
  }
  await checkLines(work, lines);

  const entry = await work.loadEntry(stockId);
  // IMEI / serial units are entered one by one: such an entry is not edited, it is deleted and entered again
  const serialProduct = [...lines.map((l) => l.productId), ...entry.filter((l) => l.stockId === stockId).map((l) => l.productId)].find((id) => work.product(id)?.trackSerial);
  if (serialProduct) {
    fail(`${work.pName(serialProduct)} has IMEI / serial numbers, so this entry can't be edited. Delete it (if nothing was sold) and enter it again, or use Stock return & adjustment.`);
  }
  const own = entry.filter((l) => l.stockId === stockId);
  const used = await usedLotIds(tx, ctx.storeId, own, entry);
  const keep = new Set(lines.map((l) => l.lotId).filter(Boolean));
  own
    .filter((l) => !keep.has(l.id))
    .forEach((l) => {
      if (used.has(l.id)) fail(`${work.pName(l.productId)}: lot #${l.seq} already has sales or adjustments and can't be removed`);
    });

  // validate before changing anything
  lines.forEach((ln) => {
    if (!ln.lotId) return;
    const lot = own.find((l) => l.id === ln.lotId);
    if (!lot) fail("Lot not found on this entry");
    if (used.has(lot.id)) {
      const name = work.pName(lot.productId);
      if (ln.productId !== lot.productId || Math.abs(r6(ln.purchasePrice) - r6(lot.purchasePrice)) > 0.00001 || r2(ln.sellingPrice) !== r2(lot.sellingPrice)) {
        fail(`${name}: product and prices of a lot with sales can't change`);
      }
      if (r3(ln.quantity) < lotMinQty(lot, entry) - 0.0005) {
        fail(`${name}: quantity can't be less than ${lotMinQty(lot, entry)} (already sold, issued or adjusted)`);
      }
    }
  });

  // payment: what the entry form now says was paid with this entry (replaces the entry's own payment;
  // amount 0 removes it). Left out: the entry's own payment stays as it is.
  const money = await entryMoney(tx, ctx.storeId, stockId, entry);
  const before = stockTotalsFrom({ stock, entryLots: entry, ...money });
  const ownPay = entryPaymentOf(money.payments);
  const newPay = payment ? r2(Math.max(0, Number(payment.amount) || 0)) : ownPay.amount;
  if (payment && newPay > 0) await checkMethod(tx, payment.paymentMethodId);
  // the new total can't drop below what is paid / returned
  const newTotal = linesTotal(lines, vatPercent);
  const otherPaid = r2(before.paid - ownPay.amount + before.returned); // Supplier Payments against this entry + returns
  if (otherPaid > newTotal + 0.005) fail(`The new total ${newTotal} is less than what is already paid and returned (${otherPaid})`);
  if (otherPaid + newPay > newTotal + 0.005) fail(`Payment is more than the total (${r2(newTotal - otherPaid)})`);

  own.filter((l) => !keep.has(l.id)).forEach((l) => work.deleteLot(l.id));

  const updated = await tx.stock.update({
    where: { id: stockId },
    data: {
      supplierId: supplierId || null,
      supplierRefNo: refNo,
      vatPercent: Number(vatPercent) || 0,
      date: toDate(day),
      remark: remark || "",
      updatedById: ctx.userId,
    },
  });

  // stock of a lot that moved to a discount / new price is the same goods: it follows the lot's expiry date
  const splitsOf = (lot) => entry.filter((l) => l.sourceStockDetailsId === lot.id).flatMap((l) => [l, ...splitsOf(l)]);
  await work.prepareSkus(lines.filter((ln) => !ln.lotId || !used.has(ln.lotId)));
  for (const ln of lines) {
    const expiryDate = ln.expiryDate ? dayjs(ln.expiryDate).format("YYYY-MM-DD") : null;
    if (ln.lotId) {
      const lot = work.lot(ln.lotId);
      if (used.has(lot.id)) {
        lot.quantity = r3(ln.quantity - splitOutQty(lot, entry));
        [lot, ...splitsOf(lot)].forEach((l) => {
          l.expiryDate = expiryDate;
          l.date = updated.date;
        });
        Object.assign(lot, entryFields(ln));
      } else {
        const sku = await work.findOrCreateSku(ln.productId, ln.sellingPrice);
        Object.assign(lot, {
          productId: ln.productId,
          stockSummaryId: sku.id,
          purchasePrice: r6(ln.purchasePrice),
          sellingPrice: sku.sellingPrice,
          vatPercent: Number(ln.vatPercent) || 0,
          quantity: r3(ln.quantity),
          expiryDate,
          ...entryFields(ln),
        });
      }
      lot.date = updated.date;
      continue;
    }
    if (ln.repriceOption === "A" && ln.oldSkuId) await repriceOldSku(work, ln.oldSkuId, ln.sellingPrice);
    const sku = await work.findOrCreateSku(ln.productId, ln.sellingPrice);
    await work.createLot({
      stockId,
      productId: ln.productId,
      stockSummaryId: sku.id,
      purchasePrice: ln.purchasePrice,
      sellingPrice: sku.sellingPrice,
      vatPercent: ln.vatPercent,
      quantity: ln.quantity,
      expiryDate,
      date: updated.date,
      ...entryFields(ln),
    });
  }

  // keep the entry's payments with the entry's supplier
  await tx.supplierPayment.updateMany({ where: { ...work.where, stockId }, data: { supplierId: updated.supplierId } });
  // and what was sent back from it to that supplier
  if ((stock.supplierId || null) !== (updated.supplierId || null) && entry.length) {
    await tx.stockAdjustment.updateMany({
      where: { ...work.where, adjustmentType: "supplier_return", supplierId: stock.supplierId || null, stockDetailsId: { in: entry.map((l) => l.id) } },
      data: { supplierId: updated.supplierId },
    });
  }
  // the entry's own payment: changed in place (one row), not added as another payment
  const changed = payment && (newPay !== ownPay.amount || ownPay.rows.length > 1 || (newPay > 0 && ownPay.paymentMethodId !== payment.paymentMethodId));
  if (changed) {
    const [first, ...extra] = ownPay.rows;
    if (extra.length) await tx.supplierPayment.deleteMany({ where: { id: { in: extra.map((p) => p.id) } } });
    if (newPay <= 0) {
      if (first) await tx.supplierPayment.delete({ where: { id: first.id } });
    } else if (first) {
      await tx.supplierPayment.update({
        where: { id: first.id },
        data: { amount: newPay, paymentMethodId: payment.paymentMethodId, remark: ENTRY_PAYMENT_REMARK },
      });
    } else {
      await tx.supplierPayment.create({
        data: {
          ...work.tenant,
          supplierId: updated.supplierId,
          stockId,
          amount: newPay,
          paymentMethodId: payment.paymentMethodId,
          date: toDate(today()),
          remark: ENTRY_PAYMENT_REMARK,
          createdById: ctx.userId,
        },
      });
    }
  }
  return updated;
};

/**
 * Delete a stock entry when none of its stock was sold or sent out. Its payments, manual
 * adjustments and discount / re-price split lots go with it.
 */
const deleteStock = async (work, stockId) => {
  const { tx, ctx } = work;
  const stock = await tx.stock.findFirst({ where: { ...work.where, id: stockId } });
  if (!stock) fail("Stock entry not found");
  await work.loadProducts();
  const lots = await work.loadEntry(stockId);
  const check = (await stockChecks(tx, ctx.storeId, new Map([[stockId, lots]]), (id) => work.pName(id))).get(stockId);
  if (check.blockers.length) fail(`${stockDeleteBlockReason(check)}. Use Return to supplier or an adjustment instead.`);

  const lotIds = lots.map((l) => l.id);
  // IMEI units taken out by the adjustments that go: this entry's own go with it, another entry's are in stock again;
  // units found in a count on these lots go too
  const refs = [...new Set(check.cascade.adjustments.map((a) => a.refNo).filter(Boolean))];
  if (refs.length) {
    const gone = ["damaged", "lost", "supplier_returned"];
    await tx.serialNumber.deleteMany({ where: { ...work.where, stockId, adjustmentRef: { in: refs }, status: { in: gone } } });
    await backInStock(tx, { ...work.where, adjustmentRef: { in: refs }, status: { in: gone } });
    await tx.serialNumber.deleteMany({ where: { ...work.where, stockId: null, adjustmentRef: { in: refs }, status: "in_stock" } });
  }
  if (lotIds.length) await tx.stockAdjustment.deleteMany({ where: { ...work.where, stockDetailsId: { in: lotIds } } });
  lots.forEach((l) => work.deleteLot(l.id));

  // discounts fed by this entry: smaller, or gone when nothing else feeds them
  for (const { id, quantity } of check.cascade.discounts) {
    const d = await tx.discount.findFirst({ where: { ...work.where, id } });
    if (!d) continue;
    const stillHasLots = (await tx.stockDetails.count({ where: { ...work.where, discountId: id, id: { notIn: lotIds } } })) > 0;
    const skuReferenced =
      d.skuId &&
      ((await tx.salesOrderDetails.count({ where: { ...work.where, stockSummaryId: d.skuId } })) > 0 ||
        (await tx.invoiceDetails.count({ where: { ...work.where, stockSummaryId: d.skuId } })) > 0 ||
        (await tx.productIssueDetails.count({ where: { ...work.where, stockSummaryId: d.skuId } })) > 0);
    if (stillHasLots || skuReferenced) {
      const data = { quantity: r3(Math.max(0, d.quantity - quantity)) };
      if (!stillHasLots && d.status !== "ended") Object.assign(data, { status: "ended", endedAt: new Date().toISOString() });
      await tx.discount.update({ where: { id }, data });
    } else {
      await tx.discount.delete({ where: { id } });
      const left = d.skuId ? await tx.stockDetails.count({ where: { ...work.where, stockSummaryId: d.skuId, id: { notIn: lotIds } } }) : 1;
      if (!left) work.deleteSku(d.skuId);
    }
  }

  await tx.supplierPayment.deleteMany({ where: { ...work.where, stockId } });
  await tx.serialNumber.deleteMany({ where: { ...work.where, stockId, status: "in_stock" } });
  await work.flush();
  await tx.stock.delete({ where: { id: stockId } });
  return { id: stockId, code: stock.code, removedAdjustments: check.cascade.adjustments.length, removedDiscounts: check.cascade.discounts.length };
};

module.exports = {
  lineValue,
  returnValue,
  splitOutQty,
  lotMinQty,
  stockTotalsFrom,
  entryPaymentOf,
  usedLotIds,
  stockChecks,
  stockDeleteBlockReason,
  priceChangeConflicts,
  repriceOldSku,
  createStock,
  updateStock,
  deleteStock,
};
