const dayjs = require("dayjs");
const { r2 } = require("../../utils/helperFunction");

/**
 * কিস্তি (installment) arithmetic. Pure functions, no database.
 *
 *   to pay in installments (financed) = cash price − down payment + charge
 *   charge: none | fixed taka | flat percent of (cash price − down payment)
 *   each installment = financed ÷ count rounded UP to the shop's step; the last one takes what is left
 *
 * What each installment has received is not stored. It is worked out from the invoice due:
 *   settled = Σ installment amounts − invoice due   (clamped to 0 … Σ)
 * and spread over the installments oldest first. So a payment taken anywhere (installment page, Dues page)
 * keeps the schedule right, and a short or missed installment simply stays open and is carried forward.
 */

const FREQUENCIES = ["daily", "weekly", "monthly"];
const CHARGE_TYPES = ["none", "fixed", "percent"];
const ROUNDINGS = [1, 5, 10, 50, 100];
const DOC_KEYS = ["customerPhoto", "customerNidFront", "customerNidBack", "guarantorNidFront", "guarantorNidBack"];
const TEMPLATE_KEYS = ["inst_reminder", "inst_overdue", "inst_payment", "inst_plan"];
const MAX_COUNT = 360;

const DEFAULTS = {
  frequency: "monthly",
  count: 6,
  chargeType: "none",
  chargeRate: 0,
  minDownPercent: 0,
  rounding: 1,
  graceDays: 0, // days after the date before an installment counts as overdue (and a late fee applies)
  defaultAfter: 3, // this many overdue installments make the plan defaulted (খেলাপি)
  skipWeekday: null, // daily plans: weekday without an installment (5 = Friday)
  lateFee: { on: false, amount: 0 },
  reminder: { on: true, daysBefore: [3, 1], onDueDay: true, daysAfter: [1, 7], sendHour: 10, paymentSms: true, planSms: false },
  templates: {},
};

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const intIn = (v, lo, hi, d) => {
  const n = Math.round(num(v, d));
  return Math.min(hi, Math.max(lo, n));
};
/** "3, 1" / [3,1] → [1, 3] distinct whole days 1…60, at most 5. */
const dayList = (v, d) => {
  const arr = Array.isArray(v) ? v : v === undefined || v === null ? d : String(v).split(/[,\s]+/);
  return [...new Set(arr.map((x) => Math.round(Number(x))).filter((x) => Number.isFinite(x) && x >= 1 && x <= 60))].sort((a, b) => a - b).slice(0, 5);
};

/** A shop's installment settings with every default filled in (never throws). */
const normSettings = (raw) => {
  const s = raw && typeof raw === "object" ? raw : {};
  const r = s.reminder && typeof s.reminder === "object" ? s.reminder : {};
  const lf = s.lateFee && typeof s.lateFee === "object" ? s.lateFee : {};
  const D = DEFAULTS;
  const templates = {};
  TEMPLATE_KEYS.forEach((k) => {
    const v = s.templates && typeof s.templates[k] === "string" ? s.templates[k].trim() : "";
    if (v) templates[k] = v.slice(0, 480);
  });
  return {
    frequency: FREQUENCIES.includes(s.frequency) ? s.frequency : D.frequency,
    count: intIn(s.count, 1, MAX_COUNT, D.count),
    chargeType: CHARGE_TYPES.includes(s.chargeType) ? s.chargeType : D.chargeType,
    chargeRate: Math.max(0, r2(num(s.chargeRate, D.chargeRate))),
    minDownPercent: Math.min(100, Math.max(0, r2(num(s.minDownPercent, D.minDownPercent)))),
    rounding: ROUNDINGS.includes(Number(s.rounding)) ? Number(s.rounding) : D.rounding,
    graceDays: intIn(s.graceDays, 0, 60, D.graceDays),
    defaultAfter: intIn(s.defaultAfter, 1, 60, D.defaultAfter),
    skipWeekday: s.skipWeekday === null || s.skipWeekday === undefined || s.skipWeekday === "" ? null : intIn(s.skipWeekday, 0, 6, 5),
    lateFee: { on: !!lf.on, amount: Math.max(0, r2(num(lf.amount, 0))) },
    reminder: {
      on: r.on === undefined ? D.reminder.on : !!r.on,
      daysBefore: dayList(r.daysBefore, D.reminder.daysBefore),
      onDueDay: r.onDueDay === undefined ? D.reminder.onDueDay : !!r.onDueDay,
      daysAfter: dayList(r.daysAfter, D.reminder.daysAfter),
      sendHour: intIn(r.sendHour, 9, 20, D.reminder.sendHour),
      paymentSms: r.paymentSms === undefined ? D.reminder.paymentSms : !!r.paymentSms,
      planSms: r.planSms === undefined ? D.reminder.planSms : !!r.planSms,
    },
    templates,
  };
};

