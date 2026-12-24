const dayjs = require("dayjs");
const { toDate, today } = require("../helperFunction");
const { fail, lotAvailable, allocate, nextNo } = require("./stockWork");
const { normSerial, byImei, formatError, existingErrors, logEvents, STATUS_TEXT } = require("./serials");
const { postAdjustment } = require("./adjustment");

/** Who gives the unit the customer gets for a warranty claim. */
const REPLACE_VIA = { shop: "shop stock", supplier: "the supplier", brand: "the brand service centre" };

/** The lot a shop-stock unit leaves from: its own stock entry first, else any lot of its product (FEFO → FIFO). */
const lotOfUnit = async (work, unit) => {
  if (unit.stockId) {
    const lots = (await work.loadEntry(unit.stockId)).filter((l) => l.productId === unit.productId);
    const picks = allocate(lots, 1, lotAvailable);
    if (picks) return picks[0].lot;
  }
  const skus = await work.tx.stockSummary.findMany({ where: { ...work.where, productId: unit.productId }, select: { id: true } });
  await work.loadSkus(skus.map((s) => s.id));
  const picks = allocate(skus.flatMap((s) => work.skuLots(s.id)), 1, lotAvailable);
  if (!picks) fail(`${work.pName(unit.productId)}: no stock left to give`);
  return picks[0].lot;
};

/**
 * A claim ends with the customer getting another unit. All in one transaction:
 *  - the new unit: sold to the same customer on the original invoice, with the OLD unit's warranty end,
 *    replacedFrom = old unit, claimId. From shop stock: stock −1 as a "warranty_replacement" loss (its cost)
 *    until the faulty unit goes back to the supplier. From the supplier / brand: a new IMEI (valid, not in the
 *    shop already) registered as sold; shop stock doesn't change.
 *  - the old unit: defective (not sellable, not in stock), replacedBy = new unit.
 *  - the claim: replaced, given back today, the new unit stored.
 * body: { via: "shop" | "supplier" | "brand", serialId | serial, serial2?, allowOtherProduct?, note? }
 */
const replaceUnit = async (work, claimId, { via, serialId, serial, serial2, allowOtherProduct = false, note }) => {
  const { tx, ctx } = work;
  if (!REPLACE_VIA[via]) fail("Choose who gives the new unit: shop stock, supplier or brand service centre");
  const claim = await tx.warrantyClaim.findFirst({ where: { ...work.where, id: claimId } });
  if (!claim) fail("Claim not found");
  if (claim.status === "replaced") fail(`${claim.claimNo} is already replaced`);
  if (["delivered", "rejected"].includes(claim.status)) fail(`${claim.claimNo} is closed. Take the unit in again for a new claim`);
  const old = claim.serialId ? await tx.serialNumber.findFirst({ where: { ...work.where, id: claim.serialId } }) : null;
  if (!old) fail(`${claim.claimNo}: this unit is not in the IMEI register, so only its status can change`);
  if (old.status !== "sold") fail(`IMEI ${old.serial} is ${STATUS_TEXT[old.status] || old.status}, not sold, so it can't be replaced`);
  await work.loadProducts();
  const product = work.product(old.productId);
  const now = dayjs();

  let unit;
  let refNo = null;
  if (via === "shop") {
    let row = serialId ? await tx.serialNumber.findFirst({ where: { ...work.where, id: serialId } }) : null;
    if (!row && serial) row = await tx.serialNumber.findFirst({ where: { ...work.where, ...byImei(normSerial(serial)) } });
    if (!row) fail("Scan or choose the unit from shop stock");
    if (row.id === old.id) fail("Choose another unit, not the faulty one");
    if (row.status !== "in_stock") fail(`IMEI ${row.serial} is not in stock (${STATUS_TEXT[row.status] || row.status})`);
    if (row.productId !== old.productId && !allowOtherProduct) {
      fail(`IMEI ${row.serial} is ${work.pName(row.productId)}, not ${work.pName(old.productId)}. Confirm to give another product`);
    }
    const lot = await lotOfUnit(work, row);
    refNo = await nextNo(tx, ctx, "AD");
    await postAdjustment(work, {
      lot,
      type: "warranty_replacement",
      quantity: 1,
      reason: `IMEI ${row.serial} given for ${old.serial} (${claim.claimNo})`,
      date: today(),
      refNo,
    });
    work.recalc(lot.stockSummaryId);
    unit = row;
  } else {
    const type = product?.serialType || "imei";
    const s = normSerial(serial);
    const s2 = normSerial(serial2) || null; // IMEI 2 of a dual-SIM device
    const err = formatError(s, type) || (s2 && formatError(s2, type));
    if (err) fail(err);
    if (s2 === s) fail("IMEI 1 and IMEI 2 are the same number");
    const taken = await existingErrors(tx, ctx.storeId, [s, s2].filter(Boolean), type);
    if (taken.length) fail(taken[0].error);
    unit = await tx.serialNumber.create({
      data: { serial: s, serial2: s2, productId: old.productId, stockId: null, purchasePrice: null, status: "sold", source: via, storeId: ctx.storeId, companyId: ctx.companyId },
    });
  }

  await tx.serialNumber.update({
    where: { id: unit.id },
    data: {
      status: "sold",
      invoiceId: old.invoiceId,
      customerId: old.customerId,
      soldAt: now.toISOString(),
      warrantyUntil: old.warrantyUntil ? toDate(old.warrantyUntil) : null, // the API reads dates as "YYYY-MM-DD"
      replacedFromId: old.id,
      claimId: claim.id,
    },
  });
  await tx.serialNumber.update({ where: { id: old.id }, data: { status: "defective", replacedById: unit.id, claimId: claim.id, adjustmentRef: refNo } });
  const saved = await tx.warrantyClaim.update({
    where: { id: claim.id },
    data: {
      status: "replaced",
      deliveredDate: toDate(now),
      replacementSerialId: unit.id,
      replacedVia: via,
      ...(note !== undefined ? { note: String(note || "").trim().slice(0, 1000) || null } : {}), // the claim's note as edited
    },
  });
  const from = REPLACE_VIA[via];
  await logEvents(tx, ctx, [
    { serialId: old.id, productId: old.productId, type: "replaced", refNo: claim.claimNo, claimId: claim.id, invoiceId: old.invoiceId, note: `Replaced by ${unit.serial} from ${from}${refNo ? ` (${refNo})` : ""}` },
    { serialId: unit.id, productId: unit.productId, type: "replacement", refNo: claim.claimNo, claimId: claim.id, invoiceId: old.invoiceId, note: `Given for ${old.serial} from ${from}` },
  ]);
  return { claim: saved, unit: { id: unit.id, serial: unit.serial }, old: { id: old.id, serial: old.serial }, refNo };
};

module.exports = { REPLACE_VIA, replaceUnit, lotOfUnit };
