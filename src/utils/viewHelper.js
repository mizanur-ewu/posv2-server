const { r2, r3, r6, indexBy } = require("./helperFunction");
const { lotAvailable } = require("./stock/stockWork");
const { issueSkuSummary } = require("./stock/dealer");
const { invoiceDeleteBlockReason, invoiceEditBlockReason } = require("./stock/sales");
const { lineTerms } = require("./warrantyTerms");

/**
 * Builds the response shapes the frontend works with (product names, units, customer names …
 * spread into every row), from rows loaded for one store.
 */

const discountLabel = (d) => (d.mode === "percentage" ? `${d.value}% off` : `৳${d.perUnit} off`);

/** A user without the password – the only shape the UI ever gets. */
// signsIn: false for the owner row in their other shops (they sign in with the main shop login)
const safeUser = ({ password, phoneKey, isDemo, store, role, ...u }) => ({ ...u, demo: !!isDemo, hasPassword: !!password, signsIn: !!(u.email || phoneKey) });

/**
 * Everything most views need, loaded in parallel: products, units, categories, brands, users,
 * employees, customers, SKUs, discounts, payment methods. `lots: true` also loads every lot, `openLots: true` only
 * those with stock left. `people: false`: without users, employees, customers and payment methods (SKU views need none).
 */
const loadLookups = async (client, storeId, { lots = false, people = true, openLots = false } = {}) => {
  const where = { storeId };
  // openLots: leave out sold-out lots (a shop keeps every lot it ever bought). A count gain can leave stock in a lot that is sold out
  const lotFields = client.stockDetails.fields;
  const lotQuery = openLots
    ? {
        where: { ...where, OR: [{ quantity: { gt: lotFields.soldQuantity } }, { adjustQuantity: { lt: 0 } }] },
        select: { id: true, stockSummaryId: true, quantity: true, soldQuantity: true, adjustQuantity: true, issuedQuantity: true, purchasePrice: true, expiryDate: true },
      }
    : { where };
  const [products, units, categories, subCategories, brands, users, employees, customers, skus, discounts, paymentMethods, allLots] = await Promise.all([
    client.product.findMany({ where }),
    client.unit.findMany({ where, select: { id: true, name: true, code: true } }),
    client.category.findMany({ where, select: { id: true, name: true } }),
    client.subCategory.findMany({ where, select: { id: true, name: true, categoryId: true } }),
    client.brand.findMany({ where, select: { id: true, name: true } }),
    people ? client.user.findMany({ where, select: { id: true, name: true, roleId: true, phone: true, status: true } }) : [],
    people ? client.employee.findMany({ where }) : [],
    people ? client.customer.findMany({ where }) : [],
    client.stockSummary.findMany({ where, orderBy: { createdAt: "asc" } }),
    client.discount.findMany({ where }),
    people ? client.paymentMethod.findMany({ orderBy: { sortOrder: "asc" } }) : [],
    lots || openLots ? client.stockDetails.findMany(lotQuery) : null,
  ]);

  const L = {
    products: indexBy(products),
    units: indexBy(units),
    categories: indexBy(categories),
    subCategories: indexBy(subCategories),
    brands: indexBy(brands),
    users: indexBy(users),
    employees: indexBy(employees),
    customers: indexBy(customers),
    skus: indexBy(skus),
    discounts: indexBy(discounts),
    paymentMethods: indexBy(paymentMethods),
    skuList: skus,
    lots: allLots,
  };

  /** Product name with its unit, category and brand – spread into every line view. */
  /** "T-Shirt (Red / XL)" for a variant, the plain name otherwise. */
  L.fullName = (p) => (p ? (p.variantName ? `${p.name} (${p.variantName})` : p.name) : "—");
  L.pInfo = (productId) => {
    const p = L.products.get(productId);
    return {
      productName: L.fullName(p),
      trackSerial: !!p?.trackSerial,
      warrantyMonths: p?.warrantyMonths || 0,
      warrantyDays: p?.warrantyDays || 0,
      warrantyBy: p?.warrantyBy || null,
      warrantyNote: p?.warrantyNote || null,
      unit: L.units.get(p?.unitId)?.name || "",
      unitCode: L.units.get(p?.unitId)?.code || null, // standard unit (unit conversion), e.g. kg
      category: L.categories.get(p?.categoryId)?.name || null,
      subCategory: L.subCategories.get(p?.subCategoryId)?.name || null, // shown only while the shop option is on
      brand: L.brands.get(p?.brandId)?.name || null,
    };
  };
  L.pName = (id) => L.fullName(L.products.get(id));
  L.cName = (id) => (id ? L.customers.get(id)?.name : "Walk-in Customer") || "—";
  L.eName = (id) => L.employees.get(id)?.name || "—";
  L.uName = (id) => L.users.get(id)?.name || "—";
  L.method = (id) => L.paymentMethods.get(id)?.name;
  L.skuCode = (id) => L.skus.get(id)?.sku;

  /** Discount info for a SKU that was split off by a discount (null for a regular SKU). */
  L.skuDiscount = (sku) => {
    if (!sku?.discountId) return null;
    const d = L.discounts.get(sku.discountId);
    if (!d) return null;
    return { id: d.id, label: discountLabel(d), regularPrice: d.regularPrice, perUnit: d.perUnit, endDate: d.endDate, status: d.status };
  };
  return L;
};