/** Charge on what is left after the down payment: whole taka (percent is rounded to the nearest taka). */
const chargeOf = (left, type, rate) => {
  if (type === "fixed") return r2(Math.max(0, num(rate)));
  if (type === "percent") return Math.round((Math.max(0, num(left)) * Math.max(0, num(rate))) / 100);
  return 0;
};

/** Due dates: monthly keeps the day of month (31 → last day of a short month), weekly +7, daily skips one weekday. */
const dueDates = (first, count, frequency, skipWeekday = null) => {
  const d0 = dayjs(first);
  if (!d0.isValid()) throw new Error("Bad first installment date");
  if (frequency === "monthly") return Array.from({ length: count }, (_, i) => d0.add(i, "month").format("YYYY-MM-DD"));
  if (frequency === "weekly") return Array.from({ length: count }, (_, i) => d0.add(i * 7, "day").format("YYYY-MM-DD"));
  const out = [];
  let d = d0;
  while (out.length < count) {
    if (skipWeekday === null || skipWeekday === undefined || d.day() !== Number(skipWeekday)) out.push(d.format("YYYY-MM-DD"));
    d = d.add(1, "day");
  }
  return out;
};

/**
 * The date `n` periods after `date`. anchorDay: the plan's day of the month (31): a date cut short by February
 * (28) goes back to it in the longer months after.
 */
const addPeriods = (date, n, frequency, skipWeekday = null, anchorDay = null) => {
  const next = dueDates(date, n + 1, frequency, skipWeekday)[n];
  if (frequency !== "monthly" || !anchorDay) return next;
  const from = dayjs(date);
  if (from.date() !== from.daysInMonth() || anchorDay <= from.date()) return next;
  const to = dayjs(next);
  return to.date(Math.min(anchorDay, to.daysInMonth())).format("YYYY-MM-DD");
};

/** The date one period after `date` (used to add an installment at the end). */
const nextDate = (date, frequency, skipWeekday = null, anchorDay = null) => addPeriods(date, 1, frequency, skipWeekday, anchorDay);

/**
 * Equal installments rounded up to `rounding` taka, the last one smaller.
 * Returns [{ no, dueDate, amount }] or throws an Error with a user message.
 */
const buildSchedule = ({ total, count, frequency, firstDueDate, rounding = 1, skipWeekday = null, startNo = 1 }) => {
  const F = r2(total);
  const n = Math.round(Number(count));
  if (!(F > 0)) throw new Error("Nothing is left to pay in installments");
  if (!(n >= 1 && n <= MAX_COUNT)) throw new Error(`Installments must be 1 to ${MAX_COUNT}`);
  const up = (x, step) => Math.ceil(x / step - 1e-9) * step;
  let per = up(F / n, rounding || 1);
  if (n > 1 && per * (n - 1) >= F) per = up(F / n, 1); // the step is too big for this total: whole taka
  const dates = dueDates(firstDueDate, n, frequency, skipWeekday);
  if (n > 1 && per * (n - 1) >= F) {
    // rounding up would use the money before the last one (৳1,000 in 60 days): whole taka, 1 more on the first ones
    const base = Math.floor(F / n + 1e-9);
    if (base < 1) throw new Error("Too many installments for this amount");
    const more = Math.floor(F - base * n + 1e-9);
    const before = base * (n - 1) + Math.min(more, n - 1);
    return dates.map((dueDate, i) => ({ no: startNo + i, dueDate, amount: i === n - 1 ? r2(F - before) : base + (i < more ? 1 : 0) }));
  }
  return dates.map((dueDate, i) => ({ no: startNo + i, dueDate, amount: i === n - 1 ? r2(F - per * (n - 1)) : per }));
};

const ymd = (d) => (d ? String(d).slice(0, 10) : null);

/**
 * The schedule with what each installment has received, oldest first.
 *   rows: [{ id, no, dueDate, amount, paid, remaining, status, daysLate }]
 *   status: paid | upcoming | due (today, or late but inside the grace days) | overdue | moved (0 after a reschedule)
 * `due` is the invoice due (fees are paid when they are added, so it is only installments).
 */
