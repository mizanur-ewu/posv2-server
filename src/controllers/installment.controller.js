const dayjs = require("dayjs");
const { logger } = require("../utils/logger");
const { prisma } = require("../config/db");
const apiError = require("../utils/apiError");
const { r2, ctxOf, toDate } = require("../utils/helperFunction");
const { storeTransaction } = require("../utils/storeTransaction");
const { queueSms } = require("../services/sms/sms");
const S = require("../services/installment/schedule");
const I = require("../services/installment/installment");
const M = require("../services/installment/sms");
const D = require("../services/installment/docs");

/**
 * কিস্তি (installment sales): /api/v1/installment
 * The money lives on the sale's invoice (see src/services/installment/schedule.js); these screens read the
 * plans, take installment payments and manage the schedule. Works only while the shop has installments on.
 */

const today = () => dayjs().format("YYYY-MM-DD");

/** Rejects every installment call while the shop has the option off (settings calls excepted). */
exports.requireOn = async (req, res, next) => {
  try {
    const store = await prisma.store.findUnique({ where: { id: req.storeId }, select: { useInstallment: true } });
    if (!store?.useInstallment) throw apiError.forbidden("Installment sales are turned off in Settings");
    next();
  } catch (error) {
    next(error);
  }
};

/** Names for users and payment methods (small lookups, not the full product catalogue). */
const lookups = async (storeId) => {
  const [users, methods] = await Promise.all([
    prisma.user.findMany({ where: { storeId }, select: { id: true, name: true } }),
    prisma.paymentMethod.findMany({ select: { id: true, name: true } }),
  ]);
  const u = new Map(users.map((x) => [x.id, x.name]));
  const m = new Map(methods.map((x) => [x.id, x.name]));
  return { uName: (id) => u.get(id) || "", method: (id) => m.get(id) || "" };
};

/**
 * Every plan of the shop with its rows and summary as of today.
 * where: extra plan filter. Returns { settings, list: [{ plan, invoice, customer, rows, summary }] }.
 */
const loadPlans = async (storeId, where = {}, day = today()) => {
  const store = await prisma.store.findUnique({ where: { id: storeId }, select: { installmentSettings: true } });
  const settings = S.normSettings(store?.installmentSettings);
  const plans = await prisma.installmentPlan.findMany({ where: { storeId, ...where }, include: { schedule: { orderBy: { no: "asc" } }, fees: true }, orderBy: { createdAt: "desc" } });
  const [invoices, customers] = await Promise.all([
    prisma.salesInvoice.findMany({ where: { id: { in: plans.map((p) => p.salesInvoiceId) } }, select: I.INVOICE_SELECT }),
    prisma.customer.findMany({ where: { id: { in: [...new Set(plans.map((p) => p.customerId))] } }, select: { id: true, name: true, phone: true, address: true } }),
  ]);
  const inv = new Map(invoices.map((x) => [x.id, x]));
  const cus = new Map(customers.map((x) => [x.id, x]));
  const list = plans.map((plan) => {
    const invoice = inv.get(plan.salesInvoiceId);
    const { rows, summary } = I.viewOf(plan, invoice, settings, day);
    return { plan, invoice, customer: cus.get(plan.customerId) || null, rows, summary };
  });
  return { settings, list };
};

/** A plan as one list row. */
const listRow = ({ plan, invoice, customer, summary }) => ({
  id: plan.id,
  planNo: plan.planNo,
  invoiceId: invoice.id,
  invoiceNo: invoice.invoiceNo,
  soldDate: invoice.soldDate,
  customerId: plan.customerId,
  customer: customer?.name || "",
  phone: customer?.phone || "",
  guarantorName: plan.guarantorName,
  guarantorPhone: plan.guarantorPhone,
  frequency: plan.frequency,
  cashPrice: plan.cashPrice,
  downPayment: plan.downPayment,
  chargeAmount: plan.chargeAmount,
  financed: plan.financed,
  createdAt: plan.createdAt,
  ...summary,
});

