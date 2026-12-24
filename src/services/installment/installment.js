const dayjs = require("dayjs");
const crypto = require("crypto");
const { r2, toDate, ymd } = require("../../utils/helperFunction");
const { fail, nextNo } = require("../../utils/stock/stockWork");
const { recalcDue, receivePayment } = require("../../utils/stock/sales");
const S = require("./schedule");

/**
 * কিস্তি: everything that changes a plan. Each function runs inside the caller's transaction (tx).
 * The sale's money stays on its SalesInvoice (see schedule.js), so these only touch:
 *   - the invoice's totalAmount / extraCharge / totalDiscount when a charge, late fee or pay-off discount is made
 *   - the plan, its schedule, fees and history
 * Payments go through receivePayment, exactly like a due collected on the Dues page.
 */

const today = () => dayjs().format("YYYY-MM-DD");
const trim = (v, max = 120) => {
  const s = String(v ?? "").trim();
  return s ? s.slice(0, max) : null;
};

const PLAN_INCLUDE = { schedule: { orderBy: { no: "asc" } }, fees: { orderBy: { createdAt: "asc" } } };
const INVOICE_SELECT = { id: true, invoiceNo: true, soldToId: true, soldDate: true, totalAmount: true, totalPaid: true, totalDue: true, returnedAmount: true, refundedAmount: true, extraCharge: true, totalDiscount: true, storeId: true };

const loadSettings = async (tx, storeId) => {
  const store = await tx.store.findUnique({ where: { id: storeId }, select: { useInstallment: true, installmentSettings: true } });
  return { on: !!store?.useInstallment, settings: S.normSettings(store?.installmentSettings) };
};

const history = (tx, plan, action, ctx, note = null, data = {}) =>
  tx.installmentHistory.create({ data: { planId: plan.id, storeId: plan.storeId, action, note, data, createdById: ctx.userId || null } });

/** Late fees of the plan as it runs now (a cancelled plan that was started again begins afresh). */
const feesOf = (plan) => plan.fees.filter((f) => new Date(f.createdAt) >= new Date(plan.createdAt));

/** The plan's rows and summary as of today. */
const viewOf = (plan, invoice, settings, day = today()) => {
  const rows = S.deriveRows(plan.schedule, invoice.totalDue, { today: day, graceDays: settings.graceDays });
  const summary = S.summarize(plan, rows, { today: day, defaultAfter: settings.defaultAfter });
  return { rows, summary };
};

/** Validated plan terms from a request body (the shop's defaults fill what is not sent). */
const termsOf = (input, settings, saleDay) => {
  const b = input && typeof input === "object" ? input : {};
  const frequency = S.FREQUENCIES.includes(b.frequency) ? b.frequency : settings.frequency;
  const count = Math.round(Number(b.count ?? settings.count));
  if (!(count >= 1 && count <= S.MAX_COUNT)) fail(`Number of installments must be 1 to ${S.MAX_COUNT}`);
  const chargeType = S.CHARGE_TYPES.includes(b.chargeType) ? b.chargeType : settings.chargeType;
  const chargeRate = r2(b.chargeRate ?? settings.chargeRate);
  if (!(chargeRate >= 0)) fail("Installment charge can't be negative");
  if (chargeType === "percent" && chargeRate > 100) fail("Installment charge can be at most 100%");
  const first = dayjs(b.firstDueDate);
  if (!b.firstDueDate || !first.isValid()) fail("Pick the first installment date");
  if (first.format("YYYY-MM-DD") < saleDay) fail("The first installment can't be before the sale");
  if (first.diff(dayjs(saleDay), "day") > 366) fail("The first installment must be within a year");
  const skipWeekday = frequency === "daily" && b.skipWeekday !== null && b.skipWeekday !== undefined && b.skipWeekday !== "" ? Math.round(Number(b.skipWeekday)) : null;
  if (skipWeekday !== null && !(skipWeekday >= 0 && skipWeekday <= 6)) fail("Pick the weekly holiday");
  const guarantorPhone = trim(b.guarantorPhone, 20);
  return {
    frequency,
    count,
    chargeType,
    chargeRate: chargeType === "none" ? 0 : chargeRate,
    firstDueDate: first.format("YYYY-MM-DD"),
    skipWeekday,
    customerNid: trim(b.customerNid, 30),
    guarantorName: trim(b.guarantorName, 80),
    guarantorPhone,
    guarantorNid: trim(b.guarantorNid, 30),
    guarantorAddress: trim(b.guarantorAddress, 200),
    guarantorRelation: trim(b.guarantorRelation, 40),
    note: trim(b.note, 300),
  };
};

