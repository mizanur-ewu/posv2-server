const { r2 } = require("../helperFunction");
const { stockTotalsFrom, returnValue } = require("./stockEntry");

/**
 * Where every supplier and every stock entry stands, worked out in one place. Supplier dues,
 * the stock list, the purchases report, the supplier ledger, the dashboard and the payment checks
 * all read it, so they always show the same numbers.
 *
 *  - A payment saved with a stock entry (stockId) pays that entry; a return to the supplier takes
 *    goods off the entry they came from, with the entry's VAT (it was bought with VAT, so it is credited with VAT).
 *  - A payment against the old due, a supplier's opening advance and anything paid over an entry's
 *    total go into one pot. The pot clears the opening due first, then the oldest open stock
 *    entries (FIFO) – the same way a customer's due collection clears the oldest invoices.
 *  - What is still in the pot after that is an advance the supplier holds (due < 0).
 *
 * The supplier's due is always opening + purchases − returns − payments; the allocation only
 * decides which entries that money paid for.
 *
 * opts.supplierIds: only these suppliers (and their entries). Without it: the whole shop,
 * entries without a supplier included.
 *
 * Returns {
 *   suppliers: Map supplierId → { ...supplier, opening, purchase, returned, paid, due, advance, entries, openingLeft },
 *   entries:   Map stockId → { subtotal, vat, total, lines, returned, paidWithEntry, paidFromOldDue, paid, due },
 *   stocks, lots   (what was loaded, for callers that need more)
 * }
 */
const supplierBalances = async (client, storeId, opts = {}) => {
  const ids = opts.supplierIds ? [...new Set(opts.supplierIds.filter(Boolean))] : null;
  const supWhere = ids ? { storeId, id: { in: ids } } : { storeId };
  const [suppliers, stocks] = await Promise.all([
    client.supplier.findMany({ where: supWhere, orderBy: { name: "asc" } }),
    client.stock.findMany({ where: ids ? { storeId, supplierId: { in: ids } } : { storeId } }),
  ]);
  const stockIds = stocks.map((s) => s.id);
  const lots = stockIds.length
    ? await client.stockDetails.findMany({
        where: { storeId, rootStockId: { in: stockIds } },
        select: { id: true, stockId: true, rootStockId: true, quantity: true, purchasePrice: true, sourceStockDetailsId: true, entryFactor: true, entryQty: true },
      })
    : [];
  const lotIds = lots.map((l) => l.id);
  const [payments, returns] = await Promise.all([
    client.supplierPayment.findMany({
      where: ids ? { storeId, OR: [{ supplierId: { in: ids } }, ...(stockIds.length ? [{ stockId: { in: stockIds } }] : [])] } : { storeId },
    }),
    client.stockAdjustment.findMany({
      where: ids
        ? { storeId, adjustmentType: "supplier_return", OR: [{ supplierId: { in: ids } }, ...(lotIds.length ? [{ stockDetailsId: { in: lotIds } }] : [])] }
        : { storeId, adjustmentType: "supplier_return" },
      select: { id: true, stockDetailsId: true, supplierId: true, amount: true },
    }),
  ]);
  return allocate({ suppliers, stocks, lots, payments, returns, onlySuppliers: ids });
};

