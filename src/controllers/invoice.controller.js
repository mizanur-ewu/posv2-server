const dayjs = require("dayjs");
const { logger } = require("../utils/logger");
const { prisma } = require("../config/db");
const apiError = require("../utils/apiError");
const { shopEvent } = require("../services/sms/sms");
const { r2, r6, ctxOf, boolParam } = require("../utils/helperFunction");
const { roleCan } = require("../utils/permissions");
const { factorOf } = require("../utils/units");
const { stockTransaction, lotAvailable } = require("../utils/stock/stockWork");
const { storeTransaction } = require("../utils/storeTransaction");
const { createInvoice, updateInvoice, receivePayment, deleteInvoice } = require("../utils/stock/sales");
const { loadLookups, invoiceViews } = require("../utils/viewHelper");
const { couponForSale } = require("../services/coupon");
const installment = require("../services/installment/installment");
const { sendPlanSms } = require("../services/installment/sms");

const INVOICE_LIST = { details: true };
const INVOICE_FULL = { details: { orderBy: { line: "asc" } }, payments: { orderBy: { line: "asc" } } };

/** One invoice in its detail shape (lines, grouped lines, payments, returns). */
const invoiceDetailView = async (client, storeId, id) => {
  const inv = await client.salesInvoice.findFirst({ where: { id, storeId }, include: INVOICE_FULL });
  if (!inv) return null;
  const L = await loadLookups(client, storeId);
  const view = (await invoiceViews(client, L, [inv], { withDetails: true }))[0];
  // late fees paid on an installment sale: part of the bill, but not given back with the goods (see createReturn)
  const plan = await client.installmentPlan.findUnique({ where: { salesInvoiceId: id }, select: { fees: true } });
  return { ...view, lateFeePaid: plan ? installment.paidFees(plan.fees) : 0 };
};

/** Sales history. Filters: channel, customerId, from, to, dueOnly. */
exports.getAllInvoices = async (req, res, next) => {
  try {
    const { channel, customerId, from, to, dueOnly } = req.query;
    const where = { storeId: req.storeId };
    if (channel) where.channel = channel;
    if (customerId) where.soldToId = customerId;
    if (from || to) {
      where.soldDate = {};
      if (from) where.soldDate.gte = dayjs(from).startOf("day").toDate();
      if (to) where.soldDate.lte = dayjs(to).endOf("day").toDate();
    }
    if (boolParam(dueOnly)) where.totalDue = { gt: 0 };
    // the app always asks for dates or one customer; without either, years of sales would hold up every other shop
    const everything = !from && !to && !customerId && !where.totalDue;

    const [L, invoices] = await Promise.all([
      loadLookups(prisma, req.storeId),
      prisma.salesInvoice.findMany({ where, include: INVOICE_LIST, orderBy: { soldDate: "desc" }, ...(everything ? { take: 2000 } : {}) }),
    ]);
    const data = await invoiceViews(prisma, L, invoices, { withLocks: true });
    return res.status(200).json({ status: "success", results: data.length, data });
  } catch (error) {
    logger.error(`Invoices retrieval error: ${error.message}`);
    next(error);
  }
};

exports.getInvoiceById = async (req, res, next) => {
  try {
    const data = await invoiceDetailView(prisma, req.storeId, req.params.id);
    if (!data) throw apiError.notFound("Invoice not found");
    return res.status(200).json({ status: "success", data });
  } catch (error) {
    logger.error(`Invoice retrieval error: ${error.message}`);
    next(error);
  }
};

/** Find an invoice by its number (customer returns). null when there is none. */
exports.getInvoiceByNo = async (req, res, next) => {
  try {
    const no = String(req.params.no || "").trim();
    const inv = await prisma.salesInvoice.findFirst({
      where: { storeId: req.storeId, invoiceNo: { equals: no, mode: "insensitive" } },
      select: { id: true },
    });
    const data = inv ? await invoiceDetailView(prisma, req.storeId, inv.id) : null;
    return res.status(200).json({ status: "success", data });
  } catch (error) {
    logger.error(`Invoice lookup error: ${error.message}`);
    next(error);
  }
};

