const { Prisma } = require("@prisma/client");
const { basePrisma } = require("../config/db");

/**
 * Sales for reports, read straight from SQL. A year of sales is 60,000 lines and more: Prisma needs 10–30 seconds
 * of CPU to build those rows (every other shop waits meanwhile), PostgreSQL answers in under a second.
 * Numbers come as plain numbers and times as ISO strings, exactly like the rows of `prisma` (config/db.js).
 */

/** A moment for a "timestamp" column. Sent as text: a Date parameter would be read in the database session's time zone. */
const at = (d) => Prisma.sql`CAST(${new Date(d).toISOString().slice(0, 23)}::text AS timestamp)`;
const iso = (s) => (s ? new Date(`${s}Z`).toISOString() : s);

const DETAIL_FIELDS = ["id", "salesInvoiceId", "stockDetailsId", "stockSummaryId", "productId", "salesQuantity", "returnedQuantity", "unitPrice", "purchasePrice", "discountAmount", "total"];

/**
 * Invoices sold in { gte, lte } (Dates), newest first, each with `details` (lines: DETAIL_FIELDS).
 * opts.channel: only that channel; opts.lines: false = without the lines.
 */
const salesWithLines = async (storeId, { gte, lte }, { channel = null, lines = true } = {}) => {
  const range = Prisma.sql`i."storeId" = ${storeId} AND i."soldDate" >= ${at(gte)} AND i."soldDate" <= ${at(lte)} ${channel ? Prisma.sql`AND i."channel"::text = ${String(channel)}` : Prisma.empty}`;
  const [inv, det] = await Promise.all([
    basePrisma.$queryRaw`SELECT COALESCE(json_agg(row_to_json(i) ORDER BY i."soldDate" DESC), '[]')::text AS j FROM "SalesInvoice" i WHERE ${range}`,
    lines
      ? basePrisma.$queryRaw`SELECT COALESCE(json_agg(json_build_array(d."id", d."salesInvoiceId", d."stockDetailsId", d."stockSummaryId", d."productId", d."salesQuantity", d."returnedQuantity", d."unitPrice", d."purchasePrice", d."discountAmount", d."total") ORDER BY d."line"), '[]')::text AS j
          FROM "InvoiceDetails" d JOIN "SalesInvoice" i ON i."id" = d."salesInvoiceId" WHERE ${range}`
      : [{ j: "[]" }],
  ]);
  const invoices = JSON.parse(inv[0].j);
  const byId = new Map();
  invoices.forEach((x) => {
    x.soldDate = iso(x.soldDate);
    x.createdAt = iso(x.createdAt);
    x.updatedAt = iso(x.updatedAt);
    x.details = [];
    byId.set(x.id, x);
  });
  JSON.parse(det[0].j).forEach((row) => {
    const d = {};
    DETAIL_FIELDS.forEach((k, n) => {
      d[k] = row[n];
    });
    byId.get(d.salesInvoiceId)?.details.push(d);
  });
  return invoices;
};

/**
 * Units sold and returned up to a day's end, per product, split at `from`:
 * [{ productId, kind: "sold" | "customerReturn", before: true | false, qty, value }] (value at lot cost).
 */
const soldSums = async (storeId, { from, lte }) => {
  const rows = await basePrisma.$queryRaw`
    SELECT d."productId", 'sold' AS kind, (i."soldDate" < ${at(from)}) AS before,
           SUM(d."salesQuantity")::float8 AS qty, SUM(d."salesQuantity" * d."purchasePrice")::float8 AS value
    FROM "InvoiceDetails" d JOIN "SalesInvoice" i ON i."id" = d."salesInvoiceId"
    WHERE i."storeId" = ${storeId} AND i."soldDate" <= ${at(lte)} GROUP BY 1, 3
    UNION ALL
    SELECT d."productId", 'customerReturn' AS kind, (r."returnDate" < ${at(from)}) AS before,
           SUM(d."returnQuantity")::float8 AS qty, SUM(d."returnQuantity" * COALESCE(l."purchasePrice", 0))::float8 AS value
    FROM "SalesReturnDetails" d JOIN "SalesReturn" r ON r."id" = d."salesReturnId" LEFT JOIN "StockDetails" l ON l."id" = d."stockDetailsId"
    WHERE r."storeId" = ${storeId} AND r."returnDate" <= ${at(lte)} GROUP BY 1, 3`;
  return rows;
};

/** The last time each product was sold (sales that came back whole don't count): Map productId → ISO time. */
const lastSoldAt = async (storeId) => {
  const rows = await basePrisma.$queryRaw`
    SELECT d."productId", MAX(i."soldDate") AS at
    FROM "InvoiceDetails" d JOIN "SalesInvoice" i ON i."id" = d."salesInvoiceId"
    WHERE i."storeId" = ${storeId} AND d."salesQuantity" > d."returnedQuantity" GROUP BY 1`;
  return new Map(rows.map((r) => [r.productId, r.at.toISOString()]));
};

module.exports = { salesWithLines, soldSums, lastSoldAt };
