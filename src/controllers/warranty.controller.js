const dayjs = require("dayjs");
const { logger } = require("../utils/logger");
const { prisma } = require("../config/db");
const apiError = require("../utils/apiError");
const { storeTransaction } = require("../utils/storeTransaction");
const { toDate, tenant, ctxOf, indexBy, r2 } = require("../utils/helperFunction");
const { nextNo, stockTransaction } = require("../utils/stock/stockWork");
const { normSerial, byImei, formatError, existingErrors, idLabel, logEvents, STATUS_TEXT } = require("../utils/stock/serials");
const { replaceUnit } = require("../utils/stock/warranty");
const { returnDefective, faultySuppliers } = require("../utils/stock/adjustment");
const { unitsWithoutImei } = require("../utils/stock/sales");
const { lineTerms } = require("../utils/warrantyTerms");
const { searchWarranty } = require("../services/warrantySearch");
const { shopEvent, shopSmsSettings } = require("../services/sms/sms");

const CLAIM_STATUS = ["received", "at_service", "ready", "delivered", "replaced", "rejected"];
const OPEN = ["received", "at_service", "ready"];
const pLabel = (p) => (p ? (p.variantName ? `${p.name} (${p.variantName})` : p.name) : "—");

/**
 * Serial rows → with product name, stock entry, invoice, customer, warranty state and replacement links.
 * terms: a sold unit shows the warranty it was sold with (from its sale line), not the product's of now.
 */
const serialViews = async (storeId, rows, { terms = false } = {}) => {
  const ids = (k) => [...new Set(rows.map((r) => r[k]).filter(Boolean))];
  const [products, stocks, invoices, customers, linked, claims] = await Promise.all([
    prisma.product.findMany({ where: { storeId, id: { in: ids("productId") } }, select: { id: true, name: true, variantName: true, warrantyMonths: true, warrantyDays: true, warrantyBy: true, warrantyNote: true, serialType: true } }),
    prisma.stock.findMany({ where: { storeId, id: { in: ids("stockId") } }, select: { id: true, code: true, date: true, supplierId: true } }),
    prisma.salesInvoice.findMany({ where: { storeId, id: { in: ids("invoiceId") } }, select: { id: true, invoiceNo: true, soldDate: true } }),
    prisma.customer.findMany({ where: { storeId, id: { in: ids("customerId") } }, select: { id: true, name: true, phone: true } }),
    prisma.serialNumber.findMany({ where: { storeId, id: { in: [...ids("replacedFromId"), ...ids("replacedById")] } }, select: { id: true, serial: true } }),
    prisma.warrantyClaim.findMany({ where: { storeId, id: { in: ids("claimId") } }, select: { id: true, claimNo: true, replacedVia: true } }),
  ]);
  const P = indexBy(products);
  const S = indexBy(stocks);
  const I = indexBy(invoices);
  const C = indexBy(customers);
  const U = indexBy(linked);
  const W = indexBy(claims);
  const today = dayjs().format("YYYY-MM-DD");
  const lines = terms && invoices.length ? await prisma.invoiceDetails.findMany({ where: { storeId, salesInvoiceId: { in: invoices.map((i) => i.id) }, productId: { in: ids("productId") } }, orderBy: { line: "asc" } }) : [];
  const warrantyOf = (r) => {
    const p = P.get(r.productId);
    const line = lines.find((d) => d.salesInvoiceId === r.invoiceId && d.productId === r.productId);
    const w = line ? lineTerms(line, p, I.get(r.invoiceId).soldDate, r) : null;
    if (!w) return { warrantyMonths: p?.warrantyMonths || 0, warrantyDays: p?.warrantyDays || 0, warrantyBy: p?.warrantyBy || null, warrantyNote: p?.warrantyNote || null };
    return { warrantyMonths: w.months, warrantyDays: w.days, warrantyBy: w.by, warrantyNote: w.note, warrantyChanged: w.changed };
  };
  return rows.map((r) => ({
    ...r,
    ...warrantyOf(r),
    productName: pLabel(P.get(r.productId)),
    serialType: P.get(r.productId)?.serialType || "imei",
    stockCode: S.get(r.stockId)?.code || null,
    receivedDate: S.get(r.stockId)?.date || null,
    invoiceNo: I.get(r.invoiceId)?.invoiceNo || null,
    customerName: C.get(r.customerId)?.name || (r.invoiceId ? "Walk-in customer" : null),
    customerPhone: C.get(r.customerId)?.phone || null,
    inWarranty: r.status === "sold" && !!r.warrantyUntil && r.warrantyUntil >= today,
    // warranty replacement: "Replacement for <old IMEI> (claim WC-…)" / "Replaced by <new IMEI>"
    replacedFrom: r.replacedFromId ? { id: r.replacedFromId, serial: U.get(r.replacedFromId)?.serial || null } : null,
    replacedBy: r.replacedById ? { id: r.replacedById, serial: U.get(r.replacedById)?.serial || null } : null,
    claimNo: W.get(r.claimId)?.claimNo || null,
    replacedVia: r.source || (r.claimId ? W.get(r.claimId)?.replacedVia || null : null),
  }));
};