/**
 * Turn an invoice's due into an installment plan (a POS sale just made, or an older due sale).
 * Down payment = what was paid on it so far. The charge is added to the invoice (totalAmount, extraCharge).
 * Returns { plan, invoice } (the invoice as it is now).
 */
const createPlan = async (tx, ctx, invoiceId, input, { action = "create" } = {}) => {
  const { on, settings } = await loadSettings(tx, ctx.storeId);
  if (!on) fail("Installment sales are turned off in Settings");
  const inv = await tx.salesInvoice.findFirst({ where: { storeId: ctx.storeId, id: invoiceId }, select: INVOICE_SELECT });
  if (!inv) fail("Invoice not found");
  if (!inv.soldToId) fail("Pick a customer: an installment sale needs a customer with a phone number");
  // a cancelled plan makes room for a new one (made with wrong terms, or the customer comes back to it)
  const old = await tx.installmentPlan.findUnique({ where: { salesInvoiceId: inv.id }, select: { id: true, status: true, planNo: true, customerNid: true, guarantorName: true, guarantorPhone: true, guarantorNid: true, guarantorAddress: true, guarantorRelation: true } });
  if (old && old.status !== "cancelled") fail("This sale is already on installments");
  const customer = await tx.customer.findFirst({ where: { storeId: ctx.storeId, id: inv.soldToId }, select: { id: true, phone: true } });
  if (!customer) fail("Customer not found");

  const saleDay = ymd(inv.soldDate);
  const t = termsOf(input, settings, action === "convert" ? today() : saleDay);
  const cashPrice = r2(inv.totalAmount - inv.returnedAmount);
  const down = r2(inv.totalPaid - inv.refundedAmount);
  const left = r2(inv.totalDue);
  if (!(left > 0)) fail("Nothing is left to pay, so there is nothing to put on installments");
  const minDown = Math.ceil((cashPrice * settings.minDownPercent) / 100 - 1e-9);
  if (action === "create" && settings.minDownPercent > 0 && down + 0.001 < minDown) {
    fail(`Down payment must be at least ${minDown} (${settings.minDownPercent}% of the price)`);
  }
  const charge = S.chargeOf(left, t.chargeType, t.chargeRate);
  const financed = r2(left + charge);
  let schedule;
  try {
    schedule = S.buildSchedule({ total: financed, count: t.count, frequency: t.frequency, firstDueDate: t.firstDueDate, rounding: settings.rounding, skipWeekday: t.skipWeekday });
  } catch (e) {
    fail(e.message);
  }

  let invoice = inv;
  if (charge > 0) {
    const totalAmount = r2(inv.totalAmount + charge);
    invoice = await tx.salesInvoice.update({
      where: { id: inv.id },
      data: { totalAmount, extraCharge: r2(inv.extraCharge + charge), totalDue: recalcDue({ ...inv, totalAmount }) },
      select: INVOICE_SELECT,
    });
  }
  const terms = {
    customerId: inv.soldToId,
    cashPrice,
    downPayment: down,
    chargeType: t.chargeType,
    chargeRate: t.chargeRate,
    chargeAmount: charge,
    financed,
    count: t.count,
    frequency: t.frequency,
    firstDueDate: toDate(t.firstDueDate),
    skipWeekday: t.skipWeekday,
    note: t.note,
    createdById: ctx.userId,
  };
  const people = ["customerNid", "guarantorName", "guarantorPhone", "guarantorNid", "guarantorAddress", "guarantorRelation"];
  const rows = { create: schedule.map((x) => ({ no: x.no, dueDate: toDate(x.dueDate), amount: x.amount, storeId: ctx.storeId })) };
  let plan;
  if (old) {
    // the same plan starts again: its number, history, pictures and (unless typed again) guarantor stay
    await tx.installmentSchedule.deleteMany({ where: { planId: old.id } });
    plan = await tx.installmentPlan.update({
      where: { id: old.id },
      data: { ...terms, ...Object.fromEntries(people.map((k) => [k, t[k] || old[k]])), status: "active", closedAt: null, settleDiscount: 0, createdAt: new Date(), schedule: rows },
      include: PLAN_INCLUDE,
    });
  } else {
    plan = await tx.installmentPlan.create({
      data: { ...terms, ...Object.fromEntries(people.map((k) => [k, t[k]])), planNo: await nextNo(tx, ctx, "IN"), salesInvoiceId: inv.id, storeId: ctx.storeId, companyId: ctx.companyId, schedule: rows },
      include: PLAN_INCLUDE,
    });
  }
  await history(tx, plan, action, ctx, null, { cashPrice, down, charge, financed, count: t.count, frequency: t.frequency, firstDueDate: t.firstDueDate, ...(old ? { again: true } : {}) });
  return { plan, invoice, settings, customer };
};