/* ---------------- settings ---------------- */
/** The shop's installment settings (with defaults), default SMS texts, and how many plans are running. */
exports.getSettings = async (req, res, next) => {
  try {
    const store = await prisma.store.findUnique({ where: { id: req.storeId }, select: { useInstallment: true, installmentSettings: true, smsSettings: true } });
    const [running] = await Promise.all([prisma.installmentPlan.count({ where: { storeId: req.storeId, status: "active" } })]);
    const settings = S.normSettings(store.installmentSettings);
    return res.status(200).json({
      status: "success",
      data: { on: store.useInstallment, settings, defaults: S.DEFAULTS, templates: M.TEMPLATES, words: { bn: { arrears: " (আগের ৳{a} সহ)" }, en: { arrears: " (with Tk {a} left from before)" } }, running },
    });
  } catch (error) {
    next(error);
  }
};

/** Saves the settings. Body: any part of normSettings(); what is not sent keeps its value. */
exports.updateSettings = async (req, res, next) => {
  try {
    const b = req.body || {};
    const store = await prisma.store.findUnique({ where: { id: req.storeId }, select: { installmentSettings: true } });
    const cur = S.normSettings(store.installmentSettings);
    const merged = {
      ...cur,
      ...b,
      lateFee: { ...cur.lateFee, ...(b.lateFee || {}) },
      reminder: { ...cur.reminder, ...(b.reminder || {}) },
      templates: b.templates !== undefined ? b.templates : cur.templates,
    };
    if (b.chargeType === "percent" && Number(b.chargeRate) > 100) throw apiError.badRequest("Installment charge can be at most 100%");
    if (b.templates && typeof b.templates === "object") {
      Object.values(b.templates).forEach((v) => {
        if (String(v || "").length > 480) throw apiError.badRequest("A message can be at most 480 characters");
      });
    }
    const clean = S.normSettings(merged);
    await prisma.store.update({ where: { id: req.storeId }, data: { installmentSettings: clean } });
    return res.status(200).json({ status: "success", message: "Installment settings saved", data: clean });
  } catch (error) {
    logger.error(`Installment settings error: ${error.message}`);
    next(error);
  }
};

/* ---------------- lists ---------------- */
/** All plans. Filters: status (active | overdue | defaulted | ended | completed | cancelled | open), q (name / phone / no). */
exports.getPlans = async (req, res, next) => {
  try {
    const { list } = await loadPlans(req.storeId);
    const { status, q } = req.query;
    let rows = list.map(listRow);
    if (status === "open") rows = rows.filter((x) => !["completed", "cancelled"].includes(x.status));
    else if (status) rows = rows.filter((x) => x.status === status);
    if (q) {
      const s = String(q).toLowerCase();
      rows = rows.filter((x) => [x.planNo, x.invoiceNo, x.customer, x.phone, x.guarantorPhone].some((v) => String(v || "").toLowerCase().includes(s)));
    }
    const open = list.filter((x) => !["completed", "cancelled"].includes(x.summary.status));
    const cards = {
      running: open.length,
      remaining: r2(open.reduce((a, x) => a + x.summary.remaining, 0)),
      overdue: r2(open.reduce((a, x) => a + x.summary.overdueAmount, 0)),
      overduePlans: open.filter((x) => x.summary.overdueCount > 0).length,
      defaulted: open.filter((x) => x.summary.status === "defaulted").length,
    };
    return res.status(200).json({ status: "success", results: rows.length, data: rows, cards });
  } catch (error) {
    logger.error(`Installment list error: ${error.message}`);
    next(error);
  }
};

