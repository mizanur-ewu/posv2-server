const dayjs = require("dayjs");
const { prisma } = require("../../config/db");
const { logger } = require("../../utils/logger");
const { r2, enDigits, sumBy } = require("../../utils/helperFunction");
const { moneyMoves } = require("../../utils/money");
const { CASH } = require("../../utils/stock/constants");
const provider = require("./provider");

/**
 * SMS for the platform and its shops.
 *
 *   queueSms()        – validate, count parts, check credits, save as "queued" (never sends inline,
 *                        so a sale never waits for the gateway)
 *   processQueue()    – the worker (every few seconds): sends, retries 3 times, charges credits
 *   shopEvent()       – a shop event (sale, payment …) → the shop's template → queue, if the shop turned it on
 *
 * Test mode (PlatformSetting.smsLive = false): messages are logged with status "test" and nothing is sent.
 * Shop messages cost the shop 1 credit per SMS part (charged only when sent); platform messages
 * (OTP, subscription reminders, tests) are free for the shop.
 */

const FREE_TYPES = new Set(["otp", "subscription", "test"]);

/* ---------------- numbers and length ---------------- */
/** Any Bangladeshi mobile form → 8801XXXXXXXXX, or null. */
const bdNumber = (phone) => {
  let d = enDigits(phone).replace(/\D/g, "").replace(/^00/, "");
  if (d.startsWith("880")) d = d.slice(2);
  if (d.length === 10 && d.startsWith("1")) d = `0${d}`;
  return /^01[3-9]\d{8}$/.test(d) ? `88${d}` : null;
};

/**
 * SMS count, as phones and the gateway count it (same rule as the client's src/utils/smsCount.js):
 * English (GSM 7-bit) 160 in one SMS, 153 per SMS when longer, ^ { } [ ] ~ | \ take 2 places; any character
 * outside plain English (Bangla, ৳, ’, emoji …) makes it Unicode: 70, or 67 per SMS, an emoji takes 2.
 * A character's places are never split between two SMS.
 */
const GSM_EXT = "^{}[]~|\\";
const isGsm = (ch) => ch === "\n" || ch === "\r" || (ch >= " " && ch <= "~" && ch !== "`");
const smsParts = (message) => {
  const chars = [...String(message || "")];
  const unicode = chars.some((c) => !isGsm(c));
  const size = (c) => (unicode ? c.length : GSM_EXT.includes(c) ? 2 : 1);
  const length = chars.reduce((a, c) => a + size(c), 0);
  const [one, many] = unicode ? [70, 67] : [160, 153];
  let parts = 1;
  if (length > one) {
    let used = 0;
    for (const c of chars) {
      const n = size(c);
      if (used + n > many) {
        parts += 1;
        used = 0;
      }
      used += n;
    }
  }
  return { unicode, length, parts };
};

/* ---------------- templates ---------------- */
const TEMPLATES = {
  en: {
    sale: "Thank you for shopping at {shop}. Invoice {invoice}: Tk {amount}. Paid Tk {paid}, due Tk {due}.",
    payment: "{shop}: received Tk {amount} from {customer}. Your due now: Tk {due}. Thank you.",
    due_reminder: "Dear {customer}, your due at {shop} is Tk {due}. Please pay at your convenience. Thank you.",
    daily_summary: "{shop} {date}: sales Tk {sales} ({invoices} invoices), cash in Tk {cash}, expenses Tk {expense}, new due Tk {due}.",
    warranty_ready: "Dear {customer}, your {product} is ready at {shop}. Please come by whenever it suits you. Slip {claim}. Thank you for waiting.",
  },
  bn: {
    sale: "{shop}-এ কেনাকাটার জন্য ধন্যবাদ। ইনভয়েস {invoice}: {amount} টাকা। জমা {paid}, বাকি {due} টাকা।",
    payment: "{shop}: {customer} থেকে {amount} টাকা পাওয়া গেছে। এখন বাকি {due} টাকা। ধন্যবাদ।",
    due_reminder: "প্রিয় {customer}, {shop}-এ আপনার বাকি {due} টাকা। সুবিধামতো পরিশোধ করুন। ধন্যবাদ।",
    daily_summary: "{shop} {date}: বিক্রি {sales} টাকা ({invoices} ইনভয়েস), নগদ জমা {cash}, খরচ {expense}, নতুন বাকি {due} টাকা।",
    warranty_ready: "প্রিয় {customer}, আপনার {product} তৈরি। সুবিধামতো {shop} এসে নিয়ে যাবেন। স্লিপ {claim}। আন্তরিক ধন্যবাদ।",
  },
};
const EVENT_KEYS = ["sale", "payment", "due_reminder", "daily_summary", "warranty_ready"];
/** Products in the sale SMS: none, names (with quantity) on one line, or one line per product with price. */
const SALE_ITEMS = ["none", "names", "details"];

