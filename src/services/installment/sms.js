const dayjs = require("dayjs");
const { prisma } = require("../../config/db");
const { logger } = require("../../utils/logger");
const { r2, toDate } = require("../../utils/helperFunction");
const { queueSms, smsParts, shopSmsSettings, fill } = require("../sms/sms");
const S = require("./schedule");

/**
 * কিস্তি SMS: the reminder before / on / after an installment date, the thank-you after a payment, and the
 * optional message when a plan is made. Warm and personal on purpose: they go to the shop's own customers.
 * Language follows the shop's SMS language (Settings → SMS); the shop can write its own text in
 * Settings → Installment.
 *
 * Words the text can use:
 *   {name} {shop} {no} {amount} {date} {due} {arrears} {arrears_note} {total_due} {next_note} {plan_no} {count}
 */
const TEMPLATES = {
  en: {
    inst_reminder: "Dear {name}, hope you are well. Installment #{no} of Tk {due}{arrears_note} is due on {date}. Thank you for being with us! - {shop}",
    inst_overdue: "Dear {name}, hope all is well. Tk {due} of your installments is still unpaid (since {date}). Please pay when you can, we'd be grateful. - {shop}",
    inst_payment: "Dear {name}, we received Tk {amount} for your installment. Thank you so much! Left: Tk {total_due}{next_note}. - {shop}",
    inst_plan: "Dear {name}, thank you for buying from {shop} in installments! {count} installments, first Tk {amount} on {date}. We're always here for you.",
  },
  bn: {
    inst_reminder: "প্রিয় {name}, ভালো আছেন তো? {date} কিস্তি #{no}, ৳{due}{arrears_note}। পাশে থাকার জন্য ধন্যবাদ! {shop}",
    inst_overdue: "প্রিয় {name}, কেমন আছেন? কিস্তির ৳{due} এখনো বাকি ({date} থেকে)। সুবিধামতো দিলে কৃতজ্ঞ থাকব। {shop}",
    inst_payment: "প্রিয় {name}, কিস্তির ৳{amount} পেয়েছি, অনেক ধন্যবাদ! বাকি ৳{total_due}{next_note}। {shop}",
    inst_plan: "প্রিয় {name}, কিস্তিতে কেনার জন্য ধন্যবাদ! {count}টি কিস্তি, প্রথমটি ৳{amount}, {date}। সবসময় পাশে আছি। {shop}",
  },
};

/** Little pieces put into the text so it reads right whether or not there is an arrear / a next installment. */
const WORDS = {
  en: {
    arrears: (a) => ` (with Tk ${a} left from before)`,
    next: (d, a) => `, next Tk ${a} on ${d}`,
    done: " - all installments paid, congratulations",
  },
  bn: {
    arrears: (a) => ` (আগের ৳${a} সহ)`,
    next: (d, a) => `, পরের কিস্তি ৳${a} ${d} তারিখে`,
    done: ", সব কিস্তি শেষ, অভিনন্দন",
  },
};

const tk = (n) => r2(n).toLocaleString("en-IN", { maximumFractionDigits: 2 });
const dmy = (d) => (d ? dayjs(d).format("DD-MM-YYYY") : "");

/** The shop's text for an installment SMS (its own, or the default in its SMS language). */
const templatesOf = (store) => {
  const lang = shopSmsSettings(store).language;
  const custom = S.normSettings(store.installmentSettings).templates;
  return { lang, text: (k) => custom[k] || TEMPLATES[lang][k] };
};

/** Fills a message from a plan view. extra: { amount } for a payment. */
const messageFor = (store, key, { customer, plan, summary, row, amount }) => {
  const { lang, text } = templatesOf(store);
  const w = WORDS[lang];
  const vars = {
    name: customer?.name || "",
    shop: store.name,
    plan_no: plan.planNo,
    count: summary?.count ?? plan.count,
    no: row?.no ?? summary?.next?.no ?? "",
    date: dmy(row?.dueDate ?? summary?.next?.dueDate),
    amount: tk(amount ?? row?.remaining ?? 0),
    due: tk(summary?.nowDue ?? 0),
    arrears: tk(summary?.arrears ?? 0),
    arrears_note: summary?.arrears > 0 ? w.arrears(tk(summary.arrears)) : "",
    total_due: tk(summary?.remaining ?? 0),
    next_note: summary?.remaining > 0 && summary?.next ? w.next(dmy(summary.next.dueDate), tk(summary.next.remaining)) : w.done,
  };
  return fill(text(key), vars).replace(/ {2,}/g, " ").trim();
};