/**
 * Lines whose price was changed to less than the average cost of the SKU's stock (per product unit).
 * Lines at the SKU's own price are left alone (a discount SKU can be meant to sell below cost).
 */
const belowCostLines = async (storeId, lines) => {
  const ids = [...new Set(lines.map((l) => l.skuId).filter(Boolean))];
  if (!ids.length) return [];
  const [skus, lots] = await Promise.all([
    prisma.stockSummary.findMany({
      where: { storeId, id: { in: ids } },
      select: { id: true, sellingPrice: true, product: { select: { name: true, variantName: true, unit: { select: { code: true } } } } },
    }),
    prisma.stockDetails.findMany({ where: { storeId, stockSummaryId: { in: ids }, status: "active" } }),
  ]);
  const out = [];
  lines.forEach((l) => {
    const sku = skus.find((s) => s.id === l.skuId);
    if (!sku) return;
    const own = lots.filter((x) => x.stockSummaryId === sku.id && lotAvailable(x) > 0);
    const q = own.reduce((a, x) => a + lotAvailable(x), 0);
    if (!(q > 0)) return;
    const cost = own.reduce((a, x) => a + lotAvailable(x) * x.purchasePrice, 0) / q;
    let price = null; // per product unit
    if (l.saleUnitCode) {
      const f = factorOf(l.saleUnitCode, sku.product?.unit?.code);
      if (f && l.salePrice != null) price = Number(l.salePrice) / f;
    } else if (l.unitPrice != null) price = Number(l.unitPrice);
    if (price === null || Math.abs(r6(price) - r6(sku.sellingPrice)) < 0.000002) return;
    if (price < cost - 0.005) {
      const name = [sku.product?.name, sku.product?.variantName].filter(Boolean).join(" ");
      out.push({ skuId: sku.id, name, price: r2(price), cost: r2(cost) });
    }
  });
  return out;
};

/**
 * Checks of a POS bill before it is saved: a changed price or a discount needs those rights on the POS page,
 * and a price below cost must be confirmed. original (editing a sale): the sale as it was – its own prices and
 * a discount up to what it had are not counted as changes.
 */
const posGuard = async (req, { lines, billDiscount, confirmBelowCost }, original = null) => {
  if (!Array.isArray(lines) || !lines.length) throw apiError.badRequest("Invoice has no lines");
  const canPrice = roleCan(req.role, req.subscription, "pos", "changePrice");
  const canDiscount = roleCan(req.role, req.subscription, "pos", "discount");
  const discount = Number(billDiscount || 0) + lines.reduce((a, l) => a + (Number(l.discount) || 0), 0);
  if (!canDiscount && discount > 0 && !(original && discount <= original.totalDiscount + 0.001)) {
    throw apiError.forbidden("You can't give a discount");
  }
  // prices the sale already had (editing): "sku|price" and "sku|unit|salePrice"
  const keep = new Set((original?.details || []).map((d) => (d.saleUnitCode ? `${d.stockSummaryId}|${d.saleUnitCode}|${r6(d.salePrice)}` : `${d.stockSummaryId}|${r2(d.unitPrice)}`)));
  const kept = (l) => keep.has(l.saleUnitCode ? `${l.skuId}|${l.saleUnitCode}|${r6(l.salePrice)}` : `${l.skuId}|${r2(l.unitPrice)}`);
  if (!canPrice) {
    const skus = await prisma.stockSummary.findMany({
      where: { storeId: req.storeId, id: { in: lines.map((l) => l.skuId) } },
      select: { id: true, sellingPrice: true, product: { select: { unit: { select: { code: true } } } } },
    });
    const changed = lines.some((l) => {
      const sku = skus.find((s) => s.id === l.skuId);
      if (!sku || kept(l)) return false;
      if (l.saleUnitCode) {
        // a price per gram / ton … must be the shelf price converted (0.072 per gram for 72/kg)
        if (l.salePrice == null) return false;
        const f = factorOf(l.saleUnitCode, sku.product?.unit?.code);
        return f === null || Math.abs(r6(l.salePrice) - r6(sku.sellingPrice * f)) > 0.0000015;
      }
      return l.unitPrice != null && r2(l.unitPrice) !== r2(sku.sellingPrice);
    });
    if (changed) throw apiError.forbidden("You can't change the price");
  }
  // a price changed to below what the stock cost is only taken once the cashier confirmed it
  if (confirmBelowCost !== true) {
    const below = await belowCostLines(req.storeId, lines);
    if (below.length) {
      const b = below[0];
      throw apiError.badRequest(`${b.name}: price ${b.price} is below the cost ${b.cost}. Confirm to sell below cost.`);
    }
  }
};