/**
 * History of each unit, oldest first: the stored events, plus what older units have no event for
 * (bought on its stock entry, sold on its invoice, claims taken in before the history was kept).
 */
const timelines = async (storeId, views, claims) => {
  const ids = views.map((v) => v.id);
  if (!ids.length) return new Map();
  const events = await prisma.serialEvent.findMany({ where: { storeId, serialId: { in: ids } }, orderBy: { createdAt: "asc" } });
  const users = await prisma.user.findMany({ where: { id: { in: [...new Set(events.map((e) => e.userId).filter(Boolean))] } }, select: { id: true, name: true } });
  const Us = indexBy(users);
  const map = new Map();
  views.forEach((v) => {
    const list = events
      .filter((e) => e.serialId === v.id)
      .map((e) => ({ id: e.id, type: e.type, at: e.createdAt, refNo: e.refNo, note: e.note, by: Us.get(e.userId)?.name || null }));
    if (!list.some((e) => ["purchased", "count_gain", "replacement"].includes(e.type))) {
      list.push(v.stockId ? { id: `p-${v.id}`, type: "purchased", at: v.receivedDate || v.createdAt, refNo: v.stockCode, note: null } : { id: `a-${v.id}`, type: "added", at: v.createdAt, refNo: v.adjustmentRef, note: null });
    }
    if (v.invoiceId && v.invoiceNo && !v.replacedFromId && !list.some((e) => e.type === "sold" && e.refNo === v.invoiceNo)) {
      list.push({ id: `s-${v.id}`, type: "sold", at: v.soldAt, refNo: v.invoiceNo, note: null });
    }
    claims
      .filter((c) => c.serialId === v.id)
      .forEach((c) => {
        if (!list.some((e) => e.type === "claim_opened" && e.refNo === c.claimNo)) list.push({ id: `c-${c.id}`, type: "claim_opened", at: c.receivedDate, refNo: c.claimNo, note: c.problem });
        const closed = ["delivered", "rejected", "replaced"].includes(c.status);
        if (c.status !== "received" && !list.some((e) => (e.type === "claim_status" || e.type === "replaced") && e.refNo === c.claimNo)) {
          list.push({ id: `cs-${c.id}`, type: "claim_status", at: (closed && c.deliveredDate) || c.updatedAt, refNo: c.claimNo, note: c.status });
        }
      });
    list.sort((a, b) => dayjs(a.at).valueOf() - dayjs(b.at).valueOf());
    map.set(v.id, list);
  });
  return map;
};