/** The pure part of supplierBalances (everything loaded already). */
const allocate = ({ suppliers, stocks, lots, payments, returns, onlySuppliers }) => {
  const stockById = new Map(stocks.map((s) => [s.id, s]));
  const lotsOf = new Map();
  const rootOfLot = new Map();
  lots.forEach((l) => {
    if (!lotsOf.has(l.rootStockId)) lotsOf.set(l.rootStockId, []);
    lotsOf.get(l.rootStockId).push(l);
    rootOfLot.set(l.id, l.rootStockId);
  });
  const keep = (supplierId) => !onlySuppliers || onlySuppliers.includes(supplierId);

  // money that belongs to a supplier but is not tied to one of its entries: the supplier's pot
  const pot = new Map(suppliers.map((s) => [s.id, 0]));
  const addPot = (supplierId, amount) => {
    if (supplierId && pot.has(supplierId)) pot.set(supplierId, r2(pot.get(supplierId) + amount));
  };

  // 1) each entry: its value, what was returned from it and what was paid with it
  const entries = new Map();
  stocks.forEach((s) => {
    const t = stockTotalsFrom({ stock: s, entryLots: lotsOf.get(s.id) || [], payments: [], returns: [] });
    entries.set(s.id, { subtotal: t.subtotal, vat: t.vat, total: t.total, lines: t.lines, returned: 0, back: 0, paidWithEntry: 0, paidFromOldDue: 0, left: t.total });
  });
  const sameSupplier = (a, b) => (a || null) === (b || null);

  // added up unrounded and rounded once, so sending a whole entry back takes off exactly its total
  const valueOf = new Map(); // return → what it takes off the supplier's due
  returns.forEach((a) => {
    const stock = stockById.get(rootOfLot.get(a.stockDetailsId));
    const e = stock && entries.get(stock.id);
    // a return pays down the entry it came from when it went back to that entry's supplier
    const own = !!e && sameSupplier(a.supplierId, stock.supplierId);
    const value = own ? returnValue(a.amount, stock) : a.amount;
    valueOf.set(a, value);
    if (e) e.returned += value;
    if (own) e.back += value;
    else addPot(a.supplierId, a.amount);
  });
  entries.forEach((e) => {
    e.returned = r2(e.returned);
    e.left = r2(e.left - e.back);
  });
  payments.forEach((p) => {
    const stock = p.stockId ? stockById.get(p.stockId) : null;
    const e = stock && entries.get(stock.id);
    if (e && (!stock.supplierId || sameSupplier(p.supplierId, stock.supplierId))) {
      e.paidWithEntry = r2(e.paidWithEntry + p.amount);
      e.left = r2(e.left - p.amount);
    } else addPot(p.supplierId, p.amount);
  });

  // 2) per supplier: the pot clears the opening due, then the oldest open entries
  const byDate = (a, b) => a.date.localeCompare(b.date) || String(a.createdAt).localeCompare(String(b.createdAt)) || a.code.localeCompare(b.code);
  const rows = new Map();
  suppliers.forEach((sup) => {
    const own = stocks.filter((s) => s.supplierId === sup.id).sort(byDate);
    const opening = r2(sup.openingDue || 0);
    let potLeft = r2(pot.get(sup.id) + Math.max(0, -opening));
    // paid over an entry's value goes to the pot as well
    own.forEach((s) => {
      const e = entries.get(s.id);
      if (e.left < 0) {
        potLeft = r2(potLeft - e.left);
        e.left = 0;
      }
    });
    let openingLeft = Math.max(0, opening);
    const take = (want) => {
      const x = r2(Math.min(want, potLeft));
      potLeft = r2(potLeft - x);
      return x;
    };
    openingLeft = r2(openingLeft - take(openingLeft));
    own.forEach((s) => {
      const e = entries.get(s.id);
      const x = take(e.left);
      e.paidFromOldDue = x;
      e.left = r2(e.left - x);
    });

    const purchase = r2(own.reduce((a, s) => a + entries.get(s.id).total, 0));
    const paid = r2(payments.filter((p) => p.supplierId === sup.id).reduce((a, p) => a + p.amount, 0));
    const returned = r2(returns.filter((a) => a.supplierId === sup.id).reduce((a, x) => a + valueOf.get(x), 0));
    const due = r2(opening + purchase - returned - paid);
    rows.set(sup.id, { ...sup, opening, purchase, returned, paid, due, advance: due < 0 ? -due : 0, openingLeft, entries: own.length });
  });

  // 3) entry views
  const out = new Map();
  stocks.forEach((s) => {
    if (s.supplierId && !keep(s.supplierId)) return;
    const { left, back, ...e } = entries.get(s.id);
    const paid = r2(e.paidWithEntry + e.paidFromOldDue);
    // an entry of a supplier never shows less than 0: anything over went to the supplier's pot
    out.set(s.id, { ...e, paid, due: s.supplierId && rows.has(s.supplierId) ? Math.max(0, left) : left });
  });
  return { suppliers: rows, entries: out, stocks, lots };
};

/** One supplier's row (opening, purchase, returned, paid, due, advance …), or null. */
const supplierBalance = async (client, storeId, supplierId) =>
  (await supplierBalances(client, storeId, { supplierIds: [supplierId] })).suppliers.get(supplierId) || null;

module.exports = { supplierBalances, supplierBalance, allocateSupplierMoney: allocate };
