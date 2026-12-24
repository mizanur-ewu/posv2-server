const { logger } = require("../utils/logger");
const { prisma } = require("../config/db");
const apiError = require("../utils/apiError");
const { r2, toDate, tenant, indexBy, pastDay } = require("../utils/helperFunction");
const { storeTransaction } = require("../utils/storeTransaction");
const { stockTotalsFrom } = require("../utils/stock/stockEntry");
const { supplierBalances } = require("../utils/stock/supplierBalance");

const supplierFields = (body) => {
  const clean = {
    name: String(body.name || "").trim(),
    phone: body.phone ? String(body.phone).trim() : null,
    email: body.email ? String(body.email).trim() : null,
    address: body.address ? String(body.address).trim() : null,
  };
  if (!clean.name) throw apiError.badRequest("Supplier name is required");
  // opening due: owed before using the app (negative = advance paid); only touched when sent
  if (body.openingDue !== undefined) {
    const due = r2(body.openingDue || 0);
    if (!Number.isFinite(due)) throw apiError.badRequest("Enter a valid opening due");
    if (due && !body.openingDate) throw apiError.badRequest("Select the date of the opening due");
    if (due) pastDay(body.openingDate);
    clean.openingDue = due;
    clean.openingDate = due ? toDate(body.openingDate) : null;
  }
  return clean;
};

exports.createSupplier = async (req, res, next) => {
  try {
    const clean = supplierFields(req.body);
    const supplier = await prisma.supplier.create({ data: { ...tenant(req), ...clean } });
    return res.status(201).json({ status: "success", message: "Supplier created successfully", data: supplier });
  } catch (error) {
    logger.error(`Supplier creation error: ${error.message}`);
    next(error);
  }
};

exports.updateSupplier = async (req, res, next) => {
  try {
    const id = req.params.id;
    if (!(await prisma.supplier.findFirst({ where: { id, storeId: req.storeId } }))) throw apiError.notFound("Supplier not found");
    const supplier = await prisma.supplier.update({ where: { id }, data: supplierFields(req.body) });
    return res.status(200).json({ status: "success", message: "Supplier updated successfully", data: supplier });
  } catch (error) {
    logger.error(`Supplier update error: ${error.message}`);
    next(error);
  }
};

/** Every supplier payment, newest first. */
exports.getSupplierPayments = async (req, res, next) => {
  try {
    const where = { storeId: req.storeId };
    const [payments, suppliers, stocks, users, methods] = await Promise.all([
      prisma.supplierPayment.findMany({ where, orderBy: [{ date: "desc" }, { createdAt: "desc" }] }),
      prisma.supplier.findMany({ where, select: { id: true, name: true } }),
      prisma.stock.findMany({ where, select: { id: true, code: true } }),
      prisma.user.findMany({ where, select: { id: true, name: true } }),
      prisma.paymentMethod.findMany(),
    ]);
    const S = indexBy(suppliers);
    const ST = indexBy(stocks);
    const U = indexBy(users);
    const M = indexBy(methods);
    const data = payments.map((p) => ({
      ...p,
      supplier: S.get(p.supplierId)?.name || "—",
      stockCode: ST.get(p.stockId)?.code || null,
      method: M.get(p.paymentMethodId)?.name,
      createdBy: U.get(p.createdById)?.name || "—",
    }));
    return res.status(200).json({ status: "success", data });
  } catch (error) {
    logger.error(`Supplier payments retrieval error: ${error.message}`);
    next(error);
  }
};

/** Value (with VAT) of each stock entry: Map stockId → total. `stocks` limits it to those entries. */
const stockEntryTotals = async (client, storeId, stocks) => {
  const lots = await client.stockDetails.findMany({
    where: { storeId, rootStockId: stocks ? { in: stocks.map((s) => s.id) } : { not: null } },
    select: { id: true, stockId: true, rootStockId: true, quantity: true, purchasePrice: true, sourceStockDetailsId: true, entryFactor: true, entryQty: true },
  });
  const lotsOf = new Map();
  lots.forEach((l) => {
    if (!lotsOf.has(l.rootStockId)) lotsOf.set(l.rootStockId, []);
    lotsOf.get(l.rootStockId).push(l);
  });
  return (s) => stockTotalsFrom({ stock: s, entryLots: lotsOf.get(s.id) || [], payments: [], returns: [] }).total;
};