/** Find a unit by IMEI / serial (exact first, then "contains"), with its claims and history. */
exports.lookup = async (req, res, next) => {
  try {
    const q = normSerial(req.query.q);
    if (q.length < 3) throw apiError.badRequest("Type at least 3 characters of the IMEI / serial");
    const where = { storeId: req.storeId };
    let rows = await prisma.serialNumber.findMany({ where: { ...where, ...byImei(q) } });
    if (!rows.length) rows = await prisma.serialNumber.findMany({ where: { ...where, ...byImei({ contains: q }) }, take: 20 });
    const views = await serialViews(req.storeId, rows, { terms: true });
    const claims = rows.length ? await prisma.warrantyClaim.findMany({ where: { ...where, serialId: { in: rows.map((r) => r.id) } }, orderBy: { createdAt: "desc" } }) : [];
    const history = await timelines(req.storeId, views, claims);
    return res.status(200).json({
      status: "success",
      data: views.map((v) => ({ ...v, claims: claims.filter((c) => c.serialId === v.id), history: history.get(v.id) || [] })),
    });
  } catch (error) {
    next(error);
  }
};

/** Find a warranty by IMEI, invoice, customer, product or claim number. ?q= → { rows, more, limit } (see services/warrantySearch) */
exports.search = async (req, res, next) => {
  try {
    return res.status(200).json({ status: "success", data: await searchWarranty(req.storeId, req.query.q) });
  } catch (error) {
    next(error);
  }
};

/** The IMEI register. ?productId= ?status= ?q= */
exports.listSerials = async (req, res, next) => {
  try {
    const where = { storeId: req.storeId };
    if (req.query.productId) where.productId = req.query.productId;
    if (req.query.status) where.status = req.query.status;
    if (req.query.q && normSerial(req.query.q)) Object.assign(where, byImei({ contains: normSerial(req.query.q) }));
    const rows = await prisma.serialNumber.findMany({ where, orderBy: { updatedAt: "desc" }, take: 2000 });
    return res.status(200).json({ status: "success", data: await serialViews(req.storeId, rows) });
  } catch (error) {
    next(error);
  }
};

/**
 * Check IMEIs before they are saved as new units (stock entry chips, count gain, replacement IMEI).
 * Body: { productId, serials: [...] } → [{ input, serial, error }] per IMEI: format (by the product's
 * identifier type), entered twice, or already in the shop ("IMEI 1234 already exists (Xiaomi 4/64, Sold on IP-SI-00001)").
 * The same rules run again when the entry is saved.
 */
exports.checkSerials = async (req, res, next) => {
  try {
    const product = req.body.productId ? await prisma.product.findFirst({ where: { storeId: req.storeId, id: req.body.productId }, select: { serialType: true } }) : null;
    const type = product?.serialType || "imei";
    const inputs = (Array.isArray(req.body.serials) ? req.body.serials : []).slice(0, 500);
    const list = inputs.map((s) => ({ input: String(s ?? ""), serial: normSerial(s) }));
    const taken = await existingErrors(prisma, req.storeId, [...new Set(list.map((x) => x.serial).filter(Boolean))], type);
    const seen = new Set();
    const data = list.map((x) => {
      let error = formatError(x.serial, type);
      if (!error && seen.has(x.serial)) error = `${idLabel(type)} ${x.serial} is entered twice`;
      if (!error) error = taken.find((t) => t.serial === x.serial)?.error || null;
      seen.add(x.serial);
      return { ...x, error };
    });
    return res.status(200).json({ status: "success", data });
  } catch (error) {
    next(error);
  }
};

/**
 * Correct the numbers of a unit, whatever its status. Body: { serial } (IMEI 1, never empty) and / or { serial2 } (IMEI 2,
 * empty removes it). The sale, customer, warranty and claims are linked by the unit's id, so they stay; its claims show
 * the corrected IMEI 1. The old and new number go into the unit's history.
 */