const loadPlan = async (tx, storeId, id) => {
  const plan = await tx.installmentPlan.findFirst({ where: { storeId, id }, include: PLAN_INCLUDE });
  if (!plan) fail("Installment plan not found");
  const invoice = await tx.salesInvoice.findUnique({ where: { id: plan.salesInvoiceId }, select: INVOICE_SELECT });
  return { plan, invoice };
};

const activeOnly = (plan) => {
  if (plan.status === "cancelled") fail("This installment plan is cancelled");
};

/** Adds taka to the invoice total as extra charge (installment charge, late fee). */
const addToInvoice = (tx, inv, amount) => {
  const totalAmount = r2(inv.totalAmount + amount);
  return tx.salesInvoice.update({
    where: { id: inv.id },
    data: { totalAmount, extraCharge: r2(inv.extraCharge + amount), totalDue: recalcDue({ ...inv, totalAmount }) },
    select: INVOICE_SELECT,
  });
};

/**
 * The late fees that apply now. action "add": they go on the bill, to be paid with this payment (`amount`, when
 * given, must cover them); "waive": let go; anything else: they stay for next time. → { invoice, feePaid }
 */
const lateFees = async (tx, ctx, { plan, invoice, settings, rows, action, amount = null }) => {
  const fees = S.feesDue(rows, settings, feesOf(plan));
  if (!fees.length || !["add", "waive"].includes(action)) return { invoice, feePaid: 0 };
  const total = r2(fees.reduce((a, f) => a + f.amount, 0));
  const add = action === "add";
  if (add && amount !== null && amount + 0.001 < total) fail("The amount must cover the late fee, or let the fee go");
  await tx.installmentFee.createMany({ data: fees.map((f) => ({ planId: plan.id, no: f.no, amount: f.amount, status: add ? "paid" : "waived", createdById: ctx.userId, storeId: ctx.storeId })) });
  await history(tx, plan, add ? "fee" : "fee_waive", ctx, null, { fees, total });
  return { invoice: add ? await addToInvoice(tx, invoice, total) : invoice, feePaid: add ? total : 0 };
};

/**
 * Take an installment payment.
 * body: { amount, paymentMethodId, date, remark, feeAction: "add" | "waive" | null }
 * Late fees that apply (settings) are added to the bill and must be covered by this payment, or waived;
 * without a choice they stay for next time.
 */
