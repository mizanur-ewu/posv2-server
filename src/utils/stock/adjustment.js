const dayjs = require("dayjs");
const { r2, r3, toDate, today, pastDay } = require("../helperFunction");
const { ADJUSTMENT_TYPES } = require("./constants");
const { fail, lotAvailable, allocate, nextNo, sweepDiscounts } = require("./stockWork");
const { addSerials, takeSerials, markGone, backInStock, checkUnnamed, cleanSerials, byImei, lotOfUnit, logEvents, STATUS_TEXT } = require("./serials");

/* ------------------------------------------------------------------ */
/* Stock return & adjustment                                           */
/* ------------------------------------------------------------------ */

/** Supplier of the stock entry a lot came from (following splits back). */
const supplierOfLot = async (work, lot) => {
  if (!lot?.rootStockId) return null;
  const stock = await work.tx.stock.findFirst({ where: { id: lot.rootStockId }, select: { supplierId: true } });
  return stock?.supplierId || null;
};

/** unitCost: what the supplier owes per unit when it isn't the lot's own cost (an IMEI unit has its own). */
const postAdjustment = async (work, { lot, type, quantity, reason, supplierId, date, refNo, unitCost = null }) => {
  // also used for the system losses (defective customer return, warranty replacement): one IMEI unit each
  const meta = ADJUSTMENT_TYPES[type];
  lot.adjustQuantity = r3(lot.adjustQuantity + (meta.direction === "out" ? quantity : -quantity));
  return work.tx.stockAdjustment.create({
    data: {
      ...work.tenant,
      refNo,
      stockDetailsId: lot.id,
      stockSummaryId: lot.stockSummaryId,
      adjustmentType: type,
      direction: meta.direction,
      quantity: r3(quantity),
      reason: reason || "",
      supplierId: type === "supplier_return" ? supplierId || (await supplierOfLot(work, lot)) : null,
      amount: r2(quantity * (unitCost ?? lot.purchasePrice)),
      date: toDate(date),
      createdById: work.ctx.userId,
    },
  });
};

const checkType = (type) => {
  const meta = ADJUSTMENT_TYPES[type];
  if (!meta || meta.system) fail("Select an adjustment type");
  return meta;
};

/** Why an adjustment can't be edited or deleted by hand (made by the app), or null. */
const systemReason = (a) => {
  if (a.adjustmentType === "shortage") return "Shortages come from Sales Return and can only change there";
  if (a.adjustmentType === "defective") return "This defective unit came from a customer return. Send it back to the supplier from Defective units instead";
  if (a.adjustmentType === "warranty_replacement") return "This unit was given for a warranty claim. Send the faulty unit back to the supplier from Defective units instead";
  if (a.origin) return "This is a defective unit sent back to the supplier, so it can't be changed";
  return null;
};

/**
 * Named IMEI units leave one by one, each from the lot of its own stock entry (lots hold the cost and the supplier,
 * and the shop's oldest lot may be another supplier's). A return to the supplier goes to the unit's own supplier
 * at the unit's own cost, also when only another entry's lot is left to take it from.
 */
const takeUnits = async (work, rows, { type, reason, supplierId, when, refNo, lotId }) => {
  const groups = new Map();
  for (const row of rows) {
    let lot = null;
    if (lotId) {
      lot = work.lot(lotId);
      if (row.stockId && lot.rootStockId !== row.stockId) fail(`IMEI / serial ${row.serial} came in with another stock entry, not in this lot`);
      if (lotAvailable(lot) < 1) fail(`Only ${lotAvailable(lot)} available in this lot`);
    } else lot = await lotOfUnit(work, row);
    let supplier = supplierId || null;
    let unitCost = null;
    if (type === "supplier_return" && row.stockId && lot.rootStockId !== row.stockId) {
      const own = await work.tx.stock.findFirst({ where: { ...work.where, id: row.stockId }, select: { supplierId: true } });
      supplier = supplier || own?.supplierId || null;
      unitCost = row.purchasePrice ?? null;
    }
    const key = [lot.id, supplier, unitCost].join("|");
    if (!groups.has(key)) groups.set(key, { lot, supplier, unitCost, n: 0 });
    groups.get(key).n += 1;
    lot.adjustQuantity = r3(lot.adjustQuantity + 1); // held for this unit while the others choose theirs
  }
  const records = [];
  for (const g of groups.values()) {
    g.lot.adjustQuantity = r3(g.lot.adjustQuantity - g.n); // postAdjustment books it
    records.push(await postAdjustment(work, { lot: g.lot, type, quantity: g.n, reason, supplierId: g.supplier, date: when, refNo, unitCost: g.unitCost }));
    work.recalc(g.lot.stockSummaryId);
  }
  return records;
};

