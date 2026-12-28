const dayjs = require("dayjs");
const apiError = require("./apiError");
const { toDate, ymd } = require("./helperFunction");

/**
 * The warranty of a product and of a sale line, in one place.
 *
 * Terms: { months, days, by, note }. A period is months (1 year = 12) or days (7 days replacement), never both.
 * by: who gives it, "company" (the brand) or "shop" (the seller); null = not said.
 *
 * A sale keeps the terms it was sold with on its lines (InvoiceDetails.warranty*). Lines from before that have
 * null in both periods: they show the product's warranty of now (IMEI units kept their own end date all along).
 */
const MAX_MONTHS = 120;
const MAX_DAYS = 365;
const GIVERS = ["company", "shop"];
const NOTE_LENGTH = 200;
const NO_WARRANTY = Object.freeze({ months: 0, days: 0, by: null, note: null });

/** Whether the shop gives warranty: its own switch, or the IMEI switch for a shop from before there was one. */
const usesWarranty = (store) => !!(store?.useWarranty ?? store?.useSerials);

const hasPeriod = (t) => !!t && (t.months > 0 || t.days > 0);

const wholeNumber = (v, what) => {
  if (v === undefined || v === null || v === "") return 0;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw apiError.badRequest(`Warranty: enter ${what} as a whole number`);
  return n;
};

/** Terms typed by a user → checked. A period over the limit is refused, never cut down. */
const readTerms = (raw) => {
  const x = raw && typeof raw === "object" ? raw : {};
  const months = wholeNumber(x.months, "the months");
  const days = wholeNumber(x.days, "the days");
  if (months && days) throw apiError.badRequest("Warranty: choose days, months or years, not two of them");
  if (months > MAX_MONTHS) throw apiError.badRequest(`Warranty can be at most ${MAX_MONTHS} months (10 years)`);
  if (days > MAX_DAYS) throw apiError.badRequest(`Warranty can be at most ${MAX_DAYS} days. Use months or years for a longer one`);
  const note = String(x.note ?? "").trim().slice(0, NOTE_LENGTH) || null;
  if (!months && !days) return { ...NO_WARRANTY, note };
  return { months, days, by: GIVERS.includes(x.by) ? x.by : null, note };
};

/** The warranty a product is sold with. */
const termsOfProduct = (p) => {
  const t = { months: p?.warrantyMonths || 0, days: p?.warrantyDays || 0 };
  if (!hasPeriod(t)) return { ...NO_WARRANTY };
  return { ...t, by: p.warrantyBy || null, note: p.warrantyNote || null };
};

/** Same warranty for the customer. Without a period nothing else counts. */
const sameTerms = (a, b) => {
  if (!hasPeriod(a) && !hasPeriod(b)) return true;
  return a.months === b.months && a.days === b.days && (a.by || null) === (b.by || null) && (a.note || null) === (b.note || null);
};

/** Last day of a warranty that starts on `soldAt` as "YYYY-MM-DD" (the sale day counts: 28 Dec + 1 year → 27 Dec), or null. */
const endOf = (soldAt, t) => (hasPeriod(t) ? ymd(dayjs(soldAt).add(t.months, "month").add(t.days, "day").subtract(1, "day")) : null);

/** The period that gives this end date (an IMEI unit sold before the terms were saved on the sale). */
const periodOfEnd = (soldAt, until) => {
  if (!until) return { months: 0, days: 0 };
  const end = ymd(until);
  for (let m = 1; m <= MAX_MONTHS; m += 1) if (endOf(soldAt, { months: m, days: 0 }) === end) return { months: m, days: 0 };
  const days = dayjs(end).diff(dayjs(ymd(soldAt)), "day") + 1;
  return days > 0 ? { months: 0, days } : { months: 0, days: 0 };
};

/**
 * The warranty of a sale line: { months, days, by, note, until, changed, saved }.
 * detail: the InvoiceDetails row. Not saved on the sale (before this was kept): from its IMEI unit's own end date when
 * it has one (`unit`: { warrantyUntil }), else the product's warranty of now.
 */
const lineTerms = (detail, product, soldAt, unit = null) => {
  const saved = detail.warrantyMonths !== null && detail.warrantyMonths !== undefined ? true : detail.warrantyDays !== null && detail.warrantyDays !== undefined;
  if (saved) {
    const t = { months: detail.warrantyMonths || 0, days: detail.warrantyDays || 0, by: detail.warrantyBy || null, note: detail.warrantyNote || null };
    return { ...t, until: detail.warrantyUntil ? ymd(detail.warrantyUntil) : null, changed: !!detail.warrantyChanged, saved };
  }
  const now = termsOfProduct(product);
  if (unit) {
    const t = periodOfEnd(soldAt, unit.warrantyUntil);
    return { ...t, by: hasPeriod(t) ? product?.warrantyBy || null : null, note: hasPeriod(t) ? product?.warrantyNote || null : null, until: unit.warrantyUntil ? ymd(unit.warrantyUntil) : null, changed: false, saved };
  }
  return { ...now, until: endOf(soldAt, now), changed: false, saved };
};

/** Terms → the columns of InvoiceDetails. */
const lineColumns = (t, until, changed) => ({
  warrantyMonths: t.months || 0,
  warrantyDays: t.days || 0,
  warrantyBy: hasPeriod(t) ? t.by || null : null,
  warrantyNote: hasPeriod(t) ? t.note || null : null,
  warrantyUntil: until ? toDate(until) : null,
  warrantyChanged: !!changed,
});

module.exports = { MAX_MONTHS, MAX_DAYS, GIVERS, NO_WARRANTY, usesWarranty, hasPeriod, readTerms, termsOfProduct, sameTerms, endOf, periodOfEnd, lineTerms, lineColumns };