/** Lots grouped by SKU id. */
const lotsBySku = (lots) => {
  const map = new Map();
  (lots || []).forEach((l) => {
    if (!map.has(l.stockSummaryId)) map.set(l.stockSummaryId, []);
    map.get(l.stockSummaryId).push(l);
  });
  return map;
};

/* ---------------- SKU ---------------- */
/** Average purchase price of the units still in these lots (0 when none). */
const unitCostOf = (lots) => {
  const q = lots.reduce((a, l) => a + Math.max(0, lotAvailable(l)), 0);
  return q > 0 ? r6(lots.reduce((a, l) => a + Math.max(0, lotAvailable(l)) * l.purchasePrice, 0) / q) : 0;
};

const skuView = (L, sku, lots = []) => {
  const p = L.products.get(sku.productId);
  const activeLots = lots.filter((l) => lotAvailable(l) > 0);
  const nearestExpiry = activeLots.map((l) => l.expiryDate).filter(Boolean).sort()[0] || null;
  return {
    ...sku,
    ...L.pInfo(sku.productId),
    productCode: p?.code,
    barcode: p?.barcode,
    categoryId: p?.categoryId,
    brandId: p?.brandId,
    discount: L.skuDiscount(sku),
    vatPercent: p?.vatPercent || 0,
    lotCount: activeLots.length,
    nearestExpiry,
    stockValueCost: r2(activeLots.reduce((a, l) => a + lotAvailable(l) * l.purchasePrice, 0)),
    stockValueSale: r2(sku.stockQuantity * sku.sellingPrice),
    // average cost of one product unit in stock (POS warns when a price goes below it)
    unitCost: unitCostOf(activeLots),
  };
};

/** Every SKU view (L must be loaded with lots). */
const skuViews = (L, skus = L.skuList) => {
  const byS = lotsBySku(L.lots);
  return skus.map((s) => skuView(L, s, byS.get(s.id) || []));
};

/* ---------------- invoice ---------------- */
const numberMaps = async (client, { issueIds = [], orderIds = [] }) => {
  const iIds = [...new Set(issueIds.filter(Boolean))];
  const oIds = [...new Set(orderIds.filter(Boolean))];
  const [issues, orders] = await Promise.all([
    iIds.length ? client.productIssue.findMany({ where: { id: { in: iIds } }, select: { id: true, issueNo: true } }) : [],
    oIds.length ? client.salesOrder.findMany({ where: { id: { in: oIds } }, select: { id: true, orderNo: true } }) : [],
  ]);
  return { issueNo: new Map(issues.map((i) => [i.id, i.issueNo])), orderNo: new Map(orders.map((o) => [o.id, o.orderNo])) };
};

/**
 * Sales that warranty work holds (no edit / delete): an IMEI unit replaced under warranty, or an open / replaced
 * claim, with or without IMEI. invoiceId → reason. Read per shop (few rows), not per invoice. The server checks again on save (warrantyLock).
 */