/** A shop's SMS settings with defaults filled in. */
const shopSmsSettings = (store) => {
  const s = store?.smsSettings && typeof store.smsSettings === "object" ? store.smsSettings : {};
  const language = s.language === "bn" ? "bn" : "en";
  return {
    language,
    events: { sale: false, payment: false, daily_summary: false, warranty_ready: false, ...(s.events || {}), due_reminder: true },
    templates: Object.fromEntries(EVENT_KEYS.map((k) => [k, (s.templates && s.templates[k]) || TEMPLATES[language][k]])),
    customTemplates: s.templates || {},
    ownerPhone: s.ownerPhone || "",
    saleItems: SALE_ITEMS.includes(s.saleItems) ? s.saleItems : "none",
  };
};

const fill = (template, vars) => String(template || "").replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : m));
const tk = (n) => r2(n).toLocaleString("en-IN", { maximumFractionDigits: 2 });
const qtyText = (n) => String(Math.round(Number(n || 0) * 1000) / 1000);

/* ---------------- products in the sale SMS ---------------- */
// The settings page shows a preview built the same way (client: pages/settings/Settings.jsx → saleItemsText).
const MAX_SMS_ITEMS = 10;
const ITEM_WORDS = {
  en: { title: "Items", more: (n) => `+${n} more`, line: (l) => `x Tk ${tk(l.price)} = Tk ${tk(l.total)}` },
  bn: { title: "পণ্য", more: (n) => `আরও ${n}টি`, line: (l) => `x ${tk(l.price)} = ${tk(l.total)} টাকা` },
};

/**
 * The products of a sale as SMS text.
 *   names:   "Items: Rice 5 Kg, Oil 2 Ltr"
 *   details: "Items:\n1. Rice 5 Kg x Tk 70 = Tk 350\n2. …"
 * lines: [{ name, qty, unit, price, total }]. At most 10 products, then "+3 more".
 */
const saleItemsText = (lines, mode, language = "en") => {
  if (!Array.isArray(lines) || !lines.length || !["names", "details"].includes(mode)) return "";
  const w = ITEM_WORDS[language] || ITEM_WORDS.en;
  const shown = lines.slice(0, MAX_SMS_ITEMS);
  const more = lines.length - shown.length;
  const nameQty = (l) => [l.name, qtyText(l.qty), l.unit].filter((x) => x !== undefined && x !== null && x !== "").join(" ");
  if (mode === "names") return `${w.title}: ${shown.map(nameQty).join(", ")}${more > 0 ? `, ${w.more(more)}` : ""}`;
  const rows = shown.map((l, i) => `${i + 1}. ${nameQty(l)} ${w.line(l)}`);
  if (more > 0) rows.push(w.more(more));
  return `${w.title}:\n${rows.join("\n")}`;
};

/** Puts the product text where the shop wrote {items}, or on a new line at the end. */
const withItems = (message, itemsText) => {
  if (/\{items\}/.test(message)) {
    return message
      .replace(/\{items\}/g, itemsText)
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .replace(/ {2,}/g, " ")
      .trim();
  }
  return itemsText ? `${message}\n${itemsText}` : message;
};

/* ---------------- queue ---------------- */
/**
 * Save one SMS to send. Returns the log row. Never throws for business reasons: a bad number or
 * no credits gives a row with status "skipped" and the reason in `error`.
 */
const queueSms = async ({ storeId = null, to, message, type, createdById = null }) => {
  const number = bdNumber(to);
  const { parts } = smsParts(message);
  const base = { storeId, to: number || String(to || ""), message: String(message), type, parts, createdById };
  if (!number) return prisma.smsLog.create({ data: { ...base, status: "skipped", error: "Not a valid Bangladeshi mobile number" } });
  if (!String(message || "").trim()) return prisma.smsLog.create({ data: { ...base, status: "skipped", error: "Empty message" } });
  if (storeId && !FREE_TYPES.has(type)) {
    const store = await prisma.store.findUnique({ where: { id: storeId }, select: { smsBalance: true } });
    if (!store || store.smsBalance < parts) return prisma.smsLog.create({ data: { ...base, status: "skipped", error: "No SMS balance" } });
  }
  return prisma.smsLog.create({ data: { ...base, status: "queued" } });
};

/**
 * A shop event → the shop's template → queued, if the shop turned that event on. Never throws.
 * vars.items (sale only): [{ name, qty, unit, price, total }], added as the shop chose in its SMS settings.
 */