const collect = async (tx, ctx, planId, body) => {
  const { settings } = await loadSettings(tx, ctx.storeId);
  let { plan, invoice } = await loadPlan(tx, ctx.storeId, planId);
  activeOnly(plan);
  const amount = r2(body.amount);
  if (!(amount > 0)) fail("Enter the amount received");
  const rowsBefore = viewOf(plan, invoice, settings).rows;
  const late = await lateFees(tx, ctx, { plan, invoice, settings, rows: rowsBefore, action: body.feeAction, amount });
  const feePaid = late.feePaid;
  invoice = late.invoice;
  const toInstallments = r2(amount - feePaid);
  if (toInstallments > invoice.totalDue - feePaid + 0.001) fail("The amount is more than what is left on this plan");
  const preview = S.applyPreview(rowsBefore, toInstallments);
  const after = await receivePayment(tx, ctx, invoice.id, {
    amount,
    paymentMethodId: body.paymentMethodId,
    date: body.date,
    remark: trim(body.remark, 120) || plan.planNo,
    collectionId: `in_${crypto.randomUUID()}`,
  });
  await history(tx, plan, "collect", ctx, trim(body.remark, 120), { amount, feePaid, parts: preview.parts, method: body.paymentMethodId });
  const view = viewOf(plan, { ...invoice, totalDue: after.totalDue }, settings);
  return { plan, invoice: after, view, amount, feePaid, settings };
};

/**
 * Change the open part of the schedule (manage permission). The total to pay never changes.
 *   mode "spread": the overdue shortfall is shared over the coming installments (same dates, bigger amounts)
 *   mode "extend": the overdue shortfall becomes one new installment after the last one
 *   mode "shift":  every open installment moves `periods` periods later (amounts unchanged)
 *   mode "custom": what is left is made into `count` new installments from `firstDueDate`
 */
const reschedule = async (tx, ctx, planId, body) => {
  const { settings } = await loadSettings(tx, ctx.storeId);
  const { plan, invoice } = await loadPlan(tx, ctx.storeId, planId);
  activeOnly(plan);
  const day = today();
  const { rows, summary } = viewOf(plan, invoice, settings, day);
  if (!(summary.remaining > 0)) fail("Everything is paid, there is nothing to reschedule");
  const before = rows.map((x) => ({ no: x.no, dueDate: x.dueDate, amount: x.amount }));
  const byNo = new Map(plan.schedule.map((x) => [x.no, x]));
  const mode = body.mode;
  const updates = []; // { id, amount?, dueDate? }
  const creates = []; // { no, dueDate, amount }
  const maxNo = Math.max(...plan.schedule.map((x) => x.no));
  const past = rows.filter((x) => x.remaining > 0 && x.dueDate < day);
  const shortfall = r2(past.reduce((a, x) => a + x.remaining, 0));
  const future = rows.filter((x) => x.remaining > 0 && x.dueDate >= day);
  const moved = []; // installments that get another date
  // the plan's day of the month (31), for dates that February cut short
  const anchorDay = Math.max(...rows.filter((x) => x.remaining > 0).map((x) => dayjs(x.dueDate).date()));

  if (mode === "spread" || mode === "extend") {
    if (!(shortfall > 0)) fail("No installment is behind: there is nothing to move");
    past.forEach((x) => updates.push({ id: byNo.get(x.no).id, amount: x.paid }));
    if (mode === "spread") {
      if (!future.length) fail("No installments are left to share it over. Add one at the end instead.");
      const per = Math.floor(shortfall / future.length);
      let left = shortfall;
      future.forEach((x, i) => {
        const add = i === future.length - 1 ? r2(left) : per;
        left = r2(left - add);
        updates.push({ id: byNo.get(x.no).id, amount: r2(x.amount + add) });
      });
    } else {
      const lastDate = rows[rows.length - 1].dueDate;
      let when = S.nextDate(lastDate, plan.frequency, plan.skipWeekday, anchorDay);
      if (when < day) when = day;
      creates.push({ no: maxNo + 1, dueDate: when, amount: shortfall });
    }
  } else if (mode === "shift") {
    const periods = Math.round(Number(body.periods || 1));
    if (!(periods >= 1 && periods <= 24)) fail("Move by 1 to 24 installments");
    rows
      .filter((x) => x.remaining > 0)
      .forEach((x) => {
        const d = S.addPeriods(x.dueDate, periods, plan.frequency, plan.skipWeekday, anchorDay);
        updates.push({ id: byNo.get(x.no).id, dueDate: d });
        moved.push(byNo.get(x.no).id);
      });
  } else if (mode === "custom") {
    const count = Math.round(Number(body.count));
    if (!(count >= 1 && count <= S.MAX_COUNT)) fail(`Number of installments must be 1 to ${S.MAX_COUNT}`);
    const first = dayjs(body.firstDueDate);
    if (!body.firstDueDate || !first.isValid()) fail("Pick the first installment date");
    if (first.isBefore(dayjs(day), "day")) fail("The first installment can't be in the past");
    rows.filter((x) => x.remaining > 0).forEach((x) => updates.push({ id: byNo.get(x.no).id, amount: x.paid }));
    let fresh;
    try {
      fresh = S.buildSchedule({ total: summary.remaining, count, frequency: plan.frequency, firstDueDate: first.format("YYYY-MM-DD"), rounding: settings.rounding, skipWeekday: plan.skipWeekday, startNo: maxNo + 1 });
    } catch (e) {
      fail(e.message);
    }
    creates.push(...fresh);
  } else {
    fail("Pick how to reschedule");
  }

  for (const u of updates) {
    await tx.installmentSchedule.update({ where: { id: u.id }, data: { ...(u.amount !== undefined ? { amount: u.amount } : {}), ...(u.dueDate ? { dueDate: toDate(u.dueDate) } : {}) } });
  }
  if (creates.length) await tx.installmentSchedule.createMany({ data: creates.map((x) => ({ planId: plan.id, no: x.no, dueDate: toDate(x.dueDate), amount: x.amount, storeId: ctx.storeId })) });
  // a new date is reminded about again: the reminders already sent were about the old one
  // (they stay in the plan's SMS list, under a kind of their own)
  if (moved.length) {
    const told = await tx.installmentReminder.findMany({ where: { planId: plan.id, scheduleId: { in: moved }, NOT: { kind: { contains: "~" } } }, select: { id: true, kind: true } });
    for (const x of told) await tx.installmentReminder.update({ where: { id: x.id }, data: { kind: `${x.kind}~${x.id}` } });
  }
  const fresh = await tx.installmentSchedule.findMany({ where: { planId: plan.id }, orderBy: { no: "asc" } });
  const sumBefore = r2(plan.schedule.reduce((a, x) => a + x.amount, 0));
  const sumAfter = r2(fresh.reduce((a, x) => a + x.amount, 0));
  if (Math.abs(sumBefore - sumAfter) > 0.005) fail("Reschedule would change the total; nothing was saved");
  await history(tx, plan, "reschedule", ctx, trim(body.note, 300), { mode, periods: body.periods, count: body.count, firstDueDate: body.firstDueDate, before, after: fresh.map((x) => ({ no: x.no, dueDate: ymd(x.dueDate), amount: x.amount })) });
  return { plan };
};

