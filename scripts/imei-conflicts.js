/**
 * One-off, READ-ONLY report: IMEI units whose history conflicts, so the data can be repaired by hand.
 * It never writes or deletes anything.
 *
 *   node scripts/imei-conflicts.js              every shop that has IMEI units or warranty claims
 *   node scripts/imei-conflicts.js IP QMP       only these shop codes
 *   node scripts/imei-conflicts.js --json       machine-readable output
 *
 * What it looks for (mostly left by the old stock entry, which took over an IMEI that already existed
 * and moved it to the new product, and by "Replaced" claims that only changed the claim status):
 *   1. claim_product      a claim's product is not the product its unit is now
 *   2. claim_invoice      a claim's invoice is not the invoice its unit is now on (and the unit wasn't replaced)
 *   3. claimed_in_stock   a unit with a warranty claim is in sellable stock again
 *   4. replaced_status    a "Replaced" claim whose unit was never marked (status only, no new unit linked)
 *   5. entry_product      a unit's stock entry has no lot of the unit's product
 *   6. invoice_product    a unit is on an invoice that has no line of its product (and it isn't a replacement)
 *   7. register_vs_stock  a product has more in-stock IMEIs than units in stock
 *   8. not_normalised     an IMEI stored with spaces / dashes / lower case (the database now refuses these)
 *   9. bad_format         an IMEI / serial shorter than 4 characters
 * Uses plain SQL so it runs before and after the 2026-12-24 schema change.
 */
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const { PrismaClient } = require("@prisma/client");

const prisma = new PrismaClient({ log: ["error"] });
const args = process.argv.slice(2);
const asJson = args.includes("--json");
const codes = args.filter((a) => !a.startsWith("--")).map((a) => a.toUpperCase());

const norm = (s) => String(s ?? "").replace(/[\s-]+/g, "").toUpperCase();
const pName = (p) => (p ? (p.variantName ? `${p.name} (${p.variantName})` : p.name) : "?");

const hasColumn = async (table, column) =>
  (await prisma.$queryRaw`SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${table} AND column_name = ${column}`).length > 0;