const shopEvent = async (storeId, event, to, vars) => {
  try {
    const store = await prisma.store.findUnique({ where: { id: storeId }, select: { id: true, name: true, smsSettings: true, status: true } });
    if (!store || store.status !== "active") return null;
    const s = shopSmsSettings(store);
    if (!s.events[event]) return null;
    const { items, ...rest } = vars;
    const money = Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, typeof v === "number" ? tk(v) : v]));
    let message = fill(s.templates[event], { shop: store.name, ...money });
    if (event === "sale") message = withItems(message, saleItemsText(items, s.saleItems, s.language));
    return await queueSms({ storeId, to, type: event, message });
  } catch (e) {
    logger.error(`SMS event ${event} failed: ${e.message}`);
    return null;
  }
};

/* ---------------- worker ---------------- */
let busy = false;
let lastNoKeysWarning = 0;

/** Password codes are never kept readable once the SMS has gone (logs, admin screens). */
const maskCode = (sms) => (sms.type === "otp" ? sms.message.replace(/\b\d{4,8}\b/g, "******") : sms.message);
/** After the last try of a password-code SMS, keep only the masked text. */
const forgetCode = (sms, data) => (sms.type === "otp" ? { ...data, message: maskCode(sms) } : data);

/** Send what is queued. Credits are taken before sending and given back if the gateway refuses. */
const nextBatch = async (take) => {
  // password codes first (they work for 10 minutes), then what a shop's own sales and dues say, campaigns last:
  // thousands of campaign messages of one shop don't hold up everybody else's
  const rows = [];
  for (const type of [{ in: [...FREE_TYPES] }, { notIn: [...FREE_TYPES, "campaign"] }, "campaign"]) {
    if (rows.length >= take) break;
    rows.push(...(await prisma.smsLog.findMany({ where: { status: "queued", type }, orderBy: { createdAt: "asc" }, take: take - rows.length })));
  }
  return rows;
};

const processQueue = async () => {
  if (busy) return;
  busy = true;
  try {
    const queued = await nextBatch(25);
    if (!queued.length) return;
    const setting = await prisma.platformSetting.findUnique({ where: { id: "default" }, select: { smsLive: true } });
    // A server without the gateway keys leaves the queue alone: another server on the same database
    // that has them sends these, instead of this one marking them failed.
    if (setting?.smsLive && !provider.isConfigured()) {
      if (Date.now() - lastNoKeysWarning > 10 * 60 * 1000) {
        lastNoKeysWarning = Date.now();
        logger.warn(`SMS is live but this server has no SMS_API_KEY / SMS_SENDER_ID: ${queued.length} message(s) left in the queue`);
      }
      return;
    }
    for (const sms of queued) {
      let taken = false; // credits taken for this message
      let sent = false;
      try {
        // claim it, so a second server process never sends the same message
        const claimed = await prisma.smsLog.updateMany({ where: { id: sms.id, status: "queued" }, data: { status: "sending" } });
        if (!claimed.count) continue;
        if (!setting?.smsLive) {
          await prisma.smsLog.update({ where: { id: sms.id }, data: forgetCode(sms, { status: "test", sentAt: new Date(), providerRef: "TEST MODE" }) });
          logger.info(`SMS (test mode) to ${sms.to}: ${maskCode(sms)}`);
          continue;
        }
        const chargeable = sms.storeId && !FREE_TYPES.has(sms.type);
        if (chargeable && !sms.charged) {
          const paid = await prisma.store.updateMany({ where: { id: sms.storeId, smsBalance: { gte: sms.parts } }, data: { smsBalance: { decrement: sms.parts } } });
          taken = paid.count > 0;
          if (!taken) {
            await prisma.smsLog.update({ where: { id: sms.id }, data: { status: "skipped", error: "No SMS balance" } });
            continue;
          }
        }
        const result = await provider.send(sms.to, sms.message);
        sent = result.ok;
        const attempts = sms.attempts + 1;
        if (result.ok) {
          await prisma.smsLog.update({ where: { id: sms.id }, data: forgetCode(sms, { status: "sent", sentAt: new Date(), attempts, charged: !!chargeable, providerRef: result.ref, error: null }) });
          continue;
        }
        if (taken) await prisma.store.update({ where: { id: sms.storeId }, data: { smsBalance: { increment: sms.parts } } });
        taken = false;
        const giveUp = !result.retry || attempts >= 3;
        await prisma.smsLog.update({ where: { id: sms.id }, data: giveUp ? forgetCode(sms, { status: "failed", attempts, charged: false, error: result.error }) : { status: "queued", attempts, charged: false, error: result.error } });
      } catch (e) {
        // one message that breaks must not stop the others; not sent yet: the credits go back and it is tried again
        logger.error(`SMS ${sms.id} error: ${e.message}`);
        if (sent) continue;
        if (taken) await prisma.store.update({ where: { id: sms.storeId }, data: { smsBalance: { increment: sms.parts } } });
        await prisma.smsLog.updateMany({ where: { id: sms.id, status: "sending" }, data: sms.attempts >= 2 ? forgetCode(sms, { status: "failed", attempts: sms.attempts + 1, error: "Could not be sent" }) : { status: "queued", attempts: sms.attempts + 1 } });
      }
    }
  } catch (e) {
    logger.error(`SMS worker error: ${e.message}`);
  } finally {
    busy = false;
  }
};