const checkSupplier = async (work, supplierId) => {
  if (supplierId && !(await work.tx.supplier.findFirst({ where: { ...work.where, id: supplierId }, select: { id: true } }))) fail("Supplier not found");
};

/**
 * Manual stock adjustment.
 * "out" types take stock out of one lot (lotId) or across the SKU's lots FEFO → FIFO.
 * "in" (count gain) adds back to the chosen lot, or the SKU's latest lot.
 */
const createAdjustment = async (work, { type, skuId, lotId, quantity, reason, supplierId, date, serials }) => {
  const meta = checkType(type);
  const q = r3(quantity);
  if (!(q > 0)) fail("Quantity must be greater than 0");
  await checkSupplier(work, supplierId);
  await work.loadSkus([skuId]);
  const sku = work.sku(skuId);
  if (!sku) fail("Select a SKU");
  await work.loadProducts();
  const product = work.product(sku.productId);
  const named = product?.trackSerial ? { ...product, name: work.pName(product.id) } : null;
  // IMEI / serial products: the units going out (or found) may be named (IMEI is optional)
  const outRows = named && meta.direction === "out" ? await takeSerials(work.tx, work.ctx, { product: named, serials, quantity: q }) : null;
  if (outRows) await checkUnnamed(work, product.id, q - outRows.length);
  const lots = work.skuLots(skuId).filter((l) => !lotId || l.id === lotId);
  if (!lots.length) fail("Lot not found");

  const refNo = await nextNo(work.tx, work.ctx, "AD");
  const when = pastDay(date);
  const records = [];
  let picks;
  if (meta.direction === "out") {
    if (outRows?.length) records.push(...(await takeUnits(work, outRows, { type, reason, supplierId, when, refNo, lotId })));
    const rest = r3(q - (outRows?.length || 0));
    picks = rest > 0 ? allocate(lots, rest, lotAvailable) : [];
    if (!picks) fail(`Only ${r3(lots.reduce((a, l) => a + Math.max(0, lotAvailable(l)), 0))} available${lotId ? " in this lot" : ""}`);
  } else {
    const lot = lotId ? lots[0] : [...lots].sort((a, b) => dayjs(b.date).valueOf() - dayjs(a.date).valueOf() || b.seq - a.seq)[0];
    picks = [{ lot, q }];
  }
  for (const { lot, q: lq } of picks) {
    records.push(await postAdjustment(work, { lot: work.lot(lot.id), type, quantity: lq, reason, supplierId, date: when, refNo }));
  }
  work.recalc(skuId);
  if (outRows) await markGone(work.tx, outRows, type, refNo, work.ctx, meta.label);
  if (named && meta.direction === "in") {
    await addSerials(work.tx, work.ctx, { product: named, serials, quantity: q, adjustmentRef: refNo, purchasePrice: picks[0].lot.purchasePrice, event: { type: "count_gain", refNo } });
  }
  return { refNo, records };
};

/**
 * Return / adjust stock of one stock entry, lot by lot.
 * items: [{ lotId, quantity }] — lots of the entry, including its repriced / discount split lots.
 */