/**
 * Purchase, returns, payments, due and advance per supplier (also used by the dashboard).
 * Comes from supplierBalances, like every other screen that shows a supplier's due.
 */
const supplierDueRows = async (client, storeId) => [...(await supplierBalances(client, storeId)).suppliers.values()];

/** Purchase, returns, payments and due per supplier. */
exports.getSupplierDues = async (req, res, next) => {
  try {
    const data = await supplierDueRows(prisma, req.storeId);
    return res.status(200).json({ status: "success", data });
  } catch (error) {
    logger.error(`Supplier dues retrieval error: ${error.message}`);
    next(error);
  }
};

/** One supplier's due and advance (due < 0: the supplier holds an advance). */
exports.getSupplierBalance = async (req, res, next) => {
  try {
    const row = (await supplierBalances(prisma, req.storeId, { supplierIds: [req.params.id] })).suppliers.get(req.params.id);
    if (!row) throw apiError.notFound("Supplier not found");
    const { id, name, opening, purchase, returned, paid, due, advance } = row;
    return res.status(200).json({ status: "success", data: { id, name, opening, purchase, returned, paid, due, advance } });
  } catch (error) {
    logger.error(`Supplier balance error: ${error.message}`);
    next(error);
  }
};

/**
 * Pay a supplier, against a stock entry (stockId) or against the old due.
 * Like "Collect due" for customers, the amount can't be more than what is owed: an entry's payment
 * at most its due, an old-due payment at most the supplier's due. Paying more than the supplier's
 * due is only taken when the user said so (advance: true) – the extra stays with the supplier as
 * an advance and pays the next stock entries.
 */
exports.addSupplierPayment = async (req, res, next) => {
  try {
    const { supplierId, stockId, amount, paymentMethodId, date, remark, advance } = req.body;
    const amt = r2(amount);
    if (!(amt > 0)) throw apiError.badRequest("Enter an amount");
    if (!paymentMethodId || !(await prisma.paymentMethod.findUnique({ where: { id: paymentMethodId } }))) {
      throw apiError.badRequest("Select a payment method");
    }
    const day = pastDay(date);
    // checked and saved under the store's lock: two payments at once can't both pay the same due
    const payment = await storeTransaction(req.storeId, async (tx) => {
      let supplier = supplierId || null;
      let stock = null;
      if (stockId) {
        stock = await tx.stock.findFirst({ where: { id: stockId, storeId: req.storeId } });
        if (!stock) throw apiError.notFound("Stock entry not found");
        supplier = stock.supplierId || supplier; // an entry's payment goes to the entry's supplier
      }
      if (supplier && !(await tx.supplier.findFirst({ where: { id: supplier, storeId: req.storeId } }))) {
        throw apiError.notFound("Supplier not found");
      }
      if (!supplier && !stockId) throw apiError.badRequest("Select a supplier");

      const bal = await supplierBalances(tx, req.storeId, stock && !stock.supplierId ? {} : { supplierIds: [supplier] });
      if (stock) {
        // what this entry still owes, after returns and older payments to the supplier
        const entryDue = r2(bal.entries.get(stock.id)?.due ?? 0);
        if (entryDue <= 0.004) throw apiError.badRequest(`${stock.code} is already paid`);
        if (amt > entryDue + 0.004) throw apiError.badRequest(`Amount is more than the due of ${stock.code} (${entryDue})`);
      } else {
        const due = r2(bal.suppliers.get(supplier)?.due ?? 0);
        if (amt > Math.max(0, due) + 0.004 && advance !== true) {
          throw apiError.badRequest(
            due > 0
              ? `Amount is more than the due (${due}). Tick "Keep the extra as advance" to pay more.`
              : `Nothing is due to this supplier${due < 0 ? ` (they already hold your advance of ${r2(-due)})` : ""}. Tick "Keep the extra as advance" to pay in advance.`,
          );
        }
      }

      return tx.supplierPayment.create({
        data: {
          ...tenant(req),
          supplierId: supplier,
          stockId: stockId || null,
          amount: amt,
          paymentMethodId,
          date: toDate(day),
          remark: remark || null,
          createdById: req.user.id,
        },
      });
    });
    return res.status(201).json({ status: "success", message: "Payment recorded successfully", data: payment });
  } catch (error) {
    logger.error(`Supplier payment error: ${error.message}`);
    next(error);
  }
};

