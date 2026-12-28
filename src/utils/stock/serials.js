const dayjs = require("dayjs");
const { toDate } = require("../helperFunction");
const { fail, lotAvailable, allocate } = require("./stockWork");

/**
 * IMEI / serial register for products with `trackSerial`.
 * Costing stays FIFO by lot; this register says which exact units are in the shop, sold to whom
 * (with warranty) or gone (damaged / lost / defective / back to supplier).
 *
 * One unit = one IMEI, and an IMEI is one unit for ever: a stock entry or count gain only ever creates
 * new units; an IMEI the shop already has (in stock, sold, defective …) is refused, never taken over.
 * Every unit that comes in has its IMEI (quantity = IMEI count). Units without an IMEI exist only from
 * before (opening stock, stock that was there when tracking was turned on): they are sold / taken out
 * without naming one while the product has such units in hand (see checkUnnamed).
 *
 * A dual-SIM device (product serialType "imei2") is still one unit: `serial` is IMEI 1, the number everything
 * links to, and `serial2` is its optional IMEI 2. Either number finds it, and neither may be on another unit.
 *
 * IMEIs are stored normalised (normSerial): no spaces or dashes, upper case. The database refuses any
 * other form (CHECK SerialNumber_serial_normalized), so the unique (storeId, serial) index is a unique
 * index on the normalised IMEI.
 */

/** IMEI / serial as stored: trimmed, no spaces or dashes, upper case. */
const normSerial = (s) => String(s ?? "").replace(/[\s-]+/g, "").toUpperCase();

/** "IMEI" or "Serial", by the product's identifier type. */
const idLabel = (type) => (type === "serial" ? "Serial" : "IMEI");

/**
 * Why a (normalised) identifier is not valid, or null. Any code of at least 4 characters is accepted, for an IMEI
 * too: its length is the shop's choice (the client only points out one that isn't a standard 15-digit IMEI).
 */
const formatError = (serial, type = "imei") => {
  if (!serial) return "Enter the IMEI / serial";
  return serial.length >= 4 ? null : `${type === "any" ? "IMEI / serial" : idLabel(type)} ${serial} is too short (at least 4 characters)`;
};

/** Typed / scanned serials → normalised, no blanks; a repeat is an error. */
const cleanSerials = (list, productName, type = "imei") => {
  const out = (Array.isArray(list) ? list : String(list || "").split(/[\n,;]+/)).map(normSerial).filter(Boolean);
  const seen = new Set();
  out.forEach((s) => {
    if (seen.has(s)) fail(`${productName ? `${productName}: ` : ""}${idLabel(type)} ${s} is entered twice`);
    seen.add(s);
  });
  return out;
};

/** Units coming in: "IMEI" or { serial, serial2 } each → [{ serial, serial2 }], normalised; any number given twice is an error. */
const cleanUnits = (list, productName, type = "imei") => {
  const units = (Array.isArray(list) ? list : String(list || "").split(/[\n,;]+/))
    .map((x) => (x && typeof x === "object" ? { serial: normSerial(x.serial), serial2: normSerial(x.serial2) || null } : { serial: normSerial(x), serial2: null }))
    .filter((u) => u.serial || u.serial2);
  units.forEach((u) => {
    if (!u.serial) fail(`${productName ? `${productName}: ` : ""}IMEI 2 ${u.serial2} has no IMEI 1`);
  });
  cleanSerials(numbersOf(units), productName, type);
  return units;
};

/** Every number of these units (IMEI 1 and IMEI 2). */
const numbersOf = (units) => units.flatMap((u) => [u.serial, u.serial2]).filter(Boolean);

/** Prisma filter: units whose IMEI 1 or IMEI 2 matches (a number, or a filter such as { in } / { contains }). */
const byImei = (match) => ({ OR: [{ serial: match }, { serial2: match }] });

/**
 * The lot a shop-stock unit leaves from: its own stock entry first (the lot with its own cost when the entry has
 * several), else any lot of its product (FEFO → FIFO).
 */
const lotOfUnit = async (work, unit) => {
  if (unit.stockId) {
    const lots = (await work.loadEntry(unit.stockId)).filter((l) => l.productId === unit.productId);
    const ownCost = unit.purchasePrice == null ? [] : lots.filter((l) => Math.abs(l.purchasePrice - unit.purchasePrice) < 0.005);
    const picks = allocate(ownCost, 1, lotAvailable) || allocate(lots, 1, lotAvailable);
    if (picks) return picks[0].lot;
  }
  const skus = await work.tx.stockSummary.findMany({ where: { ...work.where, productId: unit.productId }, select: { id: true } });
  await work.loadSkus(skus.map((s) => s.id));
  const picks = allocate(skus.flatMap((s) => work.skuLots(s.id)), 1, lotAvailable);
  if (!picks) fail(`${work.pName(unit.productId)}: no stock left to give`);
  return picks[0].lot;
};