const adjustStockEntry = async (work, { stockId, type, items: rawItems = [], reason, date }) => {
  const items = (Array.isArray(rawItems) ? rawItems : []).filter(Boolean);
  const meta = checkType(type);
  const stock = await work.tx.stock.findFirst({ where: { ...work.where, id: stockId } });
  if (!stock) fail("Stock entry not found");
  const valid = items.filter((i) => Number(i.quantity) > 0);
  if (!valid.length) fail("Enter a quantity for at least one item");
  await work.loadProducts();
  const lots = await work.loadEntry(stockId);
  valid.forEach((i) => {
    const lot = lots.find((l) => l.id === i.lotId);
    if (!lot) fail("Lot not found on this entry");
    if (meta.direction === "out" && r3(i.quantity) > lotAvailable(lot) + 0.0005) {
      fail(`${work.pName(lot.productId)}: only ${lotAvailable(lot)} available in lot #${lot.seq}`);
    }
  });
  const refNo = await nextNo(work.tx, work.ctx, "AD");
  const when = pastDay(date);
  // IMEI products going out: units without a named IMEI must be units that have none (checked before the lots change)
  if (meta.direction === "out") {
    const unnamed = new Map();
    for (const i of valid) {
      const lot = lots.find((l) => l.id === i.lotId);
      if (!work.product(lot.productId)?.trackSerial) continue;
      const n = r3(i.quantity) - (Array.isArray(i.serials) ? i.serials.filter((s) => String(s || "").trim()).length : 0);
      unnamed.set(lot.productId, (unnamed.get(lot.productId) || 0) + n);
    }
    for (const [productId, n] of unnamed) await checkUnnamed(work, productId, n);
  }
  const records = [];
  for (const i of valid) {
    const lot = lots.find((l) => l.id === i.lotId);
    const product = work.product(lot.productId);
    const named = product?.trackSerial ? { ...product, name: work.pName(product.id) } : null;
    const outRows = named && meta.direction === "out" ? await takeSerials(work.tx, work.ctx, { product: named, serials: i.serials, quantity: r3(i.quantity) }) : null;
    const other = outRows?.find((r) => r.stockId && r.stockId !== stockId);
    if (other) fail(`IMEI / serial ${other.serial} came in with another stock entry, not this one`);
    records.push(await postAdjustment(work, { lot, type, quantity: r3(i.quantity), reason, supplierId: stock.supplierId, date: when, refNo }));
    work.recalc(lot.stockSummaryId);
    if (outRows) await markGone(work.tx, outRows, type, refNo, work.ctx, meta.label);
    if (named && meta.direction === "in") {
      await addSerials(work.tx, work.ctx, { product: named, serials: i.serials, quantity: r3(i.quantity), adjustmentRef: refNo, purchasePrice: lot.purchasePrice, event: { type: "count_gain", refNo } });
    }
  }
  return { refNo, records };
};

/** Edit a manual adjustment: type (same direction), quantity, reason, date. IMEI products: reason and date only. */
const updateAdjustment = async (work, id, { type, quantity, reason, date }) => {
  const a = await work.tx.stockAdjustment.findFirst({ where: { ...work.where, id } });
  if (!a) fail("Adjustment not found");
  if (systemReason(a)) fail(systemReason(a));
  if (date) pastDay(date);
  const newType = type || a.adjustmentType;
  const meta = checkType(newType);
  if (meta.direction !== (a.direction || "out")) fail("A stock-out adjustment cannot become a stock-in one. Delete it and add a new one.");
  const [lot] = await work.loadLots([a.stockDetailsId]);
  if (!lot) fail("Lot not found");
  await work.loadProducts();
  const q = r3(quantity);
  if (!(q > 0)) fail("Quantity must be greater than 0");
  if (work.product(lot.productId)?.trackSerial) {
    // its units are in the IMEI register with this type: only the date and the reason can be corrected here
    if (newType !== a.adjustmentType || q !== r3(a.quantity)) fail(`${work.pName(lot.productId)} has IMEI / serial numbers: delete this adjustment and add it again`);
    return work.tx.stockAdjustment.update({ where: { id }, data: { reason: reason ?? a.reason, date: toDate(date || a.date), updatedById: work.ctx.userId } });
  }
  const delta = r3(q - a.quantity);
  const out = meta.direction === "out";
  // out: more qty needs stock; in: less qty takes stock back out
  const need = out ? delta : -delta;
  if (need > 0 && need > lotAvailable(lot) + 0.0005) fail(`Only ${lotAvailable(lot)} more available in this lot`);
  lot.adjustQuantity = r3(lot.adjustQuantity + (out ? delta : -delta));
  work.recalc(lot.stockSummaryId);
  return work.tx.stockAdjustment.update({
    where: { id },
    data: {
      adjustmentType: newType,
      quantity: q,
      reason: reason ?? a.reason,
      date: toDate(date || a.date),
      amount: r2(q * lot.purchasePrice),
      supplierId: newType === "supplier_return" ? a.supplierId || (await supplierOfLot(work, lot)) : null,
      updatedById: work.ctx.userId,
    },
  });
};