const warrantyLocks = async (client, storeId) => {
  if (!storeId) return new Map();
  const [units, claims] = await Promise.all([
    client.serialNumber.findMany({ where: { storeId, invoiceId: { not: null }, OR: [{ replacedFromId: { not: null } }, { replacedById: { not: null } }] }, select: { id: true, invoiceId: true, serial: true, replacedFromId: true, replacedById: true } }),
    client.warrantyClaim.findMany({ where: { storeId, invoiceId: { not: null }, status: { in: ["received", "at_service", "ready", "replaced"] } }, select: { invoiceId: true, serialId: true, serial: true, productName: true, claimNo: true } }),
  ]);
  const map = new Map();
  claims.forEach((c) => map.set(c.invoiceId, `${c.serialId ? `IMEI ${c.serial}` : c.productName} has warranty claim ${c.claimNo}`));
  // a replacement unit sold again later (it came back good) doesn't hold that later sale: see warrantyLock
  const saleOf = new Map(units.map((u) => [u.id, u.invoiceId]));
  units.forEach((u) => (u.replacedById || saleOf.get(u.replacedFromId) === u.invoiceId) && map.set(u.invoiceId, `IMEI ${u.serial} was replaced under warranty`));
  return map;
};

/** Invoices (loaded with details, and payments when withDetails) → list / detail views. withLocks: warranty holds for the list's edit / delete. */
const invoiceViews = async (client, L, invoices, { withDetails = false, withLocks = false } = {}) => {
  const nos = await numberMaps(client, { issueIds: invoices.map((i) => i.issueId), orderIds: invoices.map((i) => i.salesOrderId) });
  let lots = new Map();
  let returns = [];
  let serials = [];
  const locks = (withDetails || withLocks) && invoices.length ? await warrantyLocks(client, invoices[0].storeId) : new Map();
  if (withDetails && invoices.length) {
    const lotIds = [...new Set(invoices.flatMap((i) => i.details.map((d) => d.stockDetailsId)))];
    const [lotRows, retRows, serialRows] = await Promise.all([
      client.stockDetails.findMany({ where: { id: { in: lotIds } }, select: { id: true, seq: true, expiryDate: true, rootStockId: true } }),
      client.salesReturn.findMany({ where: { invoiceId: { in: invoices.map((i) => i.id) } }, include: { details: true }, orderBy: { returnDate: "asc" } }),
      client.serialNumber.findMany({
        where: { invoiceId: { in: invoices.map((i) => i.id) } },
        select: { id: true, serial: true, serial2: true, productId: true, invoiceId: true, status: true, warrantyUntil: true, stockId: true, replacedFromId: true, replacedById: true, claimId: true, source: true },
        orderBy: { serial: "asc" },
      }),
    ]);
    lots = indexBy(lotRows);
    returns = retRows;
    serials = serialRows;
  }

  return invoices.map((inv) => {
    const details = inv.details || [];
    const v = {
      ...inv,
      customer: L.cName(inv.soldToId),
      customerType: L.customers.get(inv.soldToId)?.customerType || "walk_in",
      sr: inv.srId ? L.eName(inv.srId) : null,
      deliveryMan: inv.deliveryManId ? L.eName(inv.deliveryManId) : null,
      soldBy: L.uName(inv.soldById),
      issueNo: inv.issueId ? nos.issueNo.get(inv.issueId) || null : null,
      orderNo: inv.salesOrderId ? nos.orderNo.get(inv.salesOrderId) || null : null,
      cost: r2(details.reduce((a, d) => a + (d.salesQuantity - d.returnedQuantity) * d.purchasePrice, 0)),
      itemCount: details.length,
    };
    // sales without VAT, after returns (returns carry their VAT share)
    const exVat = inv.totalAmount > 0 ? (inv.totalAmount - inv.vatAmount) / inv.totalAmount : 1;
    v.profit = r2((inv.totalAmount - inv.returnedAmount) * exVat - v.cost);
    // Sales History → Edit (opens the sale on the POS page) – null when it can be edited
    v.editBlockReason = invoiceEditBlockReason(inv, { issueNo: v.issueNo, orderNo: v.orderNo });
    v.deleteBlockReason = invoiceDeleteBlockReason(inv, { issueNo: v.issueNo, orderNo: v.orderNo });
    const lock = locks.get(inv.id);
    if (lock) {
      v.editBlockReason ||= `${lock}, so this sale can't be edited. Make a customer return instead.`;
      v.deleteBlockReason ||= `${lock}, so this sale can't be deleted. Make a customer return instead.`;
    }
    if (withDetails) {
      // IMEI units still sold on this invoice, put under the lot line they were sold from (same stock entry first,
      // then any line of the product). A warranty replacement takes the place of the unit it replaced.
      v.serials = serials.filter((x) => x.invoiceId === inv.id);
      const byId = new Map(v.serials.map((x) => [x.id, x]));
      const rootOf = (u) => {
        let r = u;
        for (let i = 0; i < 10 && r.replacedFromId && byId.has(r.replacedFromId); i += 1) r = byId.get(r.replacedFromId);
        return r;
      };
      const sold = v.serials.filter((x) => x.status === "sold").map((u) => ({ u, root: rootOf(u) }));
      const free = new Set(sold.map((x) => x.u.id));
      const unitsOf = new Map(details.map((d) => [d.id, []]));
      const fill = (sameEntry) =>
        details.forEach((d) => {
          const mine = unitsOf.get(d.id);
          const cap = Math.round(d.salesQuantity - d.returnedQuantity);
          const entry = lots.get(d.stockDetailsId)?.rootStockId;
          sold.forEach((x) => {
            if (mine.length >= cap || !free.has(x.u.id) || x.root.productId !== d.productId) return;
            if (sameEntry && !(entry && x.root.stockId === entry)) return;
            mine.push(x);
            free.delete(x.u.id);
          });
        });
      fill(true);
      fill(false);
      sold.filter((x) => free.has(x.u.id)).forEach((x) => {
        const d = details.find((y) => y.productId === x.root.productId);
        if (d) unitsOf.get(d.id).push(x);
      });
      const unitView = ({ u, root }) => ({
        id: u.id,
        serial: u.serial,
        serial2: u.serial2,
        warrantyUntil: u.warrantyUntil,
        replacementFor: root.id !== u.id ? byId.get(u.replacedFromId)?.serial || root.serial : null,
      });
      v.details = details.map((d) => {
        const sku = L.skus.get(d.stockSummaryId);
        const lot = lots.get(d.stockDetailsId);
        const units = unitsOf.get(d.id).map(unitView);
        // the warranty of the sale itself, not the product's of today (that one only for sales from before it was saved)
        const w = lineTerms(d, L.products.get(d.productId), inv.soldDate, units[0] || null);
        const warranty = { warrantyMonths: w.months, warrantyDays: w.days, warrantyBy: w.by, warrantyNote: w.note, warrantyUntil: w.until, warrantyChanged: w.changed };
        return { ...d, ...L.pInfo(d.productId), ...warranty, sku: sku?.sku, skuDiscount: L.skuDiscount(sku), lotNo: lot?.seq, expiryDate: lot?.expiryDate, units };
      });
      // grouped by SKU for printing (and by the unit it was sold in: 500 gram × 72/kg)
      const g = {};
      v.details.forEach((d) => {
        const k = `${d.stockSummaryId}|${d.unitPrice}|${d.saleUnitCode || ""}|${d.salePrice ?? ""}`;
        g[k] ||= {
          key: k,
          skuId: d.stockSummaryId,
          productId: d.productId,
          productName: d.productName,
          unit: d.unit,
          category: d.category,
          subCategory: d.subCategory,
          brand: d.brand,
          sku: d.sku,
          skuDiscount: d.skuDiscount,
          unitPrice: d.unitPrice,
          warrantyMonths: d.warrantyMonths || 0,
          warrantyDays: d.warrantyDays || 0,
          warrantyBy: d.warrantyBy,
          warrantyNote: d.warrantyNote,
          lineUntil: d.warrantyUntil,
          warrantyChanged: d.warrantyChanged,
          quantity: 0,
          discount: 0,
          total: 0,
          returned: 0,
          saleUnitCode: d.saleUnitCode || null,
          saleUnitName: d.saleUnitName || null,
          saleFactor: d.saleFactor || null,
          salePrice: d.salePrice ?? null,
          saleQty: d.saleUnitCode ? 0 : null,
        };
        g[k].units ||= [];
        g[k].units.push(...d.units);
        if (d.saleUnitCode) g[k].saleQty = r3(g[k].saleQty + (d.saleQty || 0));
        g[k].quantity = r3(g[k].quantity + d.salesQuantity);
        g[k].discount = r2(g[k].discount + d.discountAmount);
        g[k].total = r2(g[k].total + d.total);
        g[k].returned = r3(g[k].returned + d.returnedQuantity);
      });
      // IMEI / serials sold on this invoice (still sold = not returned), listed under their line
      v.grouped = Object.values(g).map(({ lineUntil, ...x }) => ({ ...x, serials: x.units.map((u) => u.serial), warrantyUntil: x.units[0]?.warrantyUntil || lineUntil || null }));
      v.payments = (inv.payments || []).map((p) => ({ ...p, method: L.method(p.paymentMethodId) }));
      v.returns = returns.filter((r) => r.invoiceId === inv.id);
    }
    return v;
  });
};

