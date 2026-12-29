const dayjs = require("dayjs");
const { logger } = require("../../utils/logger");
const { prisma } = require("../../config/db");
const apiError = require("../../utils/apiError");
const { r2, toDate, indexBy } = require("../../utils/helperFunction");
const { loadLookups, skuViews, invoiceViews, lineRevenues } = require("../../utils/viewHelper");
const { salesWithLines } = require("../../utils/salesRows");
const { moneyMoves } = require("../../utils/money");
const { periodOf, canOpen, lowStock, LOSS_TYPES } = require("./dashboard.controller");

/** Which kinds of money each line of "Money in and out" is made of. Same keys as cashFlow.lines. */
const MONEY_KINDS = {
  collected: ["sale", "due_collection"],
  sr_deposit: ["sr_deposit"],
  staff: ["staff_payment", "staff_advance"],
  refunded: ["refund"],
  expense: ["expense"],
  supplier: ["supplier_payment"],
};

/** The records of the dates, as { from, to } filters for @db.Date and DateTime columns. */
const rangesOf = (P) => ({ dates: { gte: toDate(P.from), lte: toDate(P.to) }, times: { gte: P.from.toDate(), lte: P.to.toDate() } });

const DETAILS = {
  /** The sales of the dates with every part of their figures. ?channel= &customerId= */
  sales: async ({ storeId, P, query }) => {
    const [L, list] = await Promise.all([loadLookups(prisma, storeId), salesWithLines(storeId, rangesOf(P).times, { channel: query.channel || null })]);
    const invs = await invoiceViews(prisma, L, query.customerId ? list.filter((i) => i.soldToId === query.customerId) : list);
    return invs.map((i) => {
      const netAfterReturn = r2(i.totalAmount - i.returnedAmount);
      return {
        id: i.id,
        invoiceId: i.id,
        invoiceNo: i.invoiceNo,
        date: i.soldDate,
        channel: i.channel,
        customer: i.customer,
        gross: i.subtotal,
        discount: r2(i.totalDiscount - (i.roundOff || 0)),
        roundOff: i.roundOff || 0,
        extraCharge: i.extraCharge || 0,
        vat: i.vatAmount,
        vatAfterReturn: r2(netAfterReturn - i.profit - i.cost),
        net: i.totalAmount,
        returned: i.returnedAmount,
        netAfterReturn,
        collected: r2(i.totalPaid - i.refundedAmount),
        due: i.totalDue,
        cost: i.cost,
        profit: i.profit,
      };
    });
  },

  /** The sales of one product (at one price) in the dates, after returns. ?skuId= */
  product: async ({ storeId, P, query }) => {
    const [L, list] = await Promise.all([loadLookups(prisma, storeId), salesWithLines(storeId, rangesOf(P).times)]);
    return list
      .map((i) => {
        const revs = lineRevenues(i);
        const row = { id: i.id, invoiceId: i.id, invoiceNo: i.invoiceNo, date: i.soldDate, customer: L.cName(i.soldToId), qty: 0, amount: 0, cost: 0, mine: false };
        i.details.forEach((d, n) => {
          if (d.stockSummaryId !== query.skuId) return;
          const net = d.salesQuantity - d.returnedQuantity;
          row.mine = true;
          row.qty += net;
          row.amount += revs[n];
          row.cost += net * d.purchasePrice;
        });
        return row;
      })
      .filter((x) => x.mine)
      .map(({ mine, ...x }) => ({ ...x, amount: r2(x.amount), profit: r2(x.amount - x.cost) }));
  },

  /** Every payment customers made in the dates, also the cash an SR took in the field. ?methodId= */
  received: async ({ storeId, P, query }) => {
    const [L, pays] = await Promise.all([
      loadLookups(prisma, storeId),
      prisma.customerPayment.findMany({
        where: { storeId, date: rangesOf(P).dates, ...(query.methodId ? { paymentMethodId: String(query.methodId) } : {}) },
        include: { invoice: { select: { invoiceNo: true, soldToId: true } } },
        orderBy: [{ date: "desc" }, { createdAt: "desc" }],
      }),
    ]);
    return pays.map((p) => ({
      id: p.id,
      date: p.date,
      what: p.dueCollection ? "Due collected" : "Sale payment",
      invoiceId: p.salesInvoiceId,
      ref: p.invoice?.invoiceNo,
      party: L.cName(p.customerId || p.invoice?.soldToId),
      method: L.paymentMethods.get(p.paymentMethodId)?.name || "Cash",
      amount: p.amount,
    }));
  },

  /** The lines of the cash book behind "Money in and out" (every method). ?line= one of MONEY_KINDS, or all of them the role may see */
  money: async ({ storeId, P, query, opens }) => {
    const seen = Object.keys(MONEY_KINDS).filter((k) => opens.money[k] && (!query.line || query.line === k));
    const kinds = seen.flatMap((k) => MONEY_KINDS[k]);
    const lines = await moneyMoves(prisma, storeId, { from: P.from.format("YYYY-MM-DD"), to: P.to.format("YYYY-MM-DD") });
    return lines
      .filter((l) => kinds.includes(l.kind))
      .map((l) => ({ id: l.id, date: l.date, what: l.label, invoiceId: l.invoiceId || null, ref: l.ref, party: l.party, note: l.note, method: l.method, amount: r2(l.in - l.out) }))
      .reverse();
  },

  /** Unpaid sales as they stand now, oldest first. ?customerId= (or "walkin") &over30=1 */
  due: async ({ storeId, query }) => {
    const who = query.customerId === "walkin" ? { soldToId: null } : query.customerId ? { soldToId: String(query.customerId) } : {};
    const [L, list] = await Promise.all([
      loadLookups(prisma, storeId),
      prisma.salesInvoice.findMany({ where: { storeId, totalDue: { gt: 0 }, ...who }, select: { id: true, invoiceNo: true, soldDate: true, soldToId: true, totalAmount: true, returnedAmount: true, totalDue: true }, orderBy: { soldDate: "asc" } }),
    ]);
    const now = dayjs();
    return list
      .map((i) => ({ id: i.id, invoiceId: i.id, invoiceNo: i.invoiceNo, date: i.soldDate, days: now.diff(dayjs(i.soldDate), "day"), customer: L.cName(i.soldToId), phone: L.customers.get(i.soldToId)?.phone || null, total: r2(i.totalAmount - i.returnedAmount), due: i.totalDue }))
      .filter((i) => !query.over30 || i.days > 30);
  },

  /** Products out of stock (?state=out) or running low now. */
  stock: async ({ storeId, query }) => {
    const L = await loadLookups(prisma, storeId, { lots: true });
    return lowStock(skuViews(L))
      .filter((s) => (query.state === "out" ? s.stockQuantity <= 0 : s.stockQuantity > 0))
      .map((s) => ({ id: s.id, productName: s.productName, category: s.category, subCategory: s.subCategory, brand: s.brand, unit: s.unit, sellingPrice: s.sellingPrice, stockQuantity: s.stockQuantity, issuedQuantity: s.issuedQuantity }));
  },

  /** Orders the SRs took in the dates. */
  orders: async ({ storeId, P }) => {
    const [L, list] = await Promise.all([
      loadLookups(prisma, storeId),
      prisma.salesOrder.findMany({ where: { storeId, orderDate: rangesOf(P).times }, select: { id: true, orderNo: true, orderDate: true, customerId: true, srId: true, status: true, totalAmount: true }, orderBy: { orderDate: "desc" } }),
    ]);
    return list.map((o) => ({ id: o.id, no: o.orderNo, date: o.orderDate, customer: L.cName(o.customerId), employee: L.eName(o.srId), status: o.status, amount: o.totalAmount }));
  },

  /** Sales outs made in the dates (?state=out) or the ones whose sales return was done in them. */
  trips: async ({ storeId, P, query }) => {
    const R = rangesOf(P);
    const out = query.state === "out";
    const [L, list] = await Promise.all([
      loadLookups(prisma, storeId),
      prisma.productIssue.findMany({
        where: { storeId, ...(out ? { date: R.dates } : { status: "settled", settledAt: R.times }) },
        select: { id: true, issueNo: true, type: true, employeeId: true, date: true, settledAt: true, status: true, totalSales: true, cashCollected: true, totalExpense: true, cashShortExcess: true },
        orderBy: out ? [{ date: "desc" }, { issueNo: "desc" }] : { settledAt: "desc" },
      }),
    ]);
    return list.map((i) => ({ id: i.id, no: i.issueNo, type: i.type, date: out ? i.date : i.settledAt, employee: L.eName(i.employeeId), status: i.status, sales: i.totalSales, collected: i.cashCollected, expense: i.totalExpense, cash: i.cashShortExcess }));
  },

  /** Stock adjustments of the dates. ?type= one type, or "loss" = what the stock loss is made of (a count gain takes off from it) */
  adjustments: async ({ storeId, P, query }) => {
    const loss = query.type === "loss";
    const [L, list] = await Promise.all([
      loadLookups(prisma, storeId),
      prisma.stockAdjustment.findMany({ where: { storeId, date: rangesOf(P).dates }, orderBy: [{ date: "desc" }, { createdAt: "desc" }] }),
    ]);
    const mine = list.filter((a) => (loss ? LOSS_TYPES.includes(a.adjustmentType) || a.adjustmentType === "count_gain" : a.adjustmentType === query.type));
    const lots = indexBy(await prisma.stockDetails.findMany({ where: { id: { in: [...new Set(mine.map((a) => a.stockDetailsId))] } }, select: { id: true, productId: true } }));
    return mine.map((a) => {
      const p = L.pInfo(lots.get(a.stockDetailsId)?.productId || L.skus.get(a.stockSummaryId)?.productId);
      return { id: a.id, ref: a.refNo, date: a.date, type: a.adjustmentType, productName: p.productName, unit: p.unit, qty: a.quantity, reason: a.reason, amount: loss && a.adjustmentType === "count_gain" ? -a.amount : a.amount };
    });
  },
};

/** Which part of `canOpen` lets a role see each list. */
const allowed = (what, query, opens) => {
  if (what === "money") return query.line ? !!opens.money[query.line] : Object.values(opens.money).some(Boolean);
  if (what === "received") return opens.money.collected;
  if (what === "product") return opens.sales;
  if (what === "orders" || what === "trips") return opens.dealer;
  return !!opens[what];
};

/**
 * GET /dashboard/details?what=&from=&to=… → the records behind one figure of the dashboard, so that their total is
 * that figure. A role only gets the lists it could also open elsewhere (canOpen).
 */
exports.getDashboardDetails = async (req, res, next) => {
  try {
    const what = String(req.query.what || "");
    if (!Object.hasOwn(DETAILS, what)) throw apiError.badRequest("Unknown list");
    const opens = canOpen(req);
    if (!allowed(what, req.query, opens)) throw apiError.forbidden("You do not have permission to see this");
    const data = await DETAILS[what]({ storeId: req.storeId, P: periodOf(req), query: req.query, opens });
    return res.status(200).json({ status: "success", results: data.length, data });
  } catch (error) {
    logger.error(`Dashboard details error: ${error.message}`);
    next(error);
  }
};