exports.updateSerial = async (req, res, next) => {
  try {
    const data = await storeTransaction(req.storeId, async (tx) => {
      const unit = await tx.serialNumber.findFirst({ where: { storeId: req.storeId, id: req.params.id } });
      if (!unit) throw apiError.notFound("IMEI / serial not found");
      const product = await tx.product.findFirst({ where: { storeId: req.storeId, id: unit.productId }, select: { serialType: true } });
      const type = product?.serialType || "imei";
      const next1 = req.body.serial === undefined ? unit.serial : normSerial(req.body.serial);
      const next2 = req.body.serial2 === undefined ? unit.serial2 : normSerial(req.body.serial2) || null;
      if (next1 === unit.serial && next2 === unit.serial2) return unit;
      const err = formatError(next1, type) || (next2 && formatError(next2, type));
      if (err) throw apiError.badRequest(err);
      if (next1 === next2) throw apiError.badRequest("IMEI 1 and IMEI 2 are the same number");
      const fresh = [next1, next2].filter((x) => x && x !== unit.serial && x !== unit.serial2);
      const [taken] = await existingErrors(tx, req.storeId, fresh, type);
      if (taken) throw apiError.badRequest(taken.error);
      const saved = await tx.serialNumber.update({ where: { id: unit.id }, data: { serial: next1, serial2: next2 } });
      const change = (from, to) => [from, to || "—"].filter(Boolean).join(" → ");
      const event = { serialId: unit.id, productId: unit.productId };
      if (next1 !== unit.serial) await tx.warrantyClaim.updateMany({ where: { storeId: req.storeId, serialId: unit.id }, data: { serial: next1 } });
      await logEvents(tx, ctxOf(req), [
        next1 !== unit.serial && { ...event, type: "imei_changed", note: change(unit.serial, next1) },
        next2 !== unit.serial2 && { ...event, type: "imei2_set", note: change(unit.serial2, next2) },
      ]);
      return saved;
    });
    return res.status(200).json({ status: "success", message: "IMEI / serial saved", data });
  } catch (error) {
    next(error);
  }
};

/** In-stock serials of a product (POS, stock-out and warranty replacement pickers). */
exports.available = async (req, res, next) => {
  try {
    if (!req.query.productId) throw apiError.badRequest("Select a product");
    const rows = await prisma.serialNumber.findMany({
      where: { storeId: req.storeId, productId: req.query.productId, status: "in_stock" },
      orderBy: { createdAt: "asc" },
      select: { id: true, serial: true, serial2: true, stockId: true, createdAt: true },
    });
    return res.status(200).json({ status: "success", data: rows });
  } catch (error) {
    next(error);
  }
};