/* ---------------- order ---------------- */
/** Orders (loaded with details) → views. */
const orderViews = async (client, L, orders) => {
  const nos = await numberMaps(client, { issueIds: orders.map((o) => o.issueId || o.closedIssueId) });
  const invoices = orders.length
    ? await client.salesInvoice.findMany({
        where: { salesOrderId: { in: orders.map((o) => o.id) } },
        select: { id: true, invoiceNo: true, totalAmount: true, viaApp: true, salesOrderId: true },
        orderBy: { soldDate: "asc" },
      })
    : [];
  return orders.map((o) => {
    const c = L.customers.get(o.customerId);
    const details = o.details || [];
    return {
      ...o,
      customer: c?.name,
      customerPhone: c?.phone,
      customerAddress: c?.address,
      routeId: c?.routeId,
      route: L.routes?.get(c?.routeId)?.name,
      sr: L.eName(o.srId),
      deliveryMan: o.deliveryManId ? L.eName(o.deliveryManId) : null,
      issueNo: o.issueId || o.closedIssueId ? nos.issueNo.get(o.issueId || o.closedIssueId) || null : null,
      details: details.map((d) => {
        const sku = L.skus.get(d.stockSummaryId);
        return {
          ...d,
          ...L.pInfo(d.productId),
          sku: sku?.sku,
          skuDiscount: L.skuDiscount(sku),
          remaining: r3(d.quantity - d.deliveredQuantity),
          skuStock: sku?.stockQuantity,
        };
      }),
      deliveredAmount: r2(details.reduce((a, d) => a + d.deliveredQuantity * d.unitPrice, 0)),
      remainingAmount: r2(details.reduce((a, d) => a + (d.quantity - d.deliveredQuantity) * d.unitPrice, 0)),
      invoices: invoices.filter((i) => i.salesOrderId === o.id).map(({ salesOrderId, ...i }) => i),
    };
  });
};