const deriveRows = (schedule, due, { today = dayjs().format("YYYY-MM-DD"), graceDays = 0 } = {}) => {
  const list = [...schedule].sort((a, b) => a.no - b.no);
  const sum = r2(list.reduce((a, x) => a + Number(x.amount), 0));
  let settled = Math.min(sum, Math.max(0, r2(sum - Math.max(0, Number(due) || 0))));
  const t = dayjs(today);
  return list.map((x) => {
    const amount = r2(x.amount);
    const paid = r2(Math.min(amount, settled));
    settled = r2(settled - paid);
    const remaining = r2(amount - paid);
    const dueDate = ymd(x.dueDate);
    const late = t.diff(dayjs(dueDate), "day"); // > 0 = days past the date
    let status;
    if (amount <= 0.004) status = "moved"; // emptied by a reschedule: its money moved to other installments
    else if (remaining <= 0.004) status = "paid";
    else if (late < 0) status = "upcoming";
    else if (late <= graceDays) status = "due";
    else status = "overdue";
    return { id: x.id, no: x.no, dueDate, amount, paid, remaining: Math.max(0, remaining), status, daysLate: status === "overdue" || status === "due" ? late : 0 };
  });
};

const STATUS_ORDER = ["defaulted", "ended", "overdue", "active", "completed", "cancelled"];

/**
 * Plan summary from its rows.
 *   status: cancelled | completed | defaulted (≥ defaultAfter overdue) | ended (last date passed, money left) | overdue | active
 *   nowDue: what should be paid today (everything up to today); arrears: what was due before today
 */
const summarize = (plan, rows, { today = dayjs().format("YYYY-MM-DD"), defaultAfter = 3 } = {}) => {
  const total = r2(rows.reduce((a, x) => a + x.amount, 0));
  const remaining = r2(rows.reduce((a, x) => a + x.remaining, 0));
  const open = rows.filter((x) => x.remaining > 0);
  const overdueRows = open.filter((x) => x.status === "overdue");
  const nowDue = r2(open.filter((x) => x.dueDate <= today).reduce((a, x) => a + x.remaining, 0));
  const arrears = r2(open.filter((x) => x.dueDate < today).reduce((a, x) => a + x.remaining, 0));
  const next = open[0] || null;
  const nextFuture = open.find((x) => x.dueDate >= today) || null;
  const last = rows[rows.length - 1];
  let status = "active";
  if (plan.status === "cancelled") status = "cancelled";
  else if (remaining <= 0.004) status = "completed";
  else if (overdueRows.length >= defaultAfter) status = "defaulted";
  else if (last && last.dueDate < today && overdueRows.length) status = "ended";
  else if (overdueRows.length) status = "overdue";
  const oldestLate = overdueRows.length ? Math.max(...overdueRows.map((x) => x.daysLate)) : 0;
  return {
    status,
    total,
    paid: r2(total - remaining),
    remaining,
    nowDue,
    arrears,
    overdueAmount: r2(overdueRows.reduce((a, x) => a + x.remaining, 0)),
    overdueCount: overdueRows.length,
    oldestLate,
    paidCount: rows.filter((x) => x.remaining <= 0.004 && x.amount > 0).length,
    count: rows.filter((x) => x.amount > 0).length,
    next: next ? { no: next.no, dueDate: next.dueDate, remaining: next.remaining, amount: next.amount } : null,
    nextFuture: nextFuture ? { no: nextFuture.no, dueDate: nextFuture.dueDate, remaining: nextFuture.remaining } : null,
    lastDate: last?.dueDate || null,
  };
};

/** How an amount is shared over the open installments (oldest first): [{ no, applied, full }]. */
const applyPreview = (rows, amount) => {
  let left = r2(amount);
  const out = [];
  for (const x of rows) {
    if (left <= 0) break;
    if (x.remaining <= 0) continue;
    const applied = r2(Math.min(left, x.remaining));
    left = r2(left - applied);
    out.push({ no: x.no, applied, full: applied >= x.remaining - 0.004 });
  }
  return { parts: out, over: left };
};

/**
 * Late fees that apply now: one per installment past its date + grace days that still has money left and has
 * not had a fee (paid or waived). [{ no, amount }]
 */
const feesDue = (rows, settings, fees = [], today = dayjs().format("YYYY-MM-DD")) => {
  if (!settings.lateFee.on || !(settings.lateFee.amount > 0)) return [];
  const taken = new Set(fees.map((f) => f.no));
  const t = dayjs(today);
  return rows
    .filter((x) => x.remaining > 0 && !taken.has(x.no) && t.diff(dayjs(x.dueDate), "day") > settings.graceDays)
    .map((x) => ({ no: x.no, amount: settings.lateFee.amount }));
};

module.exports = {
  FREQUENCIES,
  CHARGE_TYPES,
  ROUNDINGS,
  DOC_KEYS,
  TEMPLATE_KEYS,
  MAX_COUNT,
  DEFAULTS,
  STATUS_ORDER,
  normSettings,
  chargeOf,
  dueDates,
  addPeriods,
  nextDate,
  buildSchedule,
  deriveRows,
  summarize,
  applyPreview,
  feesDue,
  dayList,
};