/** Delete a manual adjustment; the stock goes back into (or, for a count gain, out of) its lot. */
const deleteAdjustment = async (work, id) => {
  const a = await work.tx.stockAdjustment.findFirst({ where: { ...work.where, id } });
  if (!a) fail("Adjustment not found");
  if (systemReason(a)) fail(systemReason(a));
  const [first] = await work.loadLots([a.stockDetailsId]);
  await work.loadProducts();
  const serialProduct = first && work.product(first.productId)?.trackSerial ? first.productId : null;
  if (serialProduct && a.refNo) {
    // the units of one adjustment may come from lots of several prices: all of this product's rows go together
    const skus = await work.tx.stockSummary.findMany({ where: { ...work.where, productId: serialProduct }, select: { id: true } });
    const siblings = await work.tx.stockAdjustment.findMany({ where: { ...work.where, refNo: a.refNo, stockSummaryId: { in: skus.map((s) => s.id) } } });
    const out = (a.direction || "out") === "out";
    let found = [];
    if (!out) {
      // the units this count found (their history says so, also when one was sold and came back since)
      const events = await work.tx.serialEvent.findMany({ where: { ...work.where, type: "count_gain", refNo: a.refNo, productId: serialProduct, serialId: { not: null } }, select: { serialId: true } });
      found = await work.tx.serialNumber.findMany({
        where: { ...work.where, productId: serialProduct, OR: [{ adjustmentRef: a.refNo }, { id: { in: events.map((e) => e.serialId) } }] },
        select: { id: true, status: true },
      });
      if (found.some((r) => r.status !== "in_stock")) fail("Some of the units found in this count were sold since; the count gain can't be removed");
    }
    for (const s of siblings) {
      const [lot] = await work.loadLots([s.stockDetailsId]);
      if (lot) {
        if (!out && s.quantity > lotAvailable(lot) + 0.0005) fail(`Only ${lotAvailable(lot)} left in the lot, the count gain can't be removed`);
        lot.adjustQuantity = r3(lot.adjustQuantity - (out ? s.quantity : -s.quantity));
        work.recalc(lot.stockSummaryId);
      }
      await work.tx.stockAdjustment.delete({ where: { id: s.id } });
    }
    if (out) {
      const back = await work.tx.serialNumber.findMany({ where: { ...work.where, adjustmentRef: a.refNo, productId: serialProduct }, select: { id: true, productId: true } });
      await backInStock(work.tx, { ...work.where, adjustmentRef: a.refNo, productId: serialProduct });
      await logEvents(work.tx, work.ctx, back.map((r) => ({ serialId: r.id, productId: r.productId, type: "back_in_stock", refNo: a.refNo, note: "Adjustment deleted" })));
    } else await work.tx.serialNumber.deleteMany({ where: { ...work.where, id: { in: found.map((r) => r.id) } } });
    return a;
  }
  const [lot] = await work.loadLots([a.stockDetailsId]);
  const out = (a.direction || "out") === "out";
  if (lot) {
    if (!out && a.quantity > lotAvailable(lot) + 0.0005) fail(`Only ${lotAvailable(lot)} left in the lot, the count gain can't be removed`);
    lot.adjustQuantity = r3(lot.adjustQuantity - (out ? a.quantity : -a.quantity));
    work.recalc(lot.stockSummaryId);
  }
  await work.tx.stockAdjustment.delete({ where: { id } });
  return a;
};

/**
 * Send defective IMEI units back to the supplier (by IMEI). A unit whose loss is booked (a customer
 * returned it as defective, or a shop-stock unit was given in its place under warranty) turns that loss
 * into a return to supplier, so the supplier owes its cost. A unit the supplier / brand already replaced
 * (no loss booked) only changes status. Each unit: status "supplier_returned" and a history row.
 * supplierId: optional, else the supplier of the stock entry the unit came in with.
 * claimIds: faulty units without IMEI that were replaced under warranty, by their claim (same rules).
 */