/** Routes are only needed by order views – load them into L. */
const withRoutes = async (client, L, storeId) => {
  if (!L.routes) L.routes = indexBy(await client.route.findMany({ where: { storeId }, select: { id: true, name: true, areaId: true } }));
  return L;
};

/* ---------------- issue ---------------- */
const ORDER_INCLUDE = { details: { orderBy: { line: "asc" } } };

/** Issues (loaded with details + expenses) → views; full adds lots, orders, invoices and adjustments. */
const issueViews = async (client, L, issues, { full = false } = {}) => {
  if (!issues.length) return [];
  const ids = issues.map((i) => i.id);
  const storeId = issues[0].storeId;
  const orders = await client.salesOrder.findMany({
    where: { storeId, OR: [{ issueId: { in: ids } }, { issueHistory: { hasSome: ids } }] },
    include: full ? ORDER_INCLUDE : undefined,
    orderBy: { orderDate: "asc" },
  });
  const ordersOf = (id) => orders.filter((o) => o.issueId === id || (o.issueHistory || []).includes(id));

  let extra = null;
  if (full) {
    await withRoutes(client, L, storeId);
    const lotIds = [...new Set(issues.flatMap((i) => i.details.map((d) => d.stockDetailsId)))];
    const [lots, invoices, adjustments] = await Promise.all([
      client.stockDetails.findMany({ where: { id: { in: lotIds } } }),
      client.salesInvoice.findMany({
        where: { storeId, issueId: { in: ids } },
        include: { details: { orderBy: { line: "asc" } }, payments: { orderBy: { line: "asc" } } },
        orderBy: { soldDate: "asc" },
      }),
      client.stockAdjustment.findMany({ where: { storeId, issueId: { in: ids } }, orderBy: { createdAt: "asc" } }),
    ]);
    extra = {
      lots: indexBy(lots),
      orderViews: indexBy(await orderViews(client, L, orders)),
      invoiceViews: await invoiceViews(client, L, invoices, { withDetails: true }),
      adjustments,
    };
  }

  return issues.map((issue) => {
    const summary = issueSkuSummary(issue.details).map((m) => {
      const sku = L.skus.get(m.skuId);
      return { ...m, ...L.pInfo(m.productId), sku: sku?.sku, skuDiscount: L.skuDiscount(sku), sellingPrice: sku?.sellingPrice, value: r2(m.issued * (sku?.sellingPrice || 0)) };
    });
    const tripOrders = ordersOf(issue.id);
    const v = {
      ...issue,
      employee: L.eName(issue.employeeId),
      employeeHasUser: !!L.employees.get(issue.employeeId)?.userId,
      issuedBy: L.uName(issue.issuedById),
      settledBy: issue.settledById ? L.uName(issue.settledById) : null,
      editedBy: issue.editedById ? L.uName(issue.editedById) : null,
      totalIssuedQty: r3(summary.reduce((a, m) => a + m.issued, 0)),
      totalIssuedValue: r2(summary.reduce((a, m) => a + m.value, 0)),
      skuCount: summary.length,
      orderCount: tripOrders.length,
    };
    if (full) {
      v.summary = summary;
      v.lots = issue.details.map((d) => {
        const lot = extra.lots.get(d.stockDetailsId);
        return { ...d, ...L.pInfo(d.productId), sku: L.skuCode(d.stockSummaryId), lotNo: lot?.seq, expiryDate: lot?.expiryDate, purchasePrice: lot?.purchasePrice };
      });
      v.orders = tripOrders.map((o) => extra.orderViews.get(o.id));
      v.invoices = extra.invoiceViews.filter((i) => i.issueId === issue.id);
      v.adjustments = extra.adjustments
        .filter((a) => a.issueId === issue.id)
        .map((a) => ({ ...a, ...L.pInfo(extra.lots.get(a.stockDetailsId)?.productId) }));
    }
    return v;
  });
};