/** For collectors: what is to be paid by today (today, in grace, overdue), plus the next `days` days. */
exports.getToday = async (req, res, next) => {
  try {
    const days = Math.min(30, Math.max(0, Number(req.query.days ?? 7) || 0));
    const day = today();
    const until = dayjs().add(days, "day").format("YYYY-MM-DD");
    const { list } = await loadPlans(req.storeId, { status: "active" });
    const due = [];
    const soon = [];
    list.forEach((x) => {
      if (["completed", "cancelled"].includes(x.summary.status)) return;
      const base = listRow(x);
      if (x.summary.nowDue > 0) {
        const oldest = x.rows.find((r) => r.remaining > 0);
        due.push({ ...base, dueDate: oldest?.dueDate, todayAmount: r2(x.rows.filter((r) => r.dueDate === day).reduce((a, r) => a + r.remaining, 0)) });
      }
      // every installment of the coming days (a daily plan has several), also of a customer who is behind now
      const coming = x.rows.filter((r) => r.remaining > 0 && r.dueDate > day && r.dueDate <= until);
      if (coming.length) soon.push({ ...base, dueDate: coming[0].dueDate, amount: r2(coming.reduce((a, r) => a + r.remaining, 0)), no: coming[0].no, installments: coming.length });
    });
    due.sort((a, b) => b.oldestLate - a.oldestLate || String(a.dueDate).localeCompare(String(b.dueDate)));
    soon.sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate)));
    return res.status(200).json({
      status: "success",
      data: { due, soon, totals: { due: r2(due.reduce((a, x) => a + x.nowDue, 0)), today: r2(due.reduce((a, x) => a + x.todayAmount, 0)), soon: r2(soon.reduce((a, x) => a + x.amount, 0)) } },
    });
  } catch (error) {
    logger.error(`Installment today error: ${error.message}`);
    next(error);
  }
};

/**
 * Sale invoices that are on installments: { invoiceId: { id, planNo, status, charged } } (Dues and Sales History tag them).
 * charged: the installment charge a cancelled plan left on the bill, so starting it again doesn't charge twice unnoticed.
 */
exports.getInvoiceMap = async (req, res, next) => {
  try {
    const plans = await prisma.installmentPlan.findMany({ where: { storeId: req.storeId }, select: { id: true, planNo: true, status: true, salesInvoiceId: true, fees: true } });
    const cancelled = plans.filter((p) => p.status === "cancelled").map((p) => p.salesInvoiceId);
    const invoices = cancelled.length ? await prisma.salesInvoice.findMany({ where: { id: { in: cancelled } }, select: { id: true, extraCharge: true } }) : [];
    const extra = new Map(invoices.map((i) => [i.id, i.extraCharge]));
    const charged = (p) => (p.status === "cancelled" ? Math.max(0, r2((extra.get(p.salesInvoiceId) || 0) - I.paidFees(p.fees))) : 0);
    const data = Object.fromEntries(plans.map((p) => [p.salesInvoiceId, { id: p.id, planNo: p.planNo, status: p.status, charged: charged(p) }]));
    return res.status(200).json({ status: "success", data });
  } catch (error) {
    next(error);
  }
};

/* ---------------- one plan ---------------- */
const REMINDER_LABEL = (kind) => kind;

const planDetail = async (storeId, id) => {
  const plan = await prisma.installmentPlan.findFirst({
    where: { storeId, id },
    include: { schedule: { orderBy: { no: "asc" } }, fees: { orderBy: { createdAt: "asc" } }, history: { orderBy: { createdAt: "desc" } }, reminders: { orderBy: { createdAt: "desc" } } },
  });
  if (!plan) throw apiError.notFound("Installment plan not found");
  const store = await prisma.store.findUnique({ where: { id: storeId }, select: { installmentSettings: true } });
  const settings = S.normSettings(store?.installmentSettings);
  const [invoice, customer, payments, L] = await Promise.all([
    prisma.salesInvoice.findUnique({ where: { id: plan.salesInvoiceId }, select: { ...I.INVOICE_SELECT, subtotal: true, vatAmount: true, soldById: true } }),
    prisma.customer.findUnique({ where: { id: plan.customerId }, select: { id: true, name: true, phone: true, address: true } }),
    prisma.customerPayment.findMany({ where: { salesInvoiceId: plan.salesInvoiceId }, orderBy: [{ date: "asc" }, { line: "asc" }] }),
    lookups(storeId),
  ]);
  const { rows, summary } = I.viewOf(plan, invoice, settings);
  const fees = S.feesDue(rows, settings, I.feesOf(plan));
  const logs = plan.reminders.length
    ? new Map((await prisma.smsLog.findMany({ where: { id: { in: plan.reminders.map((r) => r.smsLogId).filter(Boolean) } }, select: { id: true, status: true, message: true, error: true } })).map((l) => [l.id, l]))
    : new Map();
  const schedNo = new Map(plan.schedule.map((s) => [s.id, s.no]));
  const { docs, reminders, history, ...rest } = plan;
  return {
    plan: { ...rest, docs: Object.fromEntries(S.DOC_KEYS.map((k) => [k, !!(docs && docs[k])])) },
    invoice,
    customer,
    rows,
    summary,
    feesDue: fees,
    feeTotal: r2(fees.reduce((a, f) => a + f.amount, 0)),
    settings: { rounding: settings.rounding, graceDays: settings.graceDays, lateFee: settings.lateFee, defaultAfter: settings.defaultAfter, reminder: settings.reminder },
    payments: payments.map((p) => ({ id: p.id, date: p.date, amount: p.amount, method: L.method(p.paymentMethodId), by: L.uName(p.createdById), atSale: !p.dueCollection, remark: p.remark, createdAt: p.createdAt })),
    history: history.map((h) => ({ id: h.id, action: h.action, note: h.note, data: h.data, at: h.createdAt, by: L.uName(h.createdById) })),
    reminders: reminders.map((r) => {
      const log = r.smsLogId ? logs.get(r.smsLogId) : null;
      return { id: r.id, kind: REMINDER_LABEL(r.kind), no: schedNo.get(r.scheduleId), sentOn: r.sentOn, status: log?.status || r.status, error: log?.error || null, message: log?.message || null };
    }),
  };
};