/**
 * Pay everything left now (early settlement). discount (optional) is taken off the bill (totalDiscount) and
 * can be at most what is left. Late fees that apply are paid too, or waived (feeAction, as in collect).
 * body: { discount, paymentMethodId, date, remark, feeAction: "add" | "waive" | null }
 */
const settle = async (tx, ctx, planId, body) => {
  const { settings } = await loadSettings(tx, ctx.storeId);
  let { plan, invoice } = await loadPlan(tx, ctx.storeId, planId);
  activeOnly(plan);
  const { rows, summary } = viewOf(plan, invoice, settings);
  if (!(invoice.totalDue > 0)) fail("Nothing is left to pay");
  const late = await lateFees(tx, ctx, { plan, invoice, settings, rows, action: body.feeAction });
  invoice = late.invoice;
  const left = r2(invoice.totalDue);
  const discount = r2(body.discount || 0);
  if (!(discount >= 0)) fail("Discount can't be negative");
  if (discount > left + 0.001) fail("The discount can't be more than what is left");
  if (discount > 0) {
    const totalAmount = r2(invoice.totalAmount - discount);
    invoice = await tx.salesInvoice.update({
      where: { id: invoice.id },
      data: { totalAmount, totalDiscount: r2(invoice.totalDiscount + discount), totalDue: recalcDue({ ...invoice, totalAmount }) },
      select: INVOICE_SELECT,
    });
  }
  const pay = r2(left - discount);
  let after = invoice;
  if (pay > 0) {
    after = await receivePayment(tx, ctx, invoice.id, {
      amount: pay,
      paymentMethodId: body.paymentMethodId,
      date: body.date,
      remark: trim(body.remark, 120) || plan.planNo,
      collectionId: `in_${crypto.randomUUID()}`,
    });
  }
  // the discount is shown on the plan; the schedule keeps its amounts (all of them now count as paid)
  await tx.installmentPlan.update({ where: { id: plan.id }, data: { settleDiscount: r2(plan.settleDiscount + discount), closedAt: new Date() } });
  await history(tx, plan, "settle", ctx, trim(body.remark, 120), { left, discount, paid: pay, feePaid: late.feePaid, remainingBefore: summary.remaining });
  return { plan, invoice: after, amount: pay, discount, settings };
};