/** Whole number of units. exact: one IMEI per unit; otherwise up to that many (the rest are old units without one). */
const needCount = (qty, serials, productName, { exact = false, type = "imei" } = {}) => {
  const q = Number(qty);
  if (!Number.isInteger(q)) fail(`${productName}: IMEI / serial products are counted in whole units`);
  if (exact ? serials.length !== q : serials.length > q) {
    fail(`${productName}: ${q} qty / ${serials.length} ${idLabel(type)}. Enter one ${idLabel(type)} for each unit`);
  }
};

const STATUS_TEXT = {
  in_stock: "In stock",
  sold: "Sold",
  damaged: "Damaged",
  lost: "Lost",
  supplier_returned: "Returned to supplier",
  defective: "Defective",
};
const pLabel = (p) => (p ? (p.variantName ? `${p.name} (${p.variantName})` : p.name) : "another product");

/** Units → "Xiaomi 4/64, Sold on IP-SI-00001" (what and where each one is), by unit id. */
const describeUnits = async (tx, storeId, rows) => {
  const ids = (k) => [...new Set(rows.map((r) => r[k]).filter(Boolean))];
  const [products, invoices] = await Promise.all([
    tx.product.findMany({ where: { storeId, id: { in: ids("productId") } }, select: { id: true, name: true, variantName: true } }),
    tx.salesInvoice.findMany({ where: { storeId, id: { in: ids("invoiceId") } }, select: { id: true, invoiceNo: true } }),
  ]);
  const map = new Map();
  rows.forEach((r) => {
    const p = products.find((x) => x.id === r.productId);
    const inv = invoices.find((x) => x.id === r.invoiceId);
    let where = STATUS_TEXT[r.status] || r.status;
    if (r.status === "sold" && inv) where = `Sold on ${inv.invoiceNo}`;
    map.set(r.id, `${pLabel(p)}, ${where}`);
  });
  return map;
};

/** "IMEI 1234 already exists (Xiaomi 4/64, Sold on IP-SI-00001)" for each IMEI of `list` the shop already has. */
const existingErrors = async (tx, storeId, list, type = "imei") => {
  if (!list.length) return [];
  const rows = await tx.serialNumber.findMany({ where: { storeId, ...byImei({ in: list }) } });
  if (!rows.length) return [];
  const where = await describeUnits(tx, storeId, rows);
  return rows.flatMap((r) =>
    numbersOf([r])
      .filter((s) => list.includes(s))
      .map((s) => ({ serial: s, error: `${idLabel(type)} ${s} already exists (${where.get(r.id)})` })),
  );
};

/** Write history rows for IMEI units (see SerialEvent). Each: { serialId?, productId?, type, refNo?, invoiceId?, claimId?, note?, at? } */
const logEvents = async (tx, ctx, events) => {
  const list = events.filter(Boolean);
  if (!list.length) return;
  await tx.serialEvent.createMany({
    data: list.map(({ at, ...e }) => ({
      storeId: ctx.storeId,
      companyId: ctx.companyId,
      userId: ctx.userId || null,
      serialId: e.serialId || null,
      productId: e.productId || null,
      type: e.type,
      refNo: e.refNo || null,
      invoiceId: e.invoiceId || null,
      claimId: e.claimId || null,
      note: e.note || null,
      ...(at ? { createdAt: dayjs(at).toISOString() } : {}),
    })),
  });
};

/**
 * `unnamed` units of a product leave without an IMEI: there must be that many units in hand that have
 * no IMEI in the register (stock in hand − in-stock IMEIs), else the IMEI of the others must be chosen.
 * Run before the lots are changed.
 */
const checkUnnamed = async (work, productId, unnamed) => {
  if (!(unnamed > 0)) return;
  const { tx } = work;
  const skus = await tx.stockSummary.findMany({ where: { ...work.where, productId }, select: { id: true } });
  await work.loadSkus(skus.map((s) => s.id));
  const inHand = skus.reduce((a, s) => a + work.skuLots(s.id).reduce((b, l) => b + Math.max(0, lotAvailable(l)), 0), 0);
  const withImei = await tx.serialNumber.count({ where: { ...work.where, productId, status: "in_stock" } });
  const free = Math.max(0, Math.round(inHand - withImei));
  if (unnamed > free) {
    fail(
      free > 0
        ? `${work.pName(productId)}: only ${free} old unit(s) have no IMEI / serial, scan or choose the IMEI of the others`
        : `${work.pName(productId)}: every unit in stock has an IMEI / serial, scan or choose which one`,
    );
  }
};

/**
 * New units come in (stock entry or a count gain): one IMEI per unit, each valid for the product's
 * identifier type, none the shop already has (whatever its status), none twice. Only creates units.
 * event: { type: "purchased" | "count_gain", refNo } for the history.
 */