/** Starts the worker (called once from the cron file). */
let timer = null;
const startSmsWorker = () => {
  if (timer) return;
  // a message left "sending" by a crash goes back in the queue
  prisma.smsLog
    .updateMany({ where: { status: "sending", createdAt: { lt: dayjs().subtract(5, "minute").toDate() } }, data: { status: "queued" } })
    .catch((e) => logger.error(`SMS worker reset failed: ${e.message}`));
  timer = setInterval(processQueue, 8000);
  timer.unref();
};

/* ---------------- scheduled messages ---------------- */
/** 21:30 every day: today's numbers to each shop owner who asked for it. */
const sendDailySummaries = async () => {
  const stores = await prisma.store.findMany({ where: { status: "active" }, select: { id: true, name: true, smsSettings: true } });
  const start = dayjs().startOf("day").toDate();
  for (const store of stores) {
    const s = shopSmsSettings(store);
    if (!s.events.daily_summary || !s.ownerPhone) continue;
    const where = { storeId: store.id };
    const day = dayjs().format("YYYY-MM-DD");
    // money by its business date, the same figures as the cash book of today
    const [inv, moves, trips] = await Promise.all([
      prisma.salesInvoice.aggregate({ where: { ...where, soldDate: { gte: start } }, _sum: { totalAmount: true, returnedAmount: true, totalDue: true }, _count: { _all: true } }),
      moneyMoves(prisma, store.id, { from: day, to: day }),
      prisma.productIssue.aggregate({ where: { ...where, status: "settled", settledAt: { gte: start } }, _sum: { totalExpense: true } }),
    ]);
    await shopEvent(store.id, "daily_summary", s.ownerPhone, {
      date: dayjs().format("DD MMM"),
      sales: Number(inv._sum.totalAmount || 0) - Number(inv._sum.returnedAmount || 0),
      invoices: inv._count._all,
      cash: r2(sumBy(moves.filter((m) => m.methodId === CASH), (m) => m.in)),
      expense: r2(sumBy(moves.filter((m) => m.kind === "expense"), (m) => m.out) + Number(trips._sum.totalExpense || 0)),
      due: Number(inv._sum.totalDue || 0),
    });
  }
};

/**
 * 10:00 every day: tell shop owners their trial / subscription ends in 7, 3 or 1 days, today,
 * or has just become read-only. Free for the shop. Once per shop per day.
 */
const sendSubscriptionReminders = async () => {
  const { getPlatformSettings, billingOf } = require("../../utils/platform");
  const settings = await getPlatformSettings(true);
  if (!settings.smsReminders) return;
  const stores = await prisma.store.findMany({
    where: { status: "active", OR: [{ trialEndsAt: { not: null } }, { paidUntil: { not: null } }] },
    include: { users: { where: { status: "active", role: { system: true } }, orderBy: { createdAt: "asc" }, take: 1, select: { phone: true } } },
  });
  const contact = [settings.supportPhone].filter(Boolean).join("");
  const today = dayjs().startOf("day").toDate();
  for (const store of stores) {
    const b = billingOf(store, settings);
    let text = null;
    const what = b.state === "trial" ? "free trial" : "subscription";
    if (["trial", "active"].includes(b.state) && [7, 3, 1].includes(b.daysLeft)) text = `${settings.brandName}: your ${what} for ${store.name} ends in ${b.daysLeft} day(s) (${dayjs(b.endsAt).format("DD MMM")}).`;
    else if (["trial", "active"].includes(b.state) && b.daysLeft === 0) text = `${settings.brandName}: your ${what} for ${store.name} ends today.`;
    else if (b.state === "expired" && b.graceEndsAt === dayjs().subtract(1, "day").format("YYYY-MM-DD")) text = `${settings.brandName}: ${store.name} is now read-only. Renew to add sales again.`;
    if (!text) continue;
    if (contact) text += ` Call ${contact} to renew.`;
    const to = store.users[0]?.phone || store.phone;
    if (!to) continue;
    const sentToday = await prisma.smsLog.count({ where: { storeId: store.id, type: "subscription", createdAt: { gte: today } } });
    if (!sentToday) await queueSms({ storeId: store.id, to, type: "subscription", message: text });
  }
};

module.exports = {
  bdNumber,
  smsParts,
  TEMPLATES,
  EVENT_KEYS,
  SALE_ITEMS,
  shopSmsSettings,
  fill,
  saleItemsText,
  withItems,
  queueSms,
  maskCode,
  shopEvent,
  processQueue,
  startSmsWorker,
  sendDailySummaries,
  sendSubscriptionReminders,
  isConfigured: provider.isConfigured,
};