/** Stop the plan: no reminders, no installment screens. What the customer owes stays as an ordinary due. */
const cancel = async (tx, ctx, planId, body = {}) => {
  const { plan } = await loadPlan(tx, ctx.storeId, planId);
  activeOnly(plan);
  await tx.installmentPlan.update({ where: { id: plan.id }, data: { status: "cancelled", closedAt: new Date() } });
  await history(tx, plan, "cancel", ctx, trim(body.note, 300));
  return { plan };
};

/**
 * Goods came back from an installment sale (Customer Returns). The return already lowered the invoice due
 * (dueAdjusted); here the open installments are lowered by the same amount, in proportion, so what was paid
 * still counts for the same installments. Everything returned → the plan is cancelled.
 * `before`: from planForReturn(), taken before the return was saved.
 */
const planForReturn = async (tx, storeId, invoiceId) => {
  const plan = await tx.installmentPlan.findUnique({ where: { salesInvoiceId: invoiceId }, include: PLAN_INCLUDE });
  if (!plan || plan.storeId !== storeId || plan.status === "cancelled") return null;
  const invoice = await tx.salesInvoice.findUnique({ where: { id: invoiceId }, select: INVOICE_SELECT });
  return { plan, invoice };
};

const paidFees = (fees) => r2(fees.filter((f) => f.status === "paid").reduce((a, f) => a + f.amount, 0));

const afterReturn = async (tx, ctx, before) => {
  if (!before) return null;
  const { plan, invoice } = before;
  const now = await tx.salesInvoice.findUnique({ where: { id: invoice.id }, select: INVOICE_SELECT });
  const lowered = r2(invoice.totalDue - now.totalDue);
  // late fees are not given back with the goods (see createReturn)
  const allBack = now.returnedAmount >= now.totalAmount - paidFees(plan.fees) - 0.005;
  if (lowered > 0) {
    const rows = S.deriveRows(plan.schedule, invoice.totalDue, { today: today() });
    const open = rows.filter((x) => x.remaining > 0);
    const oldLeft = r2(open.reduce((a, x) => a + x.remaining, 0));
    const newLeft = Math.max(0, r2(oldLeft - lowered));
    let given = 0;
    for (let i = 0; i < open.length; i += 1) {
      const x = open[i];
      const share = i === open.length - 1 ? r2(newLeft - given) : oldLeft > 0 ? Math.floor((x.remaining * newLeft) / oldLeft) : 0;
      given = r2(given + share);
      const row = plan.schedule.find((s) => s.no === x.no);
      await tx.installmentSchedule.update({ where: { id: row.id }, data: { amount: r2(x.paid + share) } });
    }
  }
  if (allBack) await tx.installmentPlan.update({ where: { id: plan.id }, data: { status: "cancelled", closedAt: new Date() } });
  await history(tx, plan, "return", ctx, allBack ? "All goods returned: plan cancelled" : null, { lowered, refunded: r2(now.refundedAmount - invoice.refundedAmount) });
  return { plan, lowered, cancelled: allBack };
};

module.exports = { PLAN_INCLUDE, INVOICE_SELECT, loadSettings, loadPlan, viewOf, feesOf, paidFees, createPlan, collect, reschedule, settle, cancel, planForReturn, afterReturn, termsOf, today };