/**
 * Change a supplier payment (amount, method, date, remark), e.g. from the supplier ledger. Same limits as
 * a new payment, counted without this payment: an entry's payment at most that entry's due, an old-due
 * payment above the supplier's due only with advance: true. A payment made in the stock entry form keeps
 * its remark (the entry's edit page finds it by that).
 */
exports.updateSupplierPayment = async (req, res, next) => {
  try {
    const { amount, paymentMethodId, date, remark, advance } = req.body;
    const amt = r2(amount);
    if (!(amt > 0)) throw apiError.badRequest("Enter an amount");
    if (!paymentMethodId || !(await prisma.paymentMethod.findUnique({ where: { id: paymentMethodId } }))) {
      throw apiError.badRequest("Select a payment method");
    }
    if (!date) throw apiError.badRequest("Select a date");
    const day = pastDay(date);
    let old = 0;
    const payment = await storeTransaction(req.storeId, async (tx) => {
      const p = await tx.supplierPayment.findFirst({ where: { id: req.params.id, storeId: req.storeId } });
      if (!p) throw apiError.notFound("Payment not found");
      old = r2(Number(p.amount));
      const bal = await supplierBalances(tx, req.storeId, p.stockId && !p.supplierId ? {} : { supplierIds: [p.supplierId] });
      if (p.stockId) {
        const stock = await tx.stock.findUnique({ where: { id: p.stockId }, select: { code: true } });
        const entryDue = r2((bal.entries.get(p.stockId)?.due ?? 0) + old);
        if (amt > entryDue + 0.004) throw apiError.badRequest(`Amount is more than the due of ${stock?.code || "the stock entry"} (${entryDue})`);
      } else {
        const due = r2((bal.suppliers.get(p.supplierId)?.due ?? 0) + old);
        if (amt > Math.max(0, due) + 0.004 && advance !== true) {
          throw apiError.badRequest(`Amount is more than the due (${Math.max(0, due)})`);
        }
      }
      const entryPayment = ["Paid with stock entry", "Paid while editing stock entry"].includes(p.remark);
      return tx.supplierPayment.update({
        where: { id: p.id },
        data: {
          amount: amt,
          paymentMethodId,
          date: toDate(day),
          ...(entryPayment ? {} : { remark: remark ? String(remark).trim() : null }),
        },
      });
    });
    logger.info(`Supplier payment ${payment.id} changed ${old} → ${amt} by ${req.user.id}`);
    return res.status(200).json({ status: "success", message: "Payment updated", data: payment });
  } catch (error) {
    logger.error(`Supplier payment update error: ${error.message}`);
    next(error);
  }
};

/** Delete a supplier payment: what it paid is owed again. */
exports.deleteSupplierPayment = async (req, res, next) => {
  try {
    const p = await prisma.supplierPayment.findFirst({ where: { id: req.params.id, storeId: req.storeId } });
    if (!p) throw apiError.notFound("Payment not found");
    await prisma.supplierPayment.delete({ where: { id: p.id } });
    logger.info(`Supplier payment ${p.id} (${p.amount}) deleted by ${req.user.id}`);
    return res.status(200).json({ status: "success", message: "Payment deleted", data: { id: p.id } });
  } catch (error) {
    logger.error(`Supplier payment delete error: ${error.message}`);
    next(error);
  }
};

module.exports.supplierDueRows = supplierDueRows;
module.exports.stockEntryTotals = stockEntryTotals;