exports.getPlan = async (req, res, next) => {
  try {
    return res.status(200).json({ status: "success", data: await planDetail(req.storeId, req.params.id) });
  } catch (error) {
    next(error);
  }
};

/** Take an installment payment. Body: { amount, paymentMethodId, date, remark, feeAction, sms } */
exports.collect = async (req, res, next) => {
  try {
    const ctx = ctxOf(req);
    const r = await storeTransaction(req.storeId, (tx) => I.collect(tx, ctx, req.params.id, req.body || {}));
    logger.info(`Installment ${r.plan.planNo}: ${r.amount} collected by ${req.user.id}`);
    if (req.body?.sms !== false) M.sendPaymentSms(req.storeId, { plan: r.plan, view: r.view, amount: r.amount, createdById: req.user.id });
    return res.status(200).json({ status: "success", message: "Installment received", data: await planDetail(req.storeId, req.params.id) });
  } catch (error) {
    logger.error(`Installment collect error: ${error.message}`);
    next(error);
  }
};

exports.reschedule = async (req, res, next) => {
  try {
    const ctx = ctxOf(req);
    const r = await storeTransaction(req.storeId, (tx) => I.reschedule(tx, ctx, req.params.id, req.body || {}));
    logger.info(`Installment ${r.plan.planNo} rescheduled (${req.body?.mode}) by ${req.user.id}`);
    return res.status(200).json({ status: "success", message: "Schedule changed", data: await planDetail(req.storeId, req.params.id) });
  } catch (error) {
    logger.error(`Installment reschedule error: ${error.message}`);
    next(error);
  }
};

exports.settle = async (req, res, next) => {
  try {
    const ctx = ctxOf(req);
    const r = await storeTransaction(req.storeId, (tx) => I.settle(tx, ctx, req.params.id, req.body || {}));
    logger.info(`Installment ${r.plan.planNo} paid off (${r.amount}, discount ${r.discount}) by ${req.user.id}`);
    const detail = await planDetail(req.storeId, req.params.id);
    if (r.amount > 0 && req.body?.sms !== false) M.sendPaymentSms(req.storeId, { plan: r.plan, view: detail, amount: r.amount, createdById: req.user.id });
    return res.status(200).json({ status: "success", message: "Plan paid off", data: detail });
  } catch (error) {
    logger.error(`Installment settle error: ${error.message}`);
    next(error);
  }
};

exports.cancel = async (req, res, next) => {
  try {
    const ctx = ctxOf(req);
    const r = await storeTransaction(req.storeId, (tx) => I.cancel(tx, ctx, req.params.id, req.body || {}));
    logger.info(`Installment ${r.plan.planNo} cancelled by ${req.user.id}`);
    return res.status(200).json({ status: "success", message: "Plan cancelled", data: await planDetail(req.storeId, req.params.id) });
  } catch (error) {
    logger.error(`Installment cancel error: ${error.message}`);
    next(error);
  }
};

