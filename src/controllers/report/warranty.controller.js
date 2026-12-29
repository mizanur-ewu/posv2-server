const dayjs = require("dayjs");
const { logger } = require("../../utils/logger");
const { prisma } = require("../../config/db");
const { r2, ymd, today, indexBy } = require("../../utils/helperFunction");
const { loadLookups } = require("../../utils/viewHelper");
const { periodOf } = require("./extra.controller");

const OPEN = ["received", "at_service", "ready"];
const daysBetween = (from, to) => Math.max(0, dayjs(to).diff(dayjs(from), "day"));

/**
 * Warranty report. ?from=&to=
 *  claims: taken in in the period, as they stand today
 *  replaced: customers who got a new unit in the period (also when it was taken in before), who gave it and what it cost
 *  products: the claims of the period per product, most claims first
 *  openNow: every claim still open today, whatever its date
 *
 * Cost: only a unit from shop stock costs the shop, its "warranty_replacement" adjustment. When the faulty unit goes back
 * to the supplier that same adjustment becomes a "supplier_return": then the cost is got back.
 */
exports.getWarrantyReport = async (req, res, next) => {
  try {
    const P = periodOf(req);
    const where = { storeId: req.storeId };
    const period = { gte: P.dFrom, lte: P.dTo };
    const [L, list, open] = await Promise.all([
      loadLookups(prisma, req.storeId),
      prisma.warrantyClaim.findMany({ where: { ...where, OR: [{ receivedDate: period }, { status: "replaced", deliveredDate: period }] }, orderBy: [{ receivedDate: "desc" }, { createdAt: "desc" }] }),
      prisma.warrantyClaim.findMany({ where: { ...where, status: { in: OPEN } }, select: { receivedDate: true, status: true } }),
    ]);
    const ids = (...keys) => [...new Set(list.flatMap((c) => keys.map((k) => c[k])).filter(Boolean))];
    const [units, invoices] = await Promise.all([
      prisma.serialNumber.findMany({ where: { ...where, id: { in: ids("serialId", "replacementSerialId") } }, select: { id: true, serial: true, serial2: true, status: true, adjustmentRef: true, claimId: true } }),
      prisma.salesInvoice.findMany({ where: { ...where, id: { in: ids("invoiceId") } }, select: { id: true, invoiceNo: true } }),
    ]);
    const U = indexBy(units);
    const I = indexBy(invoices);
    // the adjustment of the unit given: on the claim (no IMEI) or on the faulty unit
    const refOf = (c) => c.replacementRef || (U.get(c.serialId)?.claimId === c.id ? U.get(c.serialId).adjustmentRef : null);
    const refs = [...new Set(list.map(refOf).filter(Boolean))];
    const adjustments = refs.length
      ? await prisma.stockAdjustment.findMany({ where: { ...where, refNo: { in: refs }, OR: [{ adjustmentType: "warranty_replacement" }, { origin: "warranty_replacement" }] }, select: { refNo: true, amount: true, adjustmentType: true } })
      : [];

    const rows = list.map((c) => {
      const replaced = c.status === "replaced";
      const ref = replaced && c.replacedVia === "shop" ? refOf(c) : null;
      const mine = ref ? adjustments.filter((a) => a.refNo === ref) : [];
      const sum = (rowsOf) => r2(rowsOf.reduce((a, x) => a + x.amount, 0));
      const unit = U.get(c.serialId);
      const until = c.warrantyUntil ? ymd(c.warrantyUntil) : null;
      const received = ymd(c.receivedDate);
      const given = c.deliveredDate ? ymd(c.deliveredDate) : null;
      const back = c.serialId ? unit?.status === "supplier_returned" : !!c.faultySentDate;
      return {
        id: c.id,
        claimNo: c.claimNo,
        receivedDate: received,
        deliveredDate: given,
        days: daysBetween(received, given || today()),
        status: c.status,
        open: OPEN.includes(c.status),
        productId: c.productId,
        productName: c.productName,
        serial: unit?.serial || c.serial || null,
        serial2: unit?.serial2 || null,
        invoiceNo: I.get(c.invoiceId)?.invoiceNo || null,
        customerName: c.customerName,
        customerPhone: c.customerPhone,
        problem: c.problem,
        note: c.note,
        warrantyUntil: until,
        inWarranty: until ? until >= received : false, // on the day it was taken in
        replacedVia: replaced ? c.replacedVia : null,
        replacementSerial: replaced ? U.get(c.replacementSerialId)?.serial || null : null,
        cost: sum(mine),
        gotBack: sum(mine.filter((a) => a.adjustmentType === "supplier_return")),
        loss: sum(mine.filter((a) => a.adjustmentType !== "supplier_return")),
        faultySent: replaced && c.replacedVia ? back : null, // the faulty unit went back to the supplier
      };
    });

    const inPeriod = (d) => !!d && d >= P.from && d <= P.to;
    const claims = rows.filter((r) => inPeriod(r.receivedDate));
    const replaced = rows.filter((r) => r.status === "replaced" && inPeriod(r.deliveredDate)).sort((a, b) => b.deliveredDate.localeCompare(a.deliveredDate));

    const byProduct = new Map();
    claims.forEach((r) => {
      const key = r.productId || `name:${r.productName}`;
      if (!byProduct.has(key)) {
        const info = r.productId && L.products.has(r.productId) ? L.pInfo(r.productId) : {};
        byProduct.set(key, { key, productName: r.productName, category: info.category || "", subCategory: info.subCategory || "", brand: info.brand || "", claims: 0, open: 0, delivered: 0, replaced: 0, rejected: 0, loss: 0 });
      }
      const g = byProduct.get(key);
      g.claims += 1;
      g[r.open ? "open" : r.status] += 1;
      g.loss = r2(g.loss + r.loss);
    });

    const total = (k) => r2(replaced.reduce((a, r) => a + r[k], 0));
    const via = (v) => replaced.filter((r) => r.replacedVia === v).length;
    const oldest = open.reduce((a, c) => (!a || ymd(c.receivedDate) < a ? ymd(c.receivedDate) : a), null);
    return res.status(200).json({
      status: "success",
      data: {
        from: P.from,
        to: P.to,
        claims,
        replaced,
        products: [...byProduct.values()].sort((a, b) => b.claims - a.claims || b.loss - a.loss || a.productName.localeCompare(b.productName)),
        totals: {
          claims: claims.length,
          inWarranty: claims.filter((r) => r.inWarranty).length,
          replaced: replaced.length,
          shop: via("shop"),
          supplier: via("supplier"),
          brand: via("brand"),
          cost: total("cost"),
          gotBack: total("gotBack"),
          loss: total("loss"),
        },
        openNow: { count: open.length, ready: open.filter((c) => c.status === "ready").length, oldestDays: oldest ? daysBetween(oldest, today()) : 0 },
      },
    });
  } catch (error) {
    logger.error(`Warranty report error: ${error.message}`);
    next(error);
  }
};