const STORE_SELECT = { id: true, name: true, status: true, smsSettings: true, installmentSettings: true, useInstallment: true, smsBalance: true };

/** Thank-you after an installment payment (if the shop keeps it on). Never throws. */
const sendPaymentSms = async (storeId, { plan, view, amount, createdById }) => {
  try {
    const store = await prisma.store.findUnique({ where: { id: storeId }, select: STORE_SELECT });
    if (!store || store.status !== "active" || !store.useInstallment) return null;
    if (!S.normSettings(store.installmentSettings).reminder.paymentSms) return null;
    const customer = await prisma.customer.findUnique({ where: { id: plan.customerId }, select: { name: true, phone: true } });
    if (!customer?.phone) return null;
    const message = messageFor(store, "inst_payment", { customer, plan, summary: view.summary, amount });
    return await queueSms({ storeId, to: customer.phone, message, type: "installment_payment", createdById });
  } catch (e) {
    logger.error(`Installment payment SMS failed: ${e.message}`);
    return null;
  }
};

/** Message when a plan is made (off unless the shop turns it on). Never throws. */
const sendPlanSms = async (storeId, { plan, view, createdById }) => {
  try {
    const store = await prisma.store.findUnique({ where: { id: storeId }, select: STORE_SELECT });
    if (!store || store.status !== "active" || !store.useInstallment) return null;
    if (!S.normSettings(store.installmentSettings).reminder.planSms) return null;
    const customer = await prisma.customer.findUnique({ where: { id: plan.customerId }, select: { name: true, phone: true } });
    if (!customer?.phone) return null;
    const first = view.rows[0];
    const message = messageFor(store, "inst_plan", { customer, plan, summary: view.summary, row: first, amount: first?.amount });
    return await queueSms({ storeId, to: customer.phone, message, type: "installment_plan", createdById });
  } catch (e) {
    logger.error(`Installment plan SMS failed: ${e.message}`);
    return null;
  }
};

/**
 * Which reminder (if any) a plan gets today: at most one SMS per plan per day.
 * kinds: "b3" 3 days before, "d0" on the day, "a7" 7 days after. On the day or before beats after
 * (that text already counts what is behind). Already sent kinds are skipped.
 */
const reminderFor = (rows, settings, sent, today) => {
  const r = settings.reminder;
  const t = dayjs(today);
  const found = [];
  rows
    .filter((x) => x.remaining > 0)
    .forEach((x) => {
      const diff = dayjs(x.dueDate).diff(t, "day"); // > 0 = still to come
      let kind = null;
      if (diff > 0 && r.daysBefore.includes(diff)) kind = `b${diff}`;
      else if (diff === 0 && r.onDueDay) kind = "d0";
      else if (diff < 0 && r.daysAfter.includes(-diff)) kind = `a${-diff}`;
      if (kind && !sent.has(`${x.id}|${kind}`)) found.push({ row: x, kind });
    });
  return found.find((f) => !f.kind.startsWith("a")) || found[0] || null;
};

/**
 * The hourly job: reminder SMS for every shop with installments on, from the shop's send hour until 21:00.
 * A server that was off catches up later the same day; each reminder goes once (InstallmentReminder).
 * Returns { queued, skipped } for logs and tests. `now` can be given to test a day.
 */