const ISSUE_INCLUDE = { details: { orderBy: { line: "asc" } }, expenses: true };

/**
 * What a saved sales return entered, in the shape the Sales Return form uses.
 * (Read before the settlement is undone.)
 */
const settlementEntries = async (client, L, issue) => {
  const invs = await client.salesInvoice.findMany({
    where: { storeId: issue.storeId, issueId: issue.id, fromSettlement: true },
    include: { details: { orderBy: { line: "asc" } }, payments: true },
    orderBy: { soldDate: "asc" },
  });
  const paidOnTrip = (inv) => r2(inv.payments.filter((p) => p.issueId === issue.id).reduce((a, p) => a + p.amount, 0));
  const invoices = invs
    .filter((i) => i.channel === "sr_sale")
    .map((inv) => {
      const lines = {};
      inv.details.forEach((d) => {
        const key = `${d.stockSummaryId}|${d.unitPrice}`;
        lines[key] ||= { skuId: d.stockSummaryId, unitPrice: d.unitPrice, quantity: 0 };
        lines[key].quantity = r3(lines[key].quantity + d.salesQuantity);
      });
      return { customerId: inv.soldToId, lines: Object.values(lines), paid: paidOnTrip(inv) };
    });

  const orderIds = [...new Set(invs.filter((i) => i.salesOrderId).map((i) => i.salesOrderId))];
  const orders = orderIds.length ? await client.salesOrder.findMany({ where: { id: { in: orderIds } }, include: { details: true } }) : [];
  const deliveries = {};
  invs
    .filter((i) => i.salesOrderId)
    .forEach((inv) => {
      const o = orders.find((x) => x.id === inv.salesOrderId);
      if (!o) return;
      const dv = (deliveries[o.id] ||= { lines: {}, collected: 0 });
      inv.details.forEach((d) => {
        const od = o.details.find((x) => x.stockSummaryId === d.stockSummaryId);
        if (od) dv.lines[od.id] = r3((dv.lines[od.id] || 0) + d.salesQuantity);
      });
      dv.collected = r2(dv.collected + paidOnTrip(inv));
    });

  const returns = {};
  issue.details.forEach((d) => {
    returns[d.stockSummaryId] = r3((returns[d.stockSummaryId] || 0) + d.returnedQuantity);
  });
  return {
    mode: invoices.length && invoices.every((i) => i.customerId) ? "retailer" : "consolidated",
    invoices,
    deliveries,
    returns,
    expenses: (issue.expenses || []).map(({ expenseHead, amount, remark }) => ({ expenseHead, amount, remark })),
    cashDeposited: issue.cashDeposited,
    settledAt: issue.settledAt,
    settledBy: L.uName(issue.settledById),
  };
};