/** Send a reminder now (by hand): the overdue text when something is behind, else the next installment's. */
exports.remindNow = async (req, res, next) => {
  try {
    const d = await planDetail(req.storeId, req.params.id);
    if (d.plan.status === "cancelled" || !(d.summary.remaining > 0)) throw apiError.badRequest("Nothing is left to remind about");
    if (!d.customer?.phone) throw apiError.badRequest("The customer has no phone number");
    const store = await prisma.store.findUnique({ where: { id: req.storeId }, select: { id: true, name: true, smsSettings: true, installmentSettings: true } });
    const late = d.summary.arrears > 0;
    const row = late ? undefined : d.rows.find((x) => x.remaining > 0);
    const summary = late ? d.summary : { ...d.summary, nowDue: r2(d.summary.arrears + (row?.remaining || 0)) };
    const message = M.messageFor(store, late ? "inst_overdue" : "inst_reminder", { customer: d.customer, plan: d.plan, summary, row });
    const log = await queueSms({ storeId: req.storeId, to: d.customer.phone, message, type: late ? "installment_overdue" : "installment_reminder", createdById: req.user.id });
    await prisma.installmentHistory.create({ data: { planId: d.plan.id, storeId: req.storeId, action: "remind", note: log.status === "queued" ? null : log.error, data: { smsLogId: log.id, status: log.status }, createdById: req.user.id } });
    if (log.status !== "queued") throw apiError.badRequest(log.error || "SMS was not sent");
    return res.status(200).json({ status: "success", message: "Reminder SMS sent", data: { message, parts: log.parts } });
  } catch (error) {
    next(error);
  }
};

/** Change the written details: customer NID, guarantor, note. */
exports.updateInfo = async (req, res, next) => {
  try {
    const plan = await prisma.installmentPlan.findFirst({ where: { storeId: req.storeId, id: req.params.id }, select: { id: true } });
    if (!plan) throw apiError.notFound("Installment plan not found");
    const t = (v, max) => (v === undefined ? undefined : String(v ?? "").trim().slice(0, max) || null);
    const b = req.body || {};
    const data = {
      customerNid: t(b.customerNid, 30),
      guarantorName: t(b.guarantorName, 80),
      guarantorPhone: t(b.guarantorPhone, 20),
      guarantorNid: t(b.guarantorNid, 30),
      guarantorAddress: t(b.guarantorAddress, 200),
      guarantorRelation: t(b.guarantorRelation, 40),
      note: t(b.note, 300),
    };
    Object.keys(data).forEach((k) => data[k] === undefined && delete data[k]);
    await prisma.installmentPlan.update({ where: { id: plan.id }, data });
    await prisma.installmentHistory.create({ data: { planId: plan.id, storeId: req.storeId, action: "info", data: { fields: Object.keys(data) }, createdById: req.user.id } });
    return res.status(200).json({ status: "success", message: "Details saved", data: await planDetail(req.storeId, plan.id) });
  } catch (error) {
    next(error);
  }
};

/* ---------------- pictures (private) ---------------- */
/** Body: { image: data URL | null }. null removes the picture. */
exports.putDoc = async (req, res, next) => {
  try {
    const key = req.params.key;
    if (!S.DOC_KEYS.includes(key)) throw apiError.badRequest("Unknown picture");
    const plan = await prisma.installmentPlan.findFirst({ where: { storeId: req.storeId, id: req.params.id }, select: { id: true, docs: true } });
    if (!plan) throw apiError.notFound("Installment plan not found");
    const img = req.body?.image;
    let name = null;
    if (img) name = await D.saveDoc(req.storeId, D.pictureFromBody(img));
    let old = null;
    try {
      // read and saved under the store's lock: two pictures saved at once must both stay
      await storeTransaction(req.storeId, async (tx) => {
        const now = await tx.installmentPlan.findUnique({ where: { id: plan.id }, select: { docs: true } });
        const docs = now?.docs && typeof now.docs === "object" ? { ...now.docs } : {};
        old = docs[key] || null;
        if (name) docs[key] = name;
        else delete docs[key];
        await tx.installmentPlan.update({ where: { id: plan.id }, data: { docs } });
      });
    } catch (e) {
      if (name) await D.removeDoc(req.storeId, name);
      throw e;
    }
    if (old && old !== name) await D.removeDoc(req.storeId, old);
    await prisma.installmentHistory.create({ data: { planId: plan.id, storeId: req.storeId, action: "docs", data: { key, removed: !name }, createdById: req.user.id } });
    return res.status(200).json({ status: "success", message: name ? "Picture saved" : "Picture removed", data: { key, has: !!name } });
  } catch (error) {
    next(error);
  }
};