const sendInstallmentReminders = async (now = dayjs()) => {
  const hour = now.hour();
  const out = { queued: 0, skipped: 0 };
  if (hour < 9 || hour >= 21) return out;
  const day = now.format("YYYY-MM-DD");
  const stores = await prisma.store.findMany({ where: { useInstallment: true, status: "active" }, select: STORE_SELECT });
  for (const store of stores) {
    const settings = S.normSettings(store.installmentSettings);
    if (!settings.reminder.on || hour < settings.reminder.sendHour) continue;
    try {
      const plans = await prisma.installmentPlan.findMany({
        where: { storeId: store.id, status: "active" },
        include: { schedule: true, reminders: { select: { scheduleId: true, kind: true, sentOn: true } } },
      });
      if (!plans.length) continue;
      const invoices = new Map(
        (await prisma.salesInvoice.findMany({ where: { id: { in: plans.map((p) => p.salesInvoiceId) } }, select: { id: true, totalDue: true } })).map((i) => [i.id, i]),
      );
      const customers = new Map(
        (await prisma.customer.findMany({ where: { id: { in: [...new Set(plans.map((p) => p.customerId))] } }, select: { id: true, name: true, phone: true } })).map((c) => [c.id, c]),
      );
      let noBalance = 0;
      let balance = store.smsBalance;
      for (const plan of plans) {
        if (plan.reminders.some((x) => String(x.sentOn).slice(0, 10) === day)) continue; // one a day
        const inv = invoices.get(plan.salesInvoiceId);
        if (!inv || !(inv.totalDue > 0)) continue;
        const rows = S.deriveRows(plan.schedule, inv.totalDue, { today: day, graceDays: settings.graceDays });
        const summary = S.summarize(plan, rows, { today: day, defaultAfter: settings.defaultAfter });
        const sent = new Set(plan.reminders.map((x) => `${x.scheduleId}|${x.kind}`));
        const pick = reminderFor(rows, settings, sent, day);
        if (!pick) continue;
        const customer = customers.get(plan.customerId);
        const late = pick.kind.startsWith("a");
        // the text for the installment it is about: before / on the day → what to pay that day (with arrears)
        const rowSummary = late ? summary : { ...summary, nowDue: r2(summary.arrears + pick.row.remaining) };
        // after the date: everything behind, since the oldest open installment
        const message = messageFor(store, late ? "inst_overdue" : "inst_reminder", { customer, plan, summary: rowSummary, row: late ? undefined : pick.row });
        // without SMS left nothing is claimed, so it goes later today once the shop has bought SMS
        const { parts } = smsParts(message);
        if (customer?.phone && balance < parts) {
          noBalance += 1;
          out.skipped += 1;
          continue;
        }
        try {
          // claim it first: a second server process (or a run that overlaps) can't send it again
          const claim = await prisma.installmentReminder.create({ data: { planId: plan.id, scheduleId: pick.row.id, kind: pick.kind, sentOn: toDate(day), status: "queued", storeId: store.id } });
          const log = await queueSms({ storeId: store.id, to: customer?.phone, message, type: late ? "installment_overdue" : "installment_reminder" });
          await prisma.installmentReminder.update({ where: { id: claim.id }, data: { smsLogId: log.id, status: log.status } });
          if (log.status === "queued") {
            out.queued += 1;
            balance -= parts;
          } else {
            out.skipped += 1;
            if (log.error === "No SMS balance") noBalance += 1;
          }
        } catch (e) {
          if (e.code !== "P2002") throw e; // P2002: already sent by another run
        }
      }
      if (noBalance) await tellNoBalance(store, noBalance, day);
    } catch (e) {
      logger.error(`Installment reminders for ${store.id} failed: ${e.message}`);
    }
  }
  if (out.queued || out.skipped) logger.info(`Installment reminders: ${out.queued} queued, ${out.skipped} skipped`);
  return out;
};

/** Once a day: tell the shop's admins that reminders could not go for lack of SMS balance. */
const tellNoBalance = async (store, count, day) => {
  const refId = `${store.id}:${day}`;
  const done = await prisma.notification.findFirst({ where: { storeId: store.id, type: "installment_sms_balance", refId }, select: { id: true } });
  if (done) return;
  const admins = await prisma.user.findMany({ where: { storeId: store.id, status: "active", role: { system: true } }, select: { id: true, companyId: true } });
  if (!admins.length) return;
  await prisma.notification.createMany({
    data: admins.map((u) => ({
      userId: u.id,
      type: "installment_sms_balance",
      refType: "Installment",
      refId,
      message: `${count} installment reminder SMS could not be sent: no SMS balance. Buy SMS to keep reminding customers.`,
      storeId: store.id,
      companyId: u.companyId,
    })),
  });
};

module.exports = { TEMPLATES, WORDS, messageFor, sendPaymentSms, sendPlanSms, sendInstallmentReminders, reminderFor };