const addSerials = async (tx, ctx, { product, serials, quantity, stockId = null, purchasePrice = null, adjustmentRef = null, event = null }) => {
  const type = product.serialType || "imei";
  const units = cleanUnits(serials, product.name, type);
  needCount(quantity, units, product.name, { exact: true, type });
  const list = numbersOf(units);
  const bad = list.map((s) => formatError(s, type)).filter(Boolean);
  if (bad.length) fail(`${product.name}: ${bad.slice(0, 5).join(" · ")}`);
  const taken = await existingErrors(tx, ctx.storeId, list, type);
  if (taken.length) fail(taken.slice(0, 5).map((t) => t.error).join(" · "));
  const now = Date.now();
  const rows = await tx.serialNumber.createManyAndReturn({
    // a millisecond apart: lists of units are in the order they were entered
    data: units.map((u, i) => ({ serial: u.serial, serial2: u.serial2, productId: product.id, stockId, purchasePrice, status: "in_stock", adjustmentRef, storeId: ctx.storeId, companyId: ctx.companyId, createdAt: new Date(now + i), updatedAt: new Date(now + i) })),
  });
  const created = units.map((u) => rows.find((r) => r.serial === u.serial));
  if (event) await logEvents(tx, ctx, created.map((r) => ({ serialId: r.id, productId: r.productId, type: event.type, refNo: event.refNo, note: event.note })));
  return created;
};

/** The in-stock serial rows for `serials` of one product; up to `quantity` of them (check the rest with checkUnnamed). */
const takeSerials = async (tx, ctx, { product, serials, quantity }) => {
  const list = cleanSerials(serials, product.name, product.serialType);
  needCount(quantity, list, product.name, { type: product.serialType });
  const rows = list.length ? await tx.serialNumber.findMany({ where: { storeId: ctx.storeId, ...byImei({ in: list }) } }) : [];
  const seen = new Set();
  for (const s of list) {
    const row = rows.find((r) => r.serial === s || r.serial2 === s);
    if (!row) fail(`IMEI / serial ${s} is not in the register`);
    if (row.productId !== product.id) fail(`IMEI / serial ${s} belongs to another product`);
    if (row.status !== "in_stock") fail(`IMEI / serial ${s} is not in stock (${STATUS_TEXT[row.status] || row.status})`);
    if (seen.has(row.id)) fail(`IMEI ${row.serial} and ${row.serial2} are the same device: enter it once`);
    seen.add(row.id);
  }
  return rows;
};

/**
 * Sold: link to the invoice and customer, start the warranty.
 * warrantyUntil: the last day ("YYYY-MM-DD" or null), or a function unit → last day (an edited sale's units keep theirs).
 */
const markSold = async (tx, rows, { invoiceId, customerId, soldAt, warrantyUntil }) => {
  const byEnd = new Map();
  rows.forEach((r) => {
    const end = (typeof warrantyUntil === "function" ? warrantyUntil(r) : warrantyUntil) || null;
    if (!byEnd.has(end)) byEnd.set(end, []);
    byEnd.get(end).push(r.id);
  });
  for (const [end, ids] of byEnd) {
    await tx.serialNumber.updateMany({
      where: { id: { in: ids } },
      data: { status: "sold", invoiceId, customerId: customerId || null, soldAt: dayjs(soldAt).toISOString(), warrantyUntil: end ? toDate(end) : null },
    });
  }
};

/** Back in stock (customer return, deleted sale, deleted adjustment). */
const backInStock = (tx, where) =>
  tx.serialNumber.updateMany({ where, data: { status: "in_stock", invoiceId: null, customerId: null, soldAt: null, warrantyUntil: null, adjustmentRef: null } });

const OUT_STATUS = { damage: "damaged", expired: "damaged", lost: "lost", supplier_return: "supplier_returned" };

/** Units leaving by an adjustment: damaged, lost or returned to the supplier. */
const markGone = async (tx, rows, type, refNo, ctx = null, label = null) => {
  await tx.serialNumber.updateMany({ where: { id: { in: rows.map((r) => r.id) } }, data: { status: OUT_STATUS[type] || "damaged", adjustmentRef: refNo } });
  if (ctx) await logEvents(tx, ctx, rows.map((r) => ({ serialId: r.id, productId: r.productId, type: type === "supplier_return" ? "sent_to_supplier" : "stock_out", refNo, note: label })));
};

module.exports = {
  normSerial,
  idLabel,
  formatError,
  cleanSerials,
  cleanUnits,
  numbersOf,
  byImei,
  lotOfUnit,
  needCount,
  describeUnits,
  existingErrors,
  logEvents,
  addSerials,
  takeSerials,
  markSold,
  backInStock,
  markGone,
  checkUnnamed,
  STATUS_TEXT,
};