const returnDefective = async (work, { serials, claimIds, supplierId, reason, date }) => {
  const { tx, ctx } = work;
  const list = cleanSerials(serials || []);
  const claimList = [...new Set((Array.isArray(claimIds) ? claimIds : []).filter((x) => typeof x === "string" && x))];
  if (!list.length && !claimList.length) fail("Scan or choose the defective IMEI(s) to send back");
  await checkSupplier(work, supplierId);
  const claims = claimList.length ? await tx.warrantyClaim.findMany({ where: { ...work.where, id: { in: claimList } } }) : [];
  if (claims.length !== claimList.length) fail("Claim not found");
  claims.forEach((c) => {
    if (c.serialId || c.status !== "replaced" || !c.replacedVia) fail(`${c.claimNo}: only a replaced unit without IMEI is sent back this way`);
    if (c.faultySentDate) fail(`${c.claimNo}: its faulty unit was already sent back`);
  });
  const rows = await tx.serialNumber.findMany({ where: { ...work.where, ...byImei({ in: list }) } });
  for (const s of list) {
    const r = rows.find((x) => x.serial === s || x.serial2 === s);
    if (!r) fail(`IMEI / serial ${s} is not in the register`);
    if (r.status !== "defective") fail(`IMEI ${s} is ${STATUS_TEXT[r.status] || r.status}, not defective: only defective units are sent back here`);
  }
  const when = pastDay(date);
  const note = reason ? String(reason).trim().slice(0, 200) : "";
  const events = [];
  let credited = 0;
  /** A booked loss becomes a return to this supplier, so the supplier owes its cost. */
  const toSupplier = async (losses, supplier, what) => {
    for (const a of losses) {
      await tx.stockAdjustment.update({
        where: { id: a.id },
        data: {
          adjustmentType: "supplier_return",
          origin: a.adjustmentType,
          supplierId: supplier,
          date: toDate(when),
          reason: [a.reason, `${what} sent back to supplier`, note].filter(Boolean).join(" · ").slice(0, 500),
          updatedById: ctx.userId,
        },
      });
      credited = r2(credited + a.amount);
    }
  };
  for (const r of rows) {
    let ref = null;
    const losses = r.adjustmentRef
      ? await tx.stockAdjustment.findMany({ where: { ...work.where, refNo: r.adjustmentRef, adjustmentType: { in: ["defective", "warranty_replacement"] } } })
      : [];
    if (losses.length) {
      const entry = r.stockId ? await tx.stock.findFirst({ where: { ...work.where, id: r.stockId }, select: { supplierId: true } }) : null;
      const supplier = supplierId || entry?.supplierId || null;
      if (!supplier) fail(`IMEI ${r.serial}: choose the supplier it goes back to`);
      await toSupplier(losses, supplier, `IMEI ${r.serial}`);
      ref = r.adjustmentRef;
    }
    await tx.serialNumber.update({ where: { id: r.id }, data: { status: "supplier_returned" } });
    events.push({ serialId: r.id, productId: r.productId, type: "sent_to_supplier", refNo: ref, note: note || null });
  }
  await logEvents(tx, ctx, events);
  if (claims.length) {
    const suppliers = await faultySuppliers(tx, work.where, claims);
    for (const c of claims) {
      const losses = c.replacementRef ? await tx.stockAdjustment.findMany({ where: { ...work.where, refNo: c.replacementRef, adjustmentType: "warranty_replacement" } }) : [];
      if (losses.length) {
        const supplier = supplierId || suppliers.get(c.id) || null;
        if (!supplier) fail(`${c.productName} (${c.claimNo}): choose the supplier it goes back to`);
        await toSupplier(losses, supplier, "Faulty unit");
      }
      await tx.warrantyClaim.update({ where: { id: c.id }, data: { faultySentDate: toDate(when) } });
    }
  }
  return { count: rows.length + claims.length, credited };
};

/** Supplier each faulty unit without IMEI came from: the stock entry of the lot it was sold from. claim id → supplier id. */
const faultySuppliers = async (client, where, claims) => {
  const map = new Map();
  const mine = claims.filter((c) => c.invoiceId && c.productId);
  if (!mine.length) return map;
  const lines = await client.invoiceDetails.findMany({ where: { ...where, salesInvoiceId: { in: mine.map((c) => c.invoiceId) } }, select: { salesInvoiceId: true, productId: true, stockDetailsId: true }, orderBy: { line: "asc" } });
  const lots = await client.stockDetails.findMany({ where: { id: { in: lines.map((l) => l.stockDetailsId) } }, select: { id: true, rootStockId: true } });
  const stocks = await client.stock.findMany({ where: { ...where, id: { in: lots.map((l) => l.rootStockId).filter(Boolean) } }, select: { id: true, supplierId: true } });
  mine.forEach((c) => {
    const line = lines.find((l) => l.salesInvoiceId === c.invoiceId && l.productId === c.productId);
    const entry = lots.find((l) => l.id === line?.stockDetailsId)?.rootStockId;
    map.set(c.id, stocks.find((s) => s.id === entry)?.supplierId || null);
  });
  return map;
};

/* ------------------------------------------------------------------ */
/* Discount                                                            */
/* ------------------------------------------------------------------ */

/** Amount off one unit. Percent can be capped (0 / empty = no cap). */
const discountPerUnit = (price, mode, value, cappedAt) => {
  const v = Number(value) || 0;
  if (mode === "percentage") {
    const off = (price * v) / 100;
    const cap = Number(cappedAt) || 0;
    return r2(cap > 0 ? Math.min(off, cap) : off);
  }
  return r2(v);
};