(async () => {
  const newSchema = await hasColumn("WarrantyClaim", "replacementSerialId");
  const typed = await hasColumn("Product", "serialType");
  const stores = await prisma.$queryRaw`
    SELECT s.id, s.code, s.name FROM "Store" s
    WHERE EXISTS (SELECT 1 FROM "SerialNumber" n WHERE n."storeId" = s.id) OR EXISTS (SELECT 1 FROM "WarrantyClaim" c WHERE c."storeId" = s.id)
    ORDER BY s.code`;
  const report = [];

  for (const store of stores.filter((s) => !codes.length || codes.includes(String(s.code).toUpperCase()))) {
    const sid = store.id;
    const units = await prisma.$queryRaw`SELECT id, serial, "productId", "stockId", status::text AS status, "invoiceId", "soldAt" FROM "SerialNumber" WHERE "storeId" = ${sid}`;
    const claims = newSchema
      ? await prisma.$queryRaw`SELECT id, "claimNo", "serialId", serial, "productId", "productName", "invoiceId", status::text AS status, "replacementSerialId" FROM "WarrantyClaim" WHERE "storeId" = ${sid} ORDER BY "claimNo"`
      : await prisma.$queryRaw`SELECT id, "claimNo", "serialId", serial, "productId", "productName", "invoiceId", status::text AS status, NULL AS "replacementSerialId" FROM "WarrantyClaim" WHERE "storeId" = ${sid} ORDER BY "claimNo"`;
    const products = typed
      ? await prisma.$queryRaw`SELECT id, name, "variantName", "trackSerial", "serialType" FROM "Product" WHERE "storeId" = ${sid}`
      : await prisma.$queryRaw`SELECT id, name, "variantName", "trackSerial", 'imei' AS "serialType" FROM "Product" WHERE "storeId" = ${sid}`;
    const replacedCols = await hasColumn("SerialNumber", "replacedFromId");
    const links = replacedCols ? await prisma.$queryRaw`SELECT id, "replacedFromId", "replacedById" FROM "SerialNumber" WHERE "storeId" = ${sid} AND ("replacedFromId" IS NOT NULL OR "replacedById" IS NOT NULL)` : [];
    const invoices = await prisma.$queryRaw`SELECT id, "invoiceNo" FROM "SalesInvoice" WHERE "storeId" = ${sid} AND id IN (SELECT "invoiceId" FROM "SerialNumber" WHERE "storeId" = ${sid} AND "invoiceId" IS NOT NULL UNION SELECT "invoiceId" FROM "WarrantyClaim" WHERE "storeId" = ${sid} AND "invoiceId" IS NOT NULL)`;
    const lines = await prisma.$queryRaw`SELECT DISTINCT "salesInvoiceId", "productId" FROM "InvoiceDetails" WHERE "storeId" = ${sid} AND "salesInvoiceId" IN (SELECT "invoiceId" FROM "SerialNumber" WHERE "storeId" = ${sid} AND "invoiceId" IS NOT NULL)`;
    const entryLots = await prisma.$queryRaw`SELECT DISTINCT "rootStockId", "productId" FROM "StockDetails" WHERE "storeId" = ${sid} AND "rootStockId" IN (SELECT "stockId" FROM "SerialNumber" WHERE "storeId" = ${sid} AND "stockId" IS NOT NULL)`;
    const entries = await prisma.$queryRaw`SELECT id, code FROM "Stock" WHERE "storeId" = ${sid} AND id IN (SELECT "stockId" FROM "SerialNumber" WHERE "storeId" = ${sid} AND "stockId" IS NOT NULL)`;
    const stockByProduct = await prisma.$queryRaw`SELECT "productId", SUM("stockQuantity")::float AS qty FROM "StockSummary" WHERE "storeId" = ${sid} GROUP BY "productId"`;

    const P = new Map(products.map((p) => [p.id, p]));
    const U = new Map(units.map((u) => [u.id, u]));
    const I = new Map(invoices.map((i) => [i.id, i.invoiceNo]));
    const E = new Map(entries.map((e) => [e.id, e.code]));
    const isReplacement = new Set(links.filter((r) => r.replacedFromId).map((r) => r.id));
    const wasReplaced = new Set(links.filter((r) => r.replacedById).map((r) => r.id));
    const unitText = (u) => `${u.serial} (${pName(P.get(u.productId))}, ${u.status}${u.invoiceId ? ` on ${I.get(u.invoiceId) || u.invoiceId}` : ""})`;
    const found = [];
    const add = (kind, serial, detail, fix) => found.push({ kind, serial, detail, fix });

    for (const c of claims) {
      const u = c.serialId ? U.get(c.serialId) : null;
      if (!u) continue;
      if (c.productId && u.productId !== c.productId) {
        add("claim_product", u.serial, `${c.claimNo} was taken in as ${c.productName}; the unit is now ${unitText(u)}`, "Check the stock entry that re-used this IMEI; the unit's product and sale must be put back by hand");
      }
      if (c.invoiceId && u.invoiceId !== c.invoiceId && !wasReplaced.has(u.id)) {
        add("claim_invoice", u.serial, `${c.claimNo} is for invoice ${I.get(c.invoiceId) || c.invoiceId}; the unit is now ${unitText(u)}`, "The sale link was lost; re-link the unit to its invoice by hand");
      }
      if (u.status === "in_stock") {
        add("claimed_in_stock", u.serial, `${c.claimNo} (${c.status}); the unit is in sellable stock: ${unitText(u)}`, "If it is faulty, take it out of stock (Stock return & adjustment → Damaged) or return it to the supplier");
      }
      if (c.status === "replaced" && !c.replacementSerialId) {
        add("replaced_status", u.serial, `${c.claimNo} is Replaced but no new unit is linked; the old unit is ${unitText(u)}`, "Status-only replacement from before the fix: the unit given and the stock it came from were not recorded");
      }
    }
    for (const u of units) {
      if (u.stockId && !entryLots.some((l) => l.rootStockId === u.stockId && l.productId === u.productId)) {
        add("entry_product", u.serial, `${unitText(u)} came in on ${E.get(u.stockId) || u.stockId}, which has no ${pName(P.get(u.productId))}`, "Unit re-used by a later stock entry of another product");
      }
      if (u.invoiceId && !isReplacement.has(u.id) && !lines.some((l) => l.salesInvoiceId === u.invoiceId && l.productId === u.productId)) {
        add("invoice_product", u.serial, `${unitText(u)} but that invoice has no ${pName(P.get(u.productId))} line`, "Unit's product was changed after the sale");
      }
      if (u.serial !== norm(u.serial)) add("not_normalised", u.serial, `stored as "${u.serial}", normalised "${norm(u.serial)}"`, "Re-type the IMEI");
      const p = P.get(u.productId);
      if (p && u.serial.length < 4) {
        add("bad_format", u.serial, `${unitText(u)} is shorter than 4 characters`, "Old entry: correct it");
      }
    }
    const inStock = new Map();
    units.filter((u) => u.status === "in_stock").forEach((u) => inStock.set(u.productId, (inStock.get(u.productId) || 0) + 1));
    for (const [productId, n] of inStock) {
      const qty = Math.round(stockByProduct.find((s) => s.productId === productId)?.qty || 0);
      if (n > qty) add("register_vs_stock", "—", `${pName(P.get(productId))}: ${n} IMEI(s) in stock but ${qty} unit(s) in stock`, "Some in-stock IMEIs are not really in the shop");
    }
    const normSeen = new Map();
    units.forEach((u) => {
      const k = norm(u.serial);
      if (normSeen.has(k)) add("not_normalised", u.serial, `same IMEI as ${normSeen.get(k)} once spaces / dashes / case are ignored`, "Keep one, fix the other by hand");
      normSeen.set(k, u.serial);
    });
    report.push({ shop: store.code, name: store.name, units: units.length, claims: claims.length, conflicts: found });
  }

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`IMEI conflict report (read only) — ${new Date().toISOString().slice(0, 16).replace("T", " ")}`);
    for (const r of report) {
      console.log(`\n== ${r.shop} · ${r.name} — ${r.units} unit(s), ${r.claims} claim(s), ${r.conflicts.length} conflict(s)`);
      r.conflicts.forEach((c) => console.log(`  [${c.kind}] ${c.serial}: ${c.detail}\n      → ${c.fix}`));
    }
    const total = report.reduce((a, r) => a + r.conflicts.length, 0);
    console.log(`\n${total} conflict(s) in ${report.filter((r) => r.conflicts.length).length} shop(s). Nothing was changed.`);
  }
  await prisma.$disconnect();
})().catch(async (e) => {
  console.error(e.message);
  await prisma.$disconnect();
  process.exit(1);
});
