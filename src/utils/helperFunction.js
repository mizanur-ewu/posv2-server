const dayjs = require("dayjs");
const apiError = require("./apiError");

/** Round to 2 decimals (money). */
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** Round to 3 decimals (quantity). */
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

/** Round to 6 decimals (a lot's purchase price per unit: 145 per dozen = 12.083333 per pcs). */
const r6 = (n) => Math.round((Number(n) || 0) * 1e6) / 1e6;

/** Business date "YYYY-MM-DD" (server runs in the store time zone, see TZ in .env). */
const ymd = (d) => dayjs(d || undefined).format("YYYY-MM-DD");

/** Today as "YYYY-MM-DD". */
const today = () => dayjs().format("YYYY-MM-DD");

/** Value for a @db.Date column: the business date at UTC midnight (null stays null). */
const toDate = (d) => (d ? new Date(`${ymd(d)}T00:00:00.000Z`) : null);

/**
 * The date the user gave for something that already happened (a payment, purchase, expense …) as "YYYY-MM-DD";
 * empty = today. It must be a real date, not after today and not before `min` (e.g. the sale it pays).
 */
const pastDay = (d, { min = null, minText = "" } = {}) => {
  if (d === undefined || d === null || d === "") return today();
  const x = dayjs(d);
  if (!x.isValid() || x.year() < 2000) throw apiError.badRequest("Select a valid date");
  if (x.isAfter(dayjs(), "day")) throw apiError.badRequest("The date can't be in the future");
  if (min && !dayjs(min).isAfter(dayjs(), "day") && x.isBefore(dayjs(min), "day")) throw apiError.badRequest(minText || "The date is too early");
  return ymd(x);
};

/** Value for a DateTime column (defaults to now). */
const toDateTime = (d) => (d ? dayjs(d).toDate() : new Date());

/** True when the date falls inside [from, to] (whole days). */
const inRange = (d, [from, to]) =>
  !dayjs(d).isBefore(dayjs(from).startOf("day")) &&
  !dayjs(d).isAfter(dayjs(to).endOf("day"));

/** Bangla digits (০১৭…, typed on a Bangla keyboard) as 0-9. */
const enDigits = (v) => String(v ?? "").replace(/[০-৯]/g, (c) => c.charCodeAt(0) - 0x09e6);

/** Phone numbers compare by digits only; +880 / 880 / 00880 prefixes match the local 01… form. */
const normPhone = (p) => {
  const d = enDigits(p).replace(/\D/g, "").replace(/^00(?=880)/, "");
  return d.length === 13 && d.startsWith("880") ? d.slice(2) : d;
};

/**
 * A Bangladesh mobile number as 01XXXXXXXXX (01[3-9] + 8 digits), or null when it isn't one.
 * +880 / 880 in front, spaces and dashes are fine.
 */
const bdMobile = (p) => {
  let d = enDigits(p).replace(/[\s-]/g, "").replace(/^00880/, "+880");
  if (d.startsWith("+880")) d = d.slice(3);
  else if (/^8801\d{9}$/.test(d)) d = d.slice(2);
  return /^01[3-9]\d{8}$/.test(d) ? d : null;
};

const normEmail = (e) => String(e || "").trim().toLowerCase();

/** Map of id → row. */
const indexBy = (list, key = "id") => new Map(list.map((x) => [x[key], x]));

/** Sum of fn(row) over a list. */
const sumBy = (list, fn) => list.reduce((a, x) => a + (Number(fn(x)) || 0), 0);

/** storeId + companyId of the signed-in user – spread into every create. */
const tenant = (req) => ({ storeId: req.storeId, companyId: req.companyId });

/** Context the stock engine needs: tenant, store code (document numbers) and the acting user. */
const ctxOf = (req) => ({
  storeId: req.storeId,
  companyId: req.companyId,
  storeCode: req.storeCode,
  userId: req.user?.id,
});

/** Query string list: "a,b" or ["a","b"] → ["a","b"] (empty → null). */
const listParam = (v) => {
  if (v === undefined || v === null || v === "") return null;
  const arr = Array.isArray(v) ? v : String(v).split(",");
  const clean = arr.map((x) => String(x).trim()).filter(Boolean);
  return clean.length ? clean : null;
};

const boolParam = (v) => v === true || v === "true" || v === "1";

module.exports = {
  pastDay,
  enDigits,
  r2,
  r3,
  r6,
  ymd,
  today,
  toDate,
  toDateTime,
  inRange,
  normPhone,
  bdMobile,
  normEmail,
  indexBy,
  sumBy,
  tenant,
  ctxOf,
  listParam,
  boolParam,
};