/**
 * Revenue (without VAT, after returns) of each line of an invoice, in its details' order. The bill discount,
 * coupon and paisa dropped are spread over the lines by their totals; the paisa left over by rounding go to the
 * biggest line, so the lines add up to exactly the invoice's own figure (totalAmount − returnedAmount, without
 * VAT) – the one the Sales report and the dashboard use. Profit report and best sellers both use this.
 */
const lineRevenues = (inv) => {
  const details = inv.details || [];
  // extraCharge (installment charge, late fees) is income spread over the lines like a negative discount (0 on other sales)
  const billDisc = inv.totalDiscount - (Number(inv.extraCharge) || 0) - details.reduce((a, d) => a + d.discountAmount, 0);
  const lineSum = details.reduce((a, d) => a + d.total, 0) || 1;
  // whole paisa per line, so totals made from them (per product, category …) add up exactly
  let revs = details.map((d) => (d.salesQuantity ? r2((d.total - (billDisc * d.total) / lineSum) * ((d.salesQuantity - d.returnedQuantity) / d.salesQuantity)) : 0));
  const exVat = inv.totalAmount > 0 ? (inv.totalAmount - inv.vatAmount) / inv.totalAmount : 1;
  const target = r2((inv.totalAmount - inv.returnedAmount) * exVat);
  const sumOf = () => r2(revs.reduce((a, x) => a + x, 0));
  // goods returned before an installment charge or late fee was added: the lines left carry all of it
  if (Math.abs(target - sumOf()) >= 1 && sumOf() > 0) {
    const k = target / sumOf();
    revs = revs.map((x) => r2(x * k));
  }
  const diff = r2(target - sumOf());
  if (diff && details.length) {
    let big = -1;
    revs.forEach((x, i) => { if (details[i].salesQuantity - details[i].returnedQuantity > 0 && (big < 0 || x > revs[big])) big = i; });
    if (big < 0) big = 0; // everything came back, a late fee paid stays income
    revs[big] = r2(revs[big] + diff);
  }
  return revs;
};

module.exports = {
  lineRevenues,
  discountLabel,
  safeUser,
  loadLookups,
  lotsBySku,
  skuView,
  skuViews,
  invoiceViews,
  orderViews,
  withRoutes,
  issueViews,
  settlementEntries,
  ISSUE_INCLUDE,
  ORDER_INCLUDE,
};