exports.getDoc = async (req, res, next) => {
  try {
    const key = req.params.key;
    if (!S.DOC_KEYS.includes(key)) throw apiError.badRequest("Unknown picture");
    const plan = await prisma.installmentPlan.findFirst({ where: { storeId: req.storeId, id: req.params.id }, select: { docs: true } });
    const name = plan?.docs?.[key];
    const f = name ? D.docFile(req.storeId, name) : null;
    if (!f) throw apiError.notFound("Picture not found");
    res.set("Content-Type", f.mime);
    res.set("Cache-Control", "private, max-age=3600");
    return res.sendFile(f.file);
  } catch (error) {
    next(error);
  }
};

/* ---------------- make a plan from an older due sale ---------------- */
/** Body: { invoiceId, ...terms } – the invoice's due is put on installments from now on. */
exports.convert = async (req, res, next) => {
  try {
    const ctx = ctxOf(req);
    const { invoiceId, ...terms } = req.body || {};
    const r = await storeTransaction(req.storeId, (tx) => I.createPlan(tx, ctx, invoiceId, terms, { action: "convert" }));
    logger.info(`Invoice ${r.invoice.invoiceNo} put on installments (${r.plan.planNo}) by ${req.user.id}`);
    return res.status(201).json({ status: "success", message: `${r.plan.planNo} made`, data: await planDetail(req.storeId, r.plan.id) });
  } catch (error) {
    logger.error(`Installment convert error: ${error.message}`);
    next(error);
  }
};

/* ---------------- reports and dashboard ---------------- */
const rangeOf = (q) => {
  const from = dayjs(q.from || dayjs().startOf("month"));
  const to = dayjs(q.to || dayjs());
  if (!from.isValid() || !to.isValid()) throw apiError.badRequest("Invalid date range");
  return { from: from.format("YYYY-MM-DD"), to: to.format("YYYY-MM-DD"), gte: from.startOf("day").toDate(), lte: to.endOf("day").toDate() };
};

/** Installment payments (taken after the plan was made) between two dates. list: plans as loadPlans gives them. */
const collectionsBetween = async (storeId, list, from, to) => {
  const madeAt = new Map(list.map((x) => [x.invoice.id, x.plan.createdAt]));
  const pays = await prisma.customerPayment.findMany({
    where: { storeId, salesInvoiceId: { in: [...madeAt.keys()] }, dueCollection: true, date: { gte: toDate(from), lte: toDate(to) } },
    orderBy: [{ date: "asc" }, { line: "asc" }],
  });
  // due paid before an old sale was put on installments was not an installment
  return pays.filter((p) => p.createdAt >= madeAt.get(p.salesInvoiceId));
};

const BUCKETS = [
  { key: "1-30", lo: 1, hi: 30 },
  { key: "31-60", lo: 31, hi: 60 },
  { key: "61-90", lo: 61, hi: 90 },
  { key: "90+", lo: 91, hi: Infinity },
];

/** Expected (schedule) and collected per month, the last `months` months up to this one. */
const monthly = async (storeId, list, months) => {
  const start = dayjs().subtract(months - 1, "month").startOf("month");
  const end = dayjs().endOf("month");
  const pays = await collectionsBetween(storeId, list, start.format("YYYY-MM-DD"), end.format("YYYY-MM-DD"));
  return Array.from({ length: months }, (_, i) => {
    const m = start.add(i, "month");
    const key = m.format("YYYY-MM");
    const expected = r2(list.filter((x) => x.plan.status !== "cancelled").reduce((a, x) => a + x.rows.filter((r) => r.dueDate.startsWith(key)).reduce((b, r) => b + r.amount, 0), 0));
    // late fees are paid on top: they are not part of what was expected
    const fees = list.reduce((a, x) => a + x.plan.fees.filter((f) => f.status === "paid" && dayjs(f.createdAt).format("YYYY-MM") === key).reduce((b, f) => b + f.amount, 0), 0);
    const collected = Math.max(0, r2(pays.filter((p) => String(p.date).startsWith(key)).reduce((a, p) => a + p.amount, 0) - fees));
    return { month: key, expected, collected, rate: expected > 0 ? Math.round((collected / expected) * 100) : null };
  });
};