/** Shop option "Sellers can change the warranty" is off: only the Admin role gives another warranty than the product's. */
const warrantyFixed = (store, role) => store?.sellerWarranty === false && !role?.system;

/** POS sale. Changing a price or giving a discount needs those rights on the POS page. */
exports.createPosInvoice = async (req, res, next) => {
  try {
    const { soldToId, lines = [], billDiscount = 0, vatPercent = 0, payments = [] } = req.body;
    await posGuard(req, req.body);

    const store = await prisma.store.findUnique({ where: { id: req.storeId }, select: { allowDue: true, sellerWarranty: true } });
    // installment sale (optional body.installment): needs its own right; what is not paid now goes on the plan
    const inst = req.body.installment && typeof req.body.installment === "object" ? req.body.installment : null;
    if (inst && !roleCan(req.role, req.subscription, "installments", "create")) throw apiError.forbidden("You can't sell on installments");
    let plan = null;
    let invoice = await stockTransaction(ctxOf(req), async (work) => {
      // coupon (optional): {} without one, so the sale is saved exactly as before
      const coupon = await couponForSale(work.tx, req.storeId, { ...req.body, customerId: soldToId });
      const inv = await createInvoice(work, {
        channel: "pos",
        wholeTaka: true,
        allowDue: inst ? true : store?.allowDue !== false,
        soldToId: soldToId || null,
        lines,
        billDiscount: Number(billDiscount) || 0,
        vatPercent: Number(vatPercent) || 0,
        payments: Array.isArray(payments) ? payments : [],
        warrantyFixed: warrantyFixed(store, req.role),
        ...coupon,
      });
      if (!inst) return inv;
      const made = await installment.createPlan(work.tx, ctxOf(req), inv.id, inst);
      plan = made;
      return { ...inv, ...made.invoice };
    });
    const data = await invoiceDetailView(prisma, req.storeId, invoice.id);
    if (plan) {
      data.installmentPlan = { id: plan.plan.id, planNo: plan.plan.planNo };
      sendPlanSms(req.storeId, { plan: plan.plan, view: installment.viewOf(plan.plan, plan.invoice, plan.settings), createdById: req.user.id });
    }
    logger.info(`POS invoice ${invoice.invoiceNo} created by ${req.user.id}${plan ? ` on installments (${plan.plan.planNo})` : ""}`);
    // thank-you SMS to a known customer (only if the shop turned it on; queued, never blocks the sale)
    if (invoice.soldToId) {
      const c = await prisma.customer.findUnique({ where: { id: invoice.soldToId }, select: { name: true, phone: true } });
      if (c?.phone) {
        // products as sold: 500 gram × 0.072 when sold in another unit, else the product's own unit and price
        const items = (data?.grouped || []).map((g) =>
          g.saleUnitCode
            ? { name: g.productName, qty: g.saleQty, unit: g.saleUnitName, price: g.salePrice, total: g.total }
            : { name: g.productName, qty: g.quantity, unit: g.unit, price: g.unitPrice, total: g.total },
        );
        shopEvent(req.storeId, "sale", c.phone, { customer: c.name, invoice: invoice.invoiceNo, amount: invoice.totalAmount, paid: invoice.totalPaid, due: invoice.totalDue, items });
      }
    }
    return res.status(201).json({ status: "success", message: `Invoice ${invoice.invoiceNo} saved`, data });
  } catch (error) {
    logger.error(`POS invoice error: ${error.message}`);
    next(error);
  }
};