/** Serials sold on an invoice (customer return picker), each with the condition it comes back in by default. */
exports.soldOnInvoice = async (req, res, next) => {
  try {
    const where = { storeId: req.storeId };
    const rows = await prisma.serialNumber.findMany({
      where: { ...where, invoiceId: req.params.invoiceId },
      orderBy: { serial: "asc" },
      select: { id: true, serial: true, serial2: true, productId: true, status: true, warrantyUntil: true, replacedFromId: true, replacedById: true },
    });
    const claims = rows.length
      ? await prisma.warrantyClaim.findMany({ where: { ...where, serialId: { in: rows.map((r) => r.id) }, status: { in: [...OPEN, "replaced"] } }, select: { serialId: true, claimNo: true, status: true } })
      : [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const rootOf = (r) => {
      let u = r;
      for (let i = 0; i < 10 && u.replacedFromId && byId.has(u.replacedFromId); i += 1) u = byId.get(u.replacedFromId);
      return u;
    };
    const data = rows.map((r) => {
      const claim = claims.find((c) => c.serialId === r.id);
      return {
        ...r,
        lineProductId: rootOf(r).productId, // a warranty replacement is returned on the line of the unit it replaced
        replacementFor: r.replacedFromId ? byId.get(r.replacedFromId)?.serial || null : null,
        claimNo: claim?.claimNo || null,
        claimStatus: claim?.status || null,
        defaultCondition: claim ? "defective" : "good",
      };
    });
    return res.status(200).json({ status: "success", data });
  } catch (error) {
    next(error);
  }
};

/* ---------------- warranty claims ---------------- */
/** Claims → with who took it in, the units, the product's IMEI type and the sale (list, slip). */
const claimViews = async (storeId, rows) => {
  const ids = (...keys) => [...new Set(rows.flatMap((r) => keys.map((k) => r[k])).filter(Boolean))];
  const [users, units, products, invoices] = await Promise.all([
    prisma.user.findMany({ where: { storeId }, select: { id: true, name: true } }),
    prisma.serialNumber.findMany({ where: { storeId, id: { in: ids("replacementSerialId", "serialId") } }, select: { id: true, serial: true, serial2: true, productId: true, status: true, warrantyUntil: true } }),
    prisma.product.findMany({ where: { storeId, id: { in: ids("productId") } }, select: { id: true, serialType: true, trackSerial: true } }),
    prisma.salesInvoice.findMany({ where: { storeId, id: { in: ids("invoiceId") } }, select: { id: true, invoiceNo: true, soldDate: true } }),
  ]);
  const U = indexBy(users);
  const S = indexBy(units);
  const P = indexBy(products);
  const I = indexBy(invoices);
  return rows.map((r) => ({
    ...r,
    createdBy: U.get(r.createdById)?.name || "—",
    unitStatus: S.get(r.serialId)?.status || null, // the unit taken in, as it is now (null: not in the register)
    serial2: S.get(r.serialId)?.serial2 || null,
    replacementSerial: S.get(r.replacementSerialId)?.serial || null,
    serialType: P.get(r.productId)?.serialType || "imei", // for the replacement IMEI box
    trackSerial: !!P.get(r.productId)?.trackSerial,
    onSale: !r.serialId && !!r.productId && I.has(r.invoiceId), // a product without IMEI, claimed on its sale: it can be replaced too
    invoiceNo: I.get(r.invoiceId)?.invoiceNo || null,
    soldDate: I.get(r.invoiceId)?.soldDate || null,
    warrantyUntil: r.warrantyUntil || S.get(r.serialId)?.warrantyUntil || null,
  }));
};

exports.listClaims = async (req, res, next) => {
  try {
    const where = { storeId: req.storeId };
    if (req.query.status === "open") where.status = { in: OPEN };
    else if (CLAIM_STATUS.includes(req.query.status)) where.status = req.query.status;
    const rows = await prisma.warrantyClaim.findMany({ where, orderBy: { createdAt: "desc" }, take: 1000 });
    return res.status(200).json({ status: "success", data: await claimViews(req.storeId, rows) });
  } catch (error) {
    next(error);
  }
};

/** A product without IMEI, claimed on its sale: never more open claims than units the customer still has. */
const checkUnitsLeft = async (client, storeId, { invoiceId, productId, productName }, exceptId) => {
  const held = await unitsWithoutImei(client, { storeId }, { invoiceId, productId });
  if (!held) throw apiError.badRequest(`${productName}: the customer has no unit left from this sale`);
  const open = await client.warrantyClaim.findMany({ where: { storeId, invoiceId, productId, serialId: null, status: { in: OPEN }, ...(exceptId ? { id: { not: exceptId } } : {}) }, select: { claimNo: true } });
  if (open.length >= held) throw apiError.conflict(`Already taken in: claim ${open.map((c) => c.claimNo).join(", ")} is still open.`);
};

/**
 * One device, one open claim: a new claim (or one opened again) waits until the last one is delivered, replaced or not
 * covered. `c`: { serialId, serial }; a device that is not in the register is matched by the number typed.
 */
const checkNoOpenClaim = async (client, storeId, c, exceptId) => {
  if (!c.serialId && c.invoiceId && c.productId) return checkUnitsLeft(client, storeId, c, exceptId);
  if (!c.serialId && !c.serial) return; // no number: nothing to compare
  const open = await client.warrantyClaim.findFirst({
    where: { storeId, status: { in: OPEN }, ...(c.serialId ? { serialId: c.serialId } : { serialId: null, serial: c.serial }), ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { claimNo: true },
  });
  if (open) throw apiError.conflict(`Already taken in: claim ${open.claimNo} is still open.`);
};

/**
 * Take a unit in for warranty. Body: { serial | serialId, problem, customerName?, customerPhone?, receivedDate?, note? }.
 * A unit in the register must be sold (not in stock, defective …). One not in the register (bought elsewhere, or
 * before IMEI tracking) can be taken in anyway with productName; its IMEI, if given, must look like one.
 * A product sold without IMEI: { invoiceId, productId, problem, … }, the line it was sold on.
 */
exports.createClaim = async (req, res, next) => {
  try {
    const b = req.body;
    const problem = String(b.problem || "").trim();
    if (!problem) throw apiError.badRequest("Write the problem");
    const where = { storeId: req.storeId };
    const typed = b.serial ? normSerial(b.serial) : "";
    let serial = null;
    if (b.serialId) serial = await prisma.serialNumber.findFirst({ where: { ...where, id: b.serialId } });
    else if (typed) serial = await prisma.serialNumber.findFirst({ where: { ...where, ...byImei(typed) } });
    if (b.serialId && !serial) throw apiError.notFound("IMEI / serial not found");
    // sold without an IMEI: the product on its invoice, with the warranty it was sold with
    let sale = null;
    let until = serial?.warrantyUntil || null;
    if (!serial && b.invoiceId) {
      sale = await prisma.salesInvoice.findFirst({ where: { ...where, id: String(b.invoiceId) }, select: { id: true, soldToId: true, soldDate: true, details: { where: { productId: String(b.productId || "") }, orderBy: { line: "asc" }, take: 1 } } });
      if (!sale) throw apiError.notFound("Invoice not found");
      if (!sale.details.length) throw apiError.badRequest("Choose the product on this invoice");
    }
    if (serial && serial.status !== "sold") {
      throw apiError.badRequest(`IMEI ${serial.serial} is ${(STATUS_TEXT[serial.status] || serial.status).toLowerCase()}, not sold, so it can't be taken in for warranty`);
    }
    if (!serial && typed) {
      const err = formatError(typed, "any");
      if (err) throw apiError.badRequest(err);
    }
    const productId = serial?.productId || sale?.details[0].productId || null;
    const customerId = serial ? serial.customerId : sale?.soldToId || null;
    const product = productId ? await prisma.product.findFirst({ where: { ...where, id: productId } }) : null;
    const customer = customerId ? await prisma.customer.findFirst({ where: { ...where, id: customerId } }) : null;
    if (sale) until = lineTerms(sale.details[0], product, sale.soldDate).until;
    const productName = product ? pLabel(product) : String(b.productName || "").trim();
    if (!productName) throw apiError.badRequest("Enter the IMEI / serial, or the product name");
    const ctx = ctxOf(req);
    const claim = await prisma.$transaction(async (tx) => {
      // the claim number is taken first: it holds the shop's counter, so two saves at once can't both pass the check
      const claimNo = await nextNo(tx, ctx, "WC");
      await checkNoOpenClaim(tx, req.storeId, { serialId: serial?.id, serial: typed, invoiceId: sale?.id, productId, productName });
      const saved = await tx.warrantyClaim.create({
        data: {
          ...tenant(req),
          claimNo,
          serialId: serial?.id || null,
          serial: serial?.serial || typed || null,
          productId: product?.id || null,
          productName,
          invoiceId: serial?.invoiceId || sale?.id || null,
          warrantyUntil: until ? toDate(until) : null,
          customerName: String(b.customerName || customer?.name || "").trim() || null,
          customerPhone: String(b.customerPhone || customer?.phone || "").trim() || null,
          problem,
          status: "received",
          receivedDate: toDate(b.receivedDate || dayjs()),
          note: b.note ? String(b.note).trim() : null,
          createdById: req.user.id,
        },
      });
      if (serial) await logEvents(tx, ctx, [{ serialId: serial.id, productId: serial.productId, type: "claim_opened", refNo: saved.claimNo, claimId: saved.id, invoiceId: serial.invoiceId, note: problem.slice(0, 200) }]);
      return saved;
    });
    const [data] = await claimViews(req.storeId, [claim]);
    return res.status(201).json({ status: "success", message: `Claim ${claim.claimNo} saved`, data });
  } catch (error) {
    logger.error(`Warranty claim error: ${error.message}`);
    next(error);
  }
};

/**
 * "Ready to collect" SMS for a claim that just became ready. Returns "queued", "skipped" (no balance, wrong number) or
 * null (turned off, no phone, or the same message already went today: Ready pressed again).
 */
const readySms = async (req, claim) => {
  if (!claim.customerPhone) return null;
  const store = await prisma.store.findUnique({ where: { id: req.storeId }, select: { smsSettings: true } });
  const s = shopSmsSettings(store);
  if (!s.events.warranty_ready) return null;
  const again = await prisma.smsLog.findFirst({ where: { storeId: req.storeId, type: "warranty_ready", message: { contains: claim.claimNo }, status: { not: "skipped" }, createdAt: { gte: dayjs().startOf("day").toDate() } }, select: { id: true } });
  if (again) return null;
  const row = await shopEvent(req.storeId, "warranty_ready", claim.customerPhone, {
    customer: claim.customerName || (s.language === "bn" ? "গ্রাহক" : "customer"),
    product: claim.productName,
    claim: claim.claimNo,
  });
  return row?.status || null;
};

/**
 * Move a claim on: status, note. Delivered / replaced / rejected sets the delivered date.
 * A replaced claim is closed (its status stays). "Replaced" for a unit in the register goes through
 * POST /claims/:id/replace, which hands over the new unit, and so does a product without IMEI claimed on its sale;
 * here only for a unit not in the register. Ready: the customer gets the "ready to collect" SMS if the shop turned it on.
 */
exports.updateClaim = async (req, res, next) => {
  try {
    const c = await prisma.warrantyClaim.findFirst({ where: { id: req.params.id, storeId: req.storeId } });
    if (!c) throw apiError.notFound("Claim not found");
    const data = {};
    const status = req.body.status;
    if (status && status !== c.status) {
      if (!CLAIM_STATUS.includes(status)) throw apiError.badRequest("Select a status");
      if (c.status === "replaced") throw apiError.badRequest(`${c.claimNo} is replaced, so its status can't change`);
      if (status === "replaced" && (c.serialId || (c.invoiceId && c.productId))) throw apiError.badRequest("Choose the unit the customer gets: use Replace");
      if (OPEN.includes(status) && !OPEN.includes(c.status)) {
        // opened again: same rules as a new claim
        const unit = c.serialId ? await prisma.serialNumber.findFirst({ where: { storeId: req.storeId, id: c.serialId }, select: { status: true } }) : null;
        if (unit && unit.status !== "sold") throw apiError.badRequest(`IMEI ${c.serial} is ${(STATUS_TEXT[unit.status] || unit.status).toLowerCase()}, not sold, so ${c.claimNo} can't be opened again`);
        await checkNoOpenClaim(prisma, req.storeId, c, c.id);
      }
      data.status = status;
      data.deliveredDate = ["delivered", "replaced", "rejected"].includes(status) ? toDate(req.body.deliveredDate || dayjs()) : null;
    }
    if (req.body.note !== undefined) data.note = req.body.note ? String(req.body.note).trim() : null;
    if (req.body.problem !== undefined && String(req.body.problem).trim()) data.problem = String(req.body.problem).trim();
    const saved = await prisma.$transaction(async (tx) => {
      const out = await tx.warrantyClaim.update({ where: { id: c.id }, data });
      if (data.status && c.serialId) {
        // note: the new status (received, at_service, ready, delivered, rejected)
        await logEvents(tx, ctxOf(req), [{ serialId: c.serialId, productId: c.productId, type: "claim_status", refNo: c.claimNo, claimId: c.id, note: data.status }]);
      }
      return out;
    });
    const sms = data.status === "ready" ? await readySms(req, saved) : null;
    const [view] = await claimViews(req.storeId, [saved]);
    return res.status(200).json({ status: "success", message: "Claim updated", data: { ...view, sms } });
  } catch (error) {
    next(error);
  }
};

/** Replace the unit of a claim. Body: { via: shop | supplier | brand, serialId | serial, serial2?, allowOtherProduct?, note? } (see replaceUnit). */
exports.replaceClaim = async (req, res, next) => {
  try {
    const result = await stockTransaction(ctxOf(req), (work) => replaceUnit(work, req.params.id, req.body || {}));
    return res.status(200).json({
      status: "success",
      message: result.old ? `${result.claim.claimNo} replaced: ${result.unit.serial} given for ${result.old.serial}` : `${result.claim.claimNo} replaced: ${result.claim.productName}`,
      data: { ...result, claim: (await claimViews(req.storeId, [result.claim]))[0] },
    });
  } catch (error) {
    logger.error(`Warranty replace error: ${error.message}`);
    next(error);
  }
};

/* ---------------- defective units (back to the supplier) ---------------- */

/**
 * Defective units: returned faulty by a customer, or replaced under warranty. With the loss booked on each and its supplier.
 * Faulty units without IMEI (replaced on a claim, not sent back yet) come after them: { kind: "claim", claimId, … }.
 */
exports.listDefective = async (req, res, next) => {
  try {
    const where = { storeId: req.storeId };
    const rows = await prisma.serialNumber.findMany({ where: { ...where, status: "defective" }, orderBy: { updatedAt: "desc" }, take: 2000 });
    const views = await serialViews(req.storeId, rows);
    const refs = [...new Set(rows.map((r) => r.adjustmentRef).filter(Boolean))];
    const [losses, stocks, suppliers] = await Promise.all([
      refs.length ? prisma.stockAdjustment.findMany({ where: { ...where, refNo: { in: refs }, adjustmentType: { in: ["defective", "warranty_replacement"] } }, select: { refNo: true, amount: true, adjustmentType: true, date: true } }) : [],
      prisma.stock.findMany({ where: { ...where, id: { in: [...new Set(rows.map((r) => r.stockId).filter(Boolean))] } }, select: { id: true, supplierId: true } }),
      prisma.supplier.findMany({ where, select: { id: true, name: true } }),
    ]);
    const St = indexBy(stocks);
    const Su = indexBy(suppliers);
    const data = views.map((v) => {
      const mine = losses.filter((a) => a.refNo === v.adjustmentRef);
      const supplierId = St.get(v.stockId)?.supplierId || null;
      return {
        ...v,
        loss: r2(mine.reduce((a, x) => a + x.amount, 0)),
        lossType: mine[0]?.adjustmentType || null,
        lossDate: mine[0]?.date || null,
        supplierId,
        supplierName: Su.get(supplierId)?.name || null,
      };
    });
    const claims = await prisma.warrantyClaim.findMany({ where: { ...where, status: "replaced", serialId: null, replacedVia: { not: null }, faultySentDate: null }, orderBy: { updatedAt: "desc" }, take: 2000 });
    const claimRefs = claims.map((c) => c.replacementRef).filter(Boolean);
    const [claimLosses, from, list] = await Promise.all([
      claimRefs.length ? prisma.stockAdjustment.findMany({ where: { ...where, refNo: { in: claimRefs }, adjustmentType: "warranty_replacement" }, select: { refNo: true, amount: true, date: true } }) : [],
      faultySuppliers(prisma, where, claims),
      claimViews(req.storeId, claims),
    ]);
    const faulty = list.map((c) => {
      const mine = claimLosses.filter((a) => a.refNo === c.replacementRef);
      const supplierId = from.get(c.id) || null;
      return {
        id: c.id,
        kind: "claim",
        claimId: c.id,
        claimNo: c.claimNo,
        serial: null,
        productId: c.productId,
        productName: c.productName,
        customerName: c.customerName,
        invoiceNo: c.invoiceNo,
        replacedVia: c.replacedVia,
        problem: c.problem,
        updatedAt: c.updatedAt,
        loss: r2(mine.reduce((a, x) => a + x.amount, 0)),
        lossType: mine.length ? "warranty_replacement" : null,
        lossDate: mine[0]?.date || c.deliveredDate || null,
        supplierId,
        supplierName: Su.get(supplierId)?.name || null,
      };
    });
    return res.status(200).json({ status: "success", data: [...data, ...faulty] });
  } catch (error) {
    next(error);
  }
};

/** Send defective units back to the supplier. Body: { serials: [...], claimIds: [...], supplierId?, reason?, date? } */
exports.returnDefective = async (req, res, next) => {
  try {
    const result = await stockTransaction(ctxOf(req), (work) => returnDefective(work, req.body || {}));
    return res.status(200).json({ status: "success", message: `${result.count} unit(s) sent back to the supplier`, data: result });
  } catch (error) {
    logger.error(`Defective return error: ${error.message}`);
    next(error);
  }
};