/** GET /installment/report/:kind  kinds: collections | upcoming | overdue | sales | expected | income */
exports.getReport = async (req, res, next) => {
  try {
    const kind = req.params.kind;
    const { list } = await loadPlans(req.storeId);
    const L = await lookups(req.storeId);
    const day = today();
    let data;
    if (kind === "collections") {
      const r = rangeOf(req.query);
      const byInvoice = new Map(list.map((x) => [x.invoice.id, x]));
      const pays = await collectionsBetween(req.storeId, list, r.from, r.to);
      const rows = pays.map((p) => {
        const x = byInvoice.get(p.salesInvoiceId);
        return { id: p.id, date: p.date, planId: x.plan.id, planNo: x.plan.planNo, customer: x.customer?.name, phone: x.customer?.phone, amount: p.amount, method: L.method(p.paymentMethodId), by: L.uName(p.createdById), remark: p.remark };
      });
      const byMethod = {};
      rows.forEach((x) => (byMethod[x.method] = r2((byMethod[x.method] || 0) + x.amount)));
      data = { rows, total: r2(rows.reduce((a, x) => a + x.amount, 0)), byMethod, from: r.from, to: r.to };
    } else if (kind === "upcoming") {
      const days = Math.min(90, Math.max(1, Number(req.query.days) || 7));
      const until = dayjs().add(days, "day").format("YYYY-MM-DD");
      const rows = [];
      list
        .filter((x) => x.plan.status !== "cancelled")
        .forEach((x) => x.rows.filter((r) => r.remaining > 0 && r.dueDate >= day && r.dueDate <= until).forEach((r) => rows.push({ planId: x.plan.id, planNo: x.plan.planNo, customer: x.customer?.name, phone: x.customer?.phone, no: r.no, dueDate: r.dueDate, amount: r.remaining, arrears: x.summary.arrears })));
      rows.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
      data = { rows, total: r2(rows.reduce((a, x) => a + x.amount, 0)), days };
    } else if (kind === "overdue") {
      const buckets = Object.fromEntries(BUCKETS.map((b) => [b.key, 0]));
      const rows = list
        .filter((x) => x.plan.status !== "cancelled" && x.summary.overdueCount > 0)
        .map((x) => {
          x.rows.filter((r) => r.status === "overdue").forEach((r) => {
            const b = BUCKETS.find((k) => r.daysLate >= k.lo && r.daysLate <= k.hi) || BUCKETS[0];
            buckets[b.key] = r2(buckets[b.key] + r.remaining);
          });
          return { ...listRow(x) };
        })
        .sort((a, b) => b.oldestLate - a.oldestLate);
      data = { rows, buckets, total: r2(rows.reduce((a, x) => a + x.overdueAmount, 0)), defaulted: rows.filter((x) => x.status === "defaulted").length };
    } else if (kind === "sales") {
      const r = rangeOf(req.query);
      const rows = list.filter((x) => x.plan.createdAt >= r.gte.toISOString() && x.plan.createdAt <= r.lte.toISOString()).map(listRow).reverse();
      const sum = (k) => r2(rows.reduce((a, x) => a + (Number(x[k]) || 0), 0));
      data = { rows, totals: { plans: rows.length, cashPrice: sum("cashPrice"), downPayment: sum("downPayment"), chargeAmount: sum("chargeAmount"), financed: sum("financed") }, from: r.from, to: r.to };
    } else if (kind === "expected") {
      const months = Math.min(24, Math.max(1, Number(req.query.months) || 6));
      data = { months: await monthly(req.storeId, list, months) };
    } else if (kind === "income") {
      const r = rangeOf(req.query);
      const inRange = (iso) => iso >= r.gte.toISOString() && iso <= r.lte.toISOString();
      // goods that came back took their share of the charge with them
      const kept = (x) => {
        const bill = x.invoice.totalAmount - I.paidFees(x.plan.fees);
        return bill > 0 ? Math.max(0, 1 - x.invoice.returnedAmount / bill) : 0;
      };
      const charges = list
        .filter((x) => inRange(x.plan.createdAt) && r2(x.plan.chargeAmount * kept(x)) > 0)
        .map((x) => ({ date: x.plan.createdAt, planId: x.plan.id, planNo: x.plan.planNo, customer: x.customer?.name, amount: r2(x.plan.chargeAmount * kept(x)) }));
      const fees = [];
      list.forEach((x) => x.plan.fees.filter((f) => inRange(f.createdAt)).forEach((f) => fees.push({ date: f.createdAt, planId: x.plan.id, planNo: x.plan.planNo, customer: x.customer?.name, no: f.no, amount: f.amount, status: f.status, by: L.uName(f.createdById) })));
      const settles = await prisma.installmentHistory.findMany({ where: { storeId: req.storeId, action: "settle", createdAt: { gte: r.gte, lte: r.lte } } });
      const byId = new Map(list.map((x) => [x.plan.id, x]));
      const discounts = settles
        .filter((h) => Number(h.data?.discount) > 0)
        .map((h) => ({ date: h.createdAt, planId: h.planId, planNo: byId.get(h.planId)?.plan.planNo, customer: byId.get(h.planId)?.customer?.name, amount: Number(h.data.discount), by: L.uName(h.createdById) }));
      const t = (arr, f = () => true) => r2(arr.filter(f).reduce((a, x) => a + x.amount, 0));
      data = {
        charges,
        fees,
        discounts,
        totals: { charges: t(charges), feesPaid: t(fees, (f) => f.status === "paid"), feesWaived: t(fees, (f) => f.status === "waived"), discounts: t(discounts) },
        from: r.from,
        to: r.to,
      };
    } else {
      throw apiError.badRequest("Unknown report");
    }
    return res.status(200).json({ status: "success", data });
  } catch (error) {
    logger.error(`Installment report error: ${error.message}`);
    next(error);
  }
};