/**
 * Edit a POS sale (Sales History → Edit, which opens it on the POS page). Same body as a new POS sale.
 * The sale keeps its number and date; its old goods go back to stock and the new lines are sold in their place.
 */
exports.updatePosInvoice = async (req, res, next) => {
  try {
    const original = await prisma.salesInvoice.findFirst({ where: { id: req.params.id, storeId: req.storeId }, include: { details: true } });
    if (!original) throw apiError.notFound("Invoice not found");
    if (await prisma.installmentPlan.findUnique({ where: { salesInvoiceId: original.id }, select: { id: true } })) {
      throw apiError.badRequest("This is an installment sale, so it can't be edited. Use a customer return or change the plan instead.");
    }
    await posGuard(req, req.body, original);
    const { soldToId, lines = [], billDiscount = 0, vatPercent = 0, payments = [] } = req.body;
    const store = await prisma.store.findUnique({ where: { id: req.storeId }, select: { allowDue: true, sellerWarranty: true } });
    const invoice = await stockTransaction(ctxOf(req), async (work) => {
      // coupon (optional): this sale doesn't count against its limits, and a coupon it already had stays valid
      const coupon = await couponForSale(work.tx, req.storeId, { ...req.body, customerId: soldToId, excludeInvoiceId: original.id, keepId: original.couponId });
      return updateInvoice(work, req.params.id, {
        allowDue: store?.allowDue !== false,
        soldToId: soldToId || null,
        lines,
        billDiscount: Number(billDiscount) || 0,
        vatPercent: Number(vatPercent) || 0,
        payments: Array.isArray(payments) ? payments : [],
        warrantyFixed: warrantyFixed(store, req.role),
        ...coupon,
      });
    });
    const data = await invoiceDetailView(prisma, req.storeId, invoice.id);
    logger.info(`POS invoice ${invoice.invoiceNo} edited by ${req.user.id}`);
    return res.status(200).json({ status: "success", message: `Invoice ${invoice.invoiceNo} updated`, data });
  } catch (error) {
    logger.error(`POS invoice edit error: ${error.message}`);
    next(error);
  }
};

/** Receive due on one invoice. */
exports.receivePayment = async (req, res, next) => {
  try {
    const inv = await storeTransaction(req.storeId, (tx) => receivePayment(tx, ctxOf(req), req.params.id, req.body));
    return res.status(200).json({ status: "success", message: "Payment received", data: inv });
  } catch (error) {
    logger.error(`Invoice payment error: ${error.message}`);
    next(error);
  }
};

/** Delete a POS sale for good (stock goes back to its lots). */
exports.deleteInvoice = async (req, res, next) => {
  try {
    // an installment sale can go only while no installment was taken on it (the plan goes with it)
    const plan = await prisma.installmentPlan.findUnique({ where: { salesInvoiceId: req.params.id }, select: { planNo: true, storeId: true } });
    if (plan && plan.storeId === req.storeId) {
      const taken = await prisma.customerPayment.count({ where: { salesInvoiceId: req.params.id, dueCollection: true } });
      if (taken) throw apiError.badRequest("Installments were already collected on this sale, so it can't be deleted. Cancel the plan or make a return instead.");
    }
    const result = await stockTransaction(ctxOf(req), (work) => deleteInvoice(work, req.params.id));
    logger.info(`Invoice ${result.invoiceNo} deleted by ${req.user.id}`);
    return res.status(200).json({ status: "success", message: `${result.invoiceNo} deleted`, data: result });
  } catch (error) {
    logger.error(`Invoice delete error: ${error.message}`);
    next(error);
  }
};

module.exports.invoiceDetailView = invoiceDetailView;
