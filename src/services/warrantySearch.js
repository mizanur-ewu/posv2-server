const dayjs = require("dayjs");
const { prisma } = require("../config/db");
const apiError = require("../utils/apiError");
const { indexBy, normPhone, enDigits, r3 } = require("../utils/helperFunction");
const { normSerial, byImei } = require("../utils/stock/serials");
const { OPEN_CLAIMS } = require("../utils/stock/sales");
const { termsOfProduct, lineTerms, hasPeriod } = require("../utils/warrantyTerms");

/**
 * One search box for warranties: IMEI / serial (either number of a dual-SIM device), invoice number, customer name or
 * phone, product name, barcode, code or SKU, and claim number. Newest sale first, at most LIMIT rows.
 *
 * A row is one IMEI unit, one sale line without IMEI, or a claim on something not sold here:
 *   { key, kind: "unit" | "line" | "claim", productId, productName, serial, serial2, status, invoiceId, invoiceNo, soldDate,
 *     customerName, customerPhone, held, months, days, by, note, until, saved, changed, state, claims, openClaims, canTakeIn }
 * state: "in" (in warranty) | "ended" | "none" (no warranty given) | "returned" | "not_sold".
 * saved false: sold before the warranty was kept on the sale, so it is the product's warranty of now.
 *
 * Found by customer or product: only what was sold with a warranty (a shop's other sales would hide it).
 * Found by invoice: every product of the bill, also without a warranty (it can be taken in for a paid repair).
 */
const LIMIT = 50;
const INVOICES = 60;
const CLAIM_FIELDS = { id: true, claimNo: true, status: true, problem: true, receivedDate: true, deliveredDate: true, serialId: true, serial: true, productId: true, productName: true, invoiceId: true, customerName: true, customerPhone: true };

const label = (p) => (p ? (p.variantName ? `${p.name} (${p.variantName})` : p.name) : "—");
const has = (text) => ({ contains: text, mode: "insensitive" });

/** What the text matches: { units, invoiceNo, customers, products, claims }. An exact number (a scan) stops the search there. */
const matches = async (storeId, q) => {
  const where = { storeId };
  const none = { units: [], invoiceNo: null, customers: [], products: [], claims: [] };
  const code = normSerial(q);
  const long = code.length >= 3;

  const [units, invoice, claim, coded, sku] = await Promise.all([
    long ? prisma.serialNumber.findMany({ where: { ...where, ...byImei(code) } }) : [],
    prisma.salesInvoice.findFirst({ where: { ...where, invoiceNo: { equals: q, mode: "insensitive" } }, select: { invoiceNo: true } }),
    prisma.warrantyClaim.findFirst({ where: { ...where, claimNo: { equals: q, mode: "insensitive" } }, select: CLAIM_FIELDS }),
    prisma.product.findMany({ where: { ...where, OR: [{ barcode: q }, { code: { equals: q, mode: "insensitive" } }] }, select: { id: true } }),
    prisma.stockSummary.findFirst({ where: { ...where, sku: { equals: q, mode: "insensitive" } }, select: { productId: true } }),
  ]);
  if (units.length) return { ...none, units };
  if (invoice) return { ...none, invoiceNo: invoice.invoiceNo, exact: true };
  if (claim) return { ...none, claims: [claim] };
  if (coded.length || sku) {
    const ids = coded.map((p) => p.id).concat(sku ? [sku.productId] : []);
    const kids = await prisma.product.findMany({ where: { ...where, parentId: { in: ids } }, select: { id: true } });
    return { ...none, products: [...new Set([...ids, ...kids.map((p) => p.id)])] };
  }

  const digits = /^[+\d\s-]+$/.test(enDigits(q)) ? normPhone(q) : "";
  const phone = digits.length >= 4 ? [{ phone: { contains: digits } }] : [];
  const claimPhone = digits.length >= 4 ? [{ customerPhone: { contains: digits } }] : [];
  const words = q.split(/\s+/).filter(Boolean);
  const [someUnits, customers, products, claims] = await Promise.all([
    long ? prisma.serialNumber.findMany({ where: { ...where, ...byImei({ contains: code }) }, orderBy: { updatedAt: "desc" }, take: LIMIT + 1 }) : [],
    prisma.customer.findMany({ where: { ...where, OR: [{ name: has(q) }, ...phone] }, select: { id: true }, take: 200 }),
    prisma.product.findMany({ where: { ...where, AND: words.map((w) => ({ OR: [{ name: has(w) }, { variantName: has(w) }] })) }, select: { id: true } }),
    prisma.warrantyClaim.findMany({
      where: { ...where, OR: [...(q.length >= 3 ? [{ claimNo: has(q) }] : []), { customerName: has(q) }, ...claimPhone, { invoiceId: null, serialId: null, productName: has(q) }, ...(long ? [{ serialId: null, serial: { contains: code } }] : [])] },
      select: CLAIM_FIELDS,
      orderBy: { createdAt: "desc" },
      take: LIMIT + 1,
    }),
  ]);
  return { units: someUnits, invoiceNo: q.length >= 3 ? q : null, customers: customers.map((c) => c.id), products: products.map((p) => p.id), claims };
};