/**
 * Put part of a SKU's stock on discount. That quantity moves (FEFO → FIFO, same lot cost and
 * expiry) into a SKU of its own at the discount price. When the discount ends, whatever is left
 * goes back to the regular SKU.
 */
const createDiscount = async (work, { skuId, quantity, mode = "percentage", value, cappedAt, endDate }) => {
  const { tx, ctx } = work;
  if (!["percentage", "amount"].includes(mode)) fail("Select the discount type");
  await work.loadSkus([skuId]);
  const src = work.sku(skuId);
  if (!src) fail("Choose a product");
  if (src.discountId) fail("A discounted SKU can’t be discounted again");
  work.recalc(src.id);
  const q = r3(quantity);
  if (!(q > 0)) fail("Enter a quantity of more than 0");
  if (q > src.stockQuantity + 0.0005) fail(`Only ${src.stockQuantity} in stock`);
  const v = Number(value) || 0;
  if (!(v > 0)) fail("Enter a discount of more than 0");
  if (mode === "percentage" && v > 100) fail("A percent discount can be at most 100");
  const perUnit = discountPerUnit(src.sellingPrice, mode, v, cappedAt);
  const price = r2(src.sellingPrice - perUnit);
  if (!(price > 0)) fail(`The discount must be less than the price (${src.sellingPrice})`);
  if (!endDate) fail("Choose the last day");
  if (dayjs(endDate).isBefore(dayjs(), "day")) fail("Choose a day from today on");

  const picks = allocate(work.skuLots(src.id).filter((l) => l.status === "active"), q, lotAvailable);
  if (!picks) fail("Not enough stock");

  const discount = await tx.discount.create({
    data: {
      ...work.tenant,
      code: await nextNo(tx, ctx, "DS"),
      productId: src.productId,
      sourceSkuId: src.id,
      quantity: q,
      mode,
      value: v,
      cappedAt: mode === "percentage" ? Number(cappedAt) || 0 : null,
      perUnit,
      regularPrice: src.sellingPrice,
      discountPrice: price,
      startDate: toDate(today()),
      endDate: toDate(endDate),
      status: "active",
      createdById: ctx.userId,
    },
  });
  const sku = await work.createSku({ productId: src.productId, sellingPrice: price, regularPrice: src.sellingPrice, discountId: discount.id });
  for (const { lot, q: lq } of picks) {
    lot.quantity = r3(lot.quantity - lq);
    await work.createLot({
      productId: lot.productId,
      stockSummaryId: sku.id,
      purchasePrice: lot.purchasePrice,
      sellingPrice: price,
      vatPercent: lot.vatPercent,
      quantity: lq,
      expiryDate: lot.expiryDate,
      date: lot.date,
      sourceStockDetailsId: lot.id,
      discountId: discount.id,
    });
  }
  work.recalc(src.id);
  work.recalc(sku.id);
  return tx.discount.update({ where: { id: discount.id }, data: { skuId: sku.id } });
};

const updateDiscount = async (work, id, { endDate }) => {
  const d = await work.tx.discount.findFirst({ where: { ...work.where, id } });
  if (!d) fail("Discount not found");
  if (d.status === "ended") fail("This discount has already ended");
  if (!endDate) fail("Choose the last day");
  if (dayjs(endDate).isBefore(dayjs(), "day")) fail("Choose a day from today on, or end the discount now");
  return work.tx.discount.update({ where: { id }, data: { endDate: toDate(endDate) } });
};

/** End a discount now: what is left of it goes back to the regular SKU. */
const endDiscount = async (work, id) => {
  const d = await work.tx.discount.findFirst({ where: { ...work.where, id } });
  if (!d) fail("Discount not found");
  if (d.status === "ended") fail("This discount has already ended");
  await work.tx.discount.update({ where: { id }, data: { status: "ended", endedAt: new Date().toISOString() } });
  await sweepDiscounts(work);
  return work.tx.discount.findFirst({ where: { id } });
};

module.exports = {
  ADJUSTMENT_TYPES,
  postAdjustment,
  systemReason,
  returnDefective,
  faultySuppliers,
  createAdjustment,
  adjustStockEntry,
  updateAdjustment,
  deleteAdjustment,
  discountPerUnit,
  createDiscount,
  updateDiscount,
  endDiscount,
};