/** Dashboard cards, today's / coming list and expected vs collected for 6 months. */
exports.getDashboard = async (req, res, next) => {
  try {
    const { list } = await loadPlans(req.storeId);
    const day = today();
    const week = dayjs().add(7, "day").format("YYYY-MM-DD");
    const open = list.filter((x) => !["completed", "cancelled"].includes(x.summary.status));
    const todayRows = [];
    open.forEach((x) => x.rows.filter((r) => r.remaining > 0 && r.dueDate === day).forEach((r) => todayRows.push(r)));
    const months = await monthly(req.storeId, list, 6);
    const thisMonth = months[months.length - 1];
    const upcoming = [];
    open.forEach((x) => {
      if (x.summary.nowDue > 0) upcoming.push({ ...listRow(x), dueDate: x.summary.next?.dueDate, amount: x.summary.nowDue, late: x.summary.arrears > 0 });
      else if (x.summary.nextFuture && x.summary.nextFuture.dueDate <= week) upcoming.push({ ...listRow(x), dueDate: x.summary.nextFuture.dueDate, amount: x.summary.nextFuture.remaining, late: false });
    });
    upcoming.sort((a, b) => (b.late ? 1 : 0) - (a.late ? 1 : 0) || String(a.dueDate).localeCompare(String(b.dueDate)));
    return res.status(200).json({
      status: "success",
      data: {
        cards: {
          nowDue: r2(open.reduce((a, x) => a + x.summary.nowDue, 0)),
          nowDuePlans: open.filter((x) => x.summary.nowDue > 0).length,
          todayCount: todayRows.length,
          todayAmount: r2(todayRows.reduce((a, r) => a + r.remaining, 0)),
          overdueAmount: r2(open.reduce((a, x) => a + x.summary.overdueAmount, 0)),
          overduePlans: open.filter((x) => x.summary.overdueCount > 0).length,
          defaulted: open.filter((x) => x.summary.status === "defaulted").length,
          running: open.length,
          remaining: r2(open.reduce((a, x) => a + x.summary.remaining, 0)),
          monthExpected: thisMonth.expected,
          monthCollected: thisMonth.collected,
          monthRate: thisMonth.rate,
        },
        upcoming: upcoming.slice(0, 8),
        months,
      },
    });
  } catch (error) {
    logger.error(`Installment dashboard error: ${error.message}`);
    next(error);
  }
};

module.exports.planDetail = planDetail;