const searchWarranty = async (storeId, text) => {
  const q = String(text || "").trim().slice(0, 100);
  if (q.length < 2) throw apiError.badRequest("Type at least 2 characters");
  const where = { storeId };
  const m = await matches(storeId, q);
  // a claim on an IMEI unit is shown on that unit, also when the unit is on no sale any more
  const claimUnits = m.claims.map((c) => c.serialId).filter((id) => id && !m.units.some((u) => u.id === id));
  if (claimUnits.length) m.units = [...m.units, ...(await prisma.serialNumber.findMany({ where: { ...where, id: { in: claimUnits } } }))];
  const products = indexBy(await prisma.product.findMany({ where, select: { id: true, name: true, variantName: true, trackSerial: true, serialType: true, warrantyMonths: true, warrantyDays: true, warrantyBy: true, warrantyNote: true } }));

  // sales that may hold a match
  const withPeriod = [...products.values()].filter((p) => hasPeriod(termsOfProduct(p))).map((p) => p.id);
  const warranted = { OR: [{ warrantyMonths: { gt: 0 } }, { warrantyDays: { gt: 0 } }, { warrantyMonths: null, warrantyDays: null, productId: { in: withPeriod } }] };
  const people = [m.customers.length && { customerId: { in: m.customers } }, m.products.length && { productId: { in: m.products } }].filter(Boolean);
  // IMEI units keep their own end date, also when their product has no warranty any more
  const theirs = people.length ? await prisma.serialNumber.findMany({ where: { ...where, status: "sold", warrantyUntil: { not: null }, OR: people }, select: { invoiceId: true }, orderBy: { soldAt: "desc" }, take: 200 }) : [];
  const ids = [...new Set([...m.units, ...m.claims, ...theirs].map((x) => x.invoiceId).filter(Boolean))];
  const or = [
    ids.length && { id: { in: ids } },
    m.invoiceNo && { invoiceNo: m.exact ? m.invoiceNo : has(m.invoiceNo) },
    m.customers.length && { soldToId: { in: m.customers }, details: { some: warranted } },
    m.products.length && { details: { some: { productId: { in: m.products }, ...warranted } } },
  ].filter(Boolean);
  const invoices = or.length ? await prisma.salesInvoice.findMany({ where: { ...where, OR: or }, include: { details: { orderBy: { line: "asc" } } }, orderBy: [{ soldDate: "desc" }, { id: "desc" }], take: INVOICES + 1 }) : [];

  const invoiceIds = invoices.map((i) => i.id);
  const onSales = invoiceIds.length ? await prisma.serialNumber.findMany({ where: { ...where, invoiceId: { in: invoiceIds } }, orderBy: { serial: "asc" } }) : [];
  const unitIds = [...new Set([...onSales, ...m.units].map((u) => u.id))];
  const [customers, claims] = await Promise.all([
    prisma.customer.findMany({ where: { ...where, id: { in: [...new Set(invoices.map((i) => i.soldToId).filter(Boolean))] } }, select: { id: true, name: true, phone: true } }),
    prisma.warrantyClaim.findMany({ where: { ...where, OR: [{ serialId: { in: unitIds } }, { serialId: null, invoiceId: { in: invoiceIds } }] }, select: CLAIM_FIELDS, orderBy: { createdAt: "desc" } }),
  ]);
  const C = indexBy(customers);

  const today = dayjs().format("YYYY-MM-DD");
  const wantUnit = new Set(m.units.map((u) => u.id));
  const wantCustomer = new Set(m.customers);
  const wantProduct = new Set(m.products);
  const wantClaim = new Set(m.claims.map((c) => c.id));
  const stateOf = (until, terms) => (until ? (until >= today ? "in" : "ended") : hasPeriod(terms) ? "ended" : "none");
  const claimsOf = (list) => ({ claims: list.map(({ id, claimNo, status, problem, receivedDate, deliveredDate }) => ({ id, claimNo, status, problem, receivedDate, deliveredDate })), openClaims: list.filter((c) => OPEN_CLAIMS.includes(c.status)).length });
  const rows = [];

  const unitRow = (u, inv, terms, state) => {
    const p = products.get(u.productId);
    const mine = claimsOf(claims.filter((c) => c.serialId === u.id));
    const c = inv ? C.get(inv.soldToId) : null;
    return {
      key: `u-${u.id}`,
      kind: "unit",
      serialId: u.id,
      serial: u.serial,
      serial2: u.serial2,
      serialType: p?.serialType || "imei",
      status: u.status,
      productId: u.productId,
      productName: label(p),
      invoiceId: inv?.id || null,
      invoiceNo: inv?.invoiceNo || null,
      soldDate: inv ? u.soldAt || inv.soldDate : null,
      customerName: inv ? c?.name || "Walk-in customer" : null,
      customerPhone: c?.phone || null,
      held: u.status === "sold" ? 1 : 0,
      ...terms,
      until: u.warrantyUntil || null,
      state,
      ...mine,
      canTakeIn: u.status === "sold" && mine.openClaims === 0,
    };
  };

  invoices.slice(0, INVOICES).forEach((inv) => {
    const byNumber = !!m.invoiceNo && (m.exact ? inv.invoiceNo === m.invoiceNo : inv.invoiceNo.toLowerCase().includes(m.invoiceNo.toLowerCase()));
    const byCustomer = wantCustomer.has(inv.soldToId);
    const customer = C.get(inv.soldToId);
    const units = onSales.filter((u) => u.invoiceId === inv.id);
    const byId = new Map(units.map((u) => [u.id, u]));
    // a warranty replacement stands for the unit it replaced, on that unit's line
    const lineProduct = (u) => {
      let r = u;
      for (let i = 0; i < 10 && r.replacedFromId && byId.has(r.replacedFromId); i += 1) r = byId.get(r.replacedFromId);
      return r.productId;
    };
    units.forEach((u) => {
      const productId = lineProduct(u);
      const d = inv.details.find((x) => x.productId === productId);
      const { until, ...terms } = d ? lineTerms(d, products.get(productId), inv.soldDate, u) : { ...termsOfProduct(products.get(u.productId)), changed: false, saved: false };
      const claimed = claims.some((c) => c.serialId === u.id && wantClaim.has(c.id));
      const warrantedUnit = !!u.warrantyUntil;
      const found = wantUnit.has(u.id) || claimed || (u.status === "sold" && (byNumber || (warrantedUnit && (byCustomer || wantProduct.has(u.productId)))));
      if (!found) return;
      rows.push(unitRow(u, inv, terms, u.status === "sold" ? stateOf(u.warrantyUntil, {}) : "not_sold"));
      wantUnit.delete(u.id);
    });
    // what was sold without an IMEI, one row per SKU: units still with the customer, less the ones named above
    const named = new Map();
    units.filter((u) => u.status === "sold").forEach((u) => named.set(lineProduct(u), (named.get(lineProduct(u)) || 0) + 1));
    const lines = new Map();
    inv.details.forEach((d) => {
      const g = lines.get(d.stockSummaryId) || { d, sold: 0, left: 0 };
      g.sold = r3(g.sold + d.salesQuantity);
      g.left = r3(g.left + d.salesQuantity - d.returnedQuantity);
      lines.set(d.stockSummaryId, g);
    });
    lines.forEach(({ d, left }, skuId) => {
      const p = products.get(d.productId);
      const taken = Math.min(left, named.get(d.productId) || 0);
      named.set(d.productId, (named.get(d.productId) || 0) - taken);
      const held = r3(left - taken);
      if (held <= 0 && taken > 0) return; // every unit of it is an IMEI row
      const list = claims.filter((c) => !c.serialId && c.invoiceId === inv.id && c.productId === d.productId);
      const terms = lineTerms(d, p, inv.soldDate);
      const claimed = list.some((c) => wantClaim.has(c.id));
      const found = claimed || byNumber || (hasPeriod(terms) && held > 0 && (byCustomer || wantProduct.has(d.productId)));
      if (!found) return;
      if (p?.trackSerial && held <= 0 && !claimed) return; // returned IMEI units are found by their IMEI
      const mine = claimsOf(list);
      rows.push({
        key: `l-${inv.id}-${skuId}`,
        kind: "line",
        productId: d.productId,
        productName: label(p),
        invoiceId: inv.id,
        invoiceNo: inv.invoiceNo,
        soldDate: inv.soldDate,
        customerName: customer?.name || "Walk-in customer",
        customerPhone: customer?.phone || null,
        held,
        ...terms,
        state: held > 0 ? stateOf(terms.until, terms) : "returned",
        ...mine,
        canTakeIn: Math.ceil(held - 0.0005) > mine.openClaims,
      });
    });
  });

  // units that are on no sale (in stock, back from a customer, damaged …), first: they were asked for by their number
  const loose = m.units.filter((u) => wantUnit.has(u.id)).map((u) => unitRow(u, null, { ...termsOfProduct(products.get(u.productId)), changed: false, saved: false }, "not_sold"));
  // claims on something this shop did not sell (or sold before it kept IMEIs), or whose sale is gone
  const shown = new Set([...loose, ...rows].flatMap((r) => r.claims.map((c) => c.id)));
  const others = m.claims
    .filter((c) => !shown.has(c.id))
    .map((c) => ({ key: `c-${c.id}`, kind: "claim", productId: null, productName: c.productName, serial: c.serial, invoiceId: null, invoiceNo: null, soldDate: null, customerName: c.customerName, customerPhone: c.customerPhone, held: 0, months: 0, days: 0, by: null, note: null, until: null, saved: false, changed: false, state: "none", ...claimsOf([c]), canTakeIn: false }));
  const all = [...loose, ...rows, ...others];
  return { rows: all.slice(0, LIMIT), more: all.length > LIMIT || invoices.length > INVOICES, limit: LIMIT };
};

module.exports = { searchWarranty };
