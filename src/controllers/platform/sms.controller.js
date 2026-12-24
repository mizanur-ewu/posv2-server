const dayjs = require("dayjs");
const { prisma } = require("../../config/db");
const apiError = require("../../utils/apiError");
const { getPlatformSettings, clearSettingsCache, audit } = require("../../utils/platform");
const sms = require("../../services/sms/sms");
const provider = require("../../services/sms/provider");

/** Gateway state, numbers for today / this month, settings and the latest messages of every shop. */
exports.getSmsOverview = async (req, res, next) => {
  try {
    const settings = await getPlatformSettings(true);
    const month = dayjs().startOf("month").toDate();
    const today = dayjs().startOf("day").toDate();
    const [byStatus, monthParts, todayCount, logs, stores, pendingRequests] = await Promise.all([
      prisma.smsLog.groupBy({ by: ["status"], where: { createdAt: { gte: month } }, _count: { _all: true } }),
      prisma.smsLog.aggregate({ where: { status: "sent", createdAt: { gte: month } }, _sum: { parts: true } }),
      prisma.smsLog.count({ where: { status: "sent", createdAt: { gte: today } } }),
      prisma.smsLog.findMany({ orderBy: { createdAt: "desc" }, take: 500 }),
      prisma.store.findMany({ select: { id: true, name: true, code: true, smsBalance: true } }),
      prisma.smsRequest.count({ where: { status: "pending" } }),
    ]);
    const S = new Map(stores.map((s) => [s.id, s]));
    const { senderId } = provider.config();
    return res.status(200).json({
      status: "success",
      data: {
        configured: provider.isConfigured(),
        senderId: senderId || null,
        settings: { smsLive: settings.smsLive, smsReminders: settings.smsReminders, smsFreeCredits: settings.smsFreeCredits, smsRate: settings.smsRate != null ? Number(settings.smsRate) : null },
        pendingRequests,
        month: Object.fromEntries(byStatus.map((s) => [s.status, s._count._all])),
        partsThisMonth: monthParts._sum.parts || 0,
        sentToday: todayCount,
        creditsHeld: stores.reduce((a, s) => a + s.smsBalance, 0),
        // password codes are never shown, not even to support
        logs: logs.map((l) => ({ ...l, message: sms.maskCode(l), shopName: l.storeId ? S.get(l.storeId)?.name || "(deleted shop)" : null, shopCode: l.storeId ? S.get(l.storeId)?.code : null })),
      },
    });
  } catch (error) {
    next(error);
  }
};

/** Body: { smsLive, smsReminders, smsFreeCredits }. Going live needs the gateway key in .env. */
exports.updateSmsSettings = async (req, res, next) => {
  try {
    const b = req.body;
    const data = {};
    if (b.smsLive !== undefined) {
      if (b.smsLive && !provider.isConfigured()) throw apiError.badRequest("Add SMS_API_KEY and SMS_SENDER_ID to the server .env first");
      data.smsLive = !!b.smsLive;
    }
    if (b.smsReminders !== undefined) data.smsReminders = !!b.smsReminders;
    if (b.smsFreeCredits !== undefined) data.smsFreeCredits = Math.max(0, Math.min(10000, parseInt(b.smsFreeCredits, 10) || 0));
    // price of 1 SMS shown to shops when they buy SMS; empty = no price shown
    if (b.smsRate !== undefined) {
      const rate = b.smsRate === null || b.smsRate === "" ? null : Number(b.smsRate);
      if (rate !== null && !(rate >= 0 && rate <= 100)) throw apiError.badRequest("Enter a valid price per SMS");
      data.smsRate = rate;
    }
    await prisma.platformSetting.upsert({ where: { id: "default" }, create: { id: "default", ...data }, update: data });
    clearSettingsCache();
    await audit(req.platformUser, "sms.settings", { detail: JSON.stringify(data) });
    return res.status(200).json({ status: "success", message: data.smsLive === true ? "SMS is live: messages are sent for real now" : "SMS settings saved", data: null });
  } catch (error) {
    next(error);
  }
};

/** A test message from the platform (free). Body: { to, message? } */
exports.sendTestSms = async (req, res, next) => {
  try {
    if (!sms.bdNumber(req.body.to)) throw apiError.badRequest("Enter a valid Bangladeshi mobile number");
    const s = await getPlatformSettings();
    const log = await sms.queueSms({ to: req.body.to, type: "test", message: String(req.body.message || `${s.brandName}: test message. SMS is working.`).slice(0, 480), createdById: req.platformUser.id });
    return res.status(200).json({ status: "success", message: s.smsLive ? "Test message is on its way" : "Saved in test mode (not sent). Switch SMS live to send for real.", data: log });
  } catch (error) {
    next(error);
  }
};

/* ---------------- shops buying SMS ---------------- */
const requestView = (r, S) => ({
  ...r,
  amount: r.amount != null ? Number(r.amount) : null,
  shopName: S.get(r.storeId)?.name || "(deleted shop)",
  shopCode: S.get(r.storeId)?.code || null,
  shopBalance: S.get(r.storeId)?.smsBalance ?? null,
});

/** SMS requests from shops, pending first then newest. ?status=pending|approved|rejected */
exports.listSmsRequests = async (req, res, next) => {
  try {
    const status = ["pending", "approved", "rejected"].includes(req.query.status) ? req.query.status : undefined;
    const [list, stores] = await Promise.all([
      prisma.smsRequest.findMany({ where: status ? { status } : {}, orderBy: { createdAt: "desc" }, take: 300 }),
      prisma.store.findMany({ select: { id: true, name: true, code: true, smsBalance: true } }),
    ]);
    const S = new Map(stores.map((s) => [s.id, s]));
    const data = list.map((r) => requestView(r, S)).sort((a, b) => (a.status === "pending") === (b.status === "pending") ? 0 : a.status === "pending" ? -1 : 1);
    return res.status(200).json({ status: "success", data });
  } catch (error) {
    next(error);
  }
};

/** Tells the shop user who asked (the bell in the shop app). Never throws. */
const tellShop = async (r, message) => {
  try {
    if (!r.createdById) return;
    const store = await prisma.store.findUnique({ where: { id: r.storeId }, select: { companyId: true } });
    if (store) await prisma.notification.create({ data: { userId: r.createdById, type: "sms_request", refType: "SmsRequest", refId: r.id, message, storeId: r.storeId, companyId: store.companyId } });
  } catch {
    /* a missing notification must not undo the decision */
  }
};

/**
 * Approve a shop's SMS request: the SMS are added to its balance. Body: { quantity?, note? }
 * (quantity: add a different number than asked, e.g. when the payment was less).
 */
exports.approveSmsRequest = async (req, res, next) => {
  try {
    const r = await prisma.smsRequest.findUnique({ where: { id: req.params.id } });
    if (!r) throw apiError.notFound("Request not found");
    if (r.status !== "pending") throw apiError.badRequest("This request was already decided");
    const qty = req.body.quantity === undefined || req.body.quantity === null ? r.quantity : parseInt(req.body.quantity, 10);
    if (!(qty >= 1 && qty <= 100000)) throw apiError.badRequest("Enter how many SMS to add");
    const note = req.body.note ? String(req.body.note).trim().slice(0, 300) : null;
    const { store, balance } = await prisma.$transaction(async (tx) => {
      // claim it, so two admins can't approve the same request twice
      const claimed = await tx.smsRequest.updateMany({
        where: { id: r.id, status: "pending" },
        data: { status: "approved", approvedQty: qty, decisionNote: note, decidedBy: req.platformUser.name || req.platformUser.email || null, decidedAt: new Date() },
      });
      if (!claimed.count) throw apiError.badRequest("This request was already decided");
      const s = await tx.store.update({ where: { id: r.storeId }, data: { smsBalance: { increment: qty } } });
      return { store: s, balance: s.smsBalance };
    });
    await audit(req.platformUser, "sms.credits", { store, detail: `+${qty} SMS → ${balance} · request ${r.method}${r.reference ? ` ${r.reference}` : ""}${note ? ` · ${note}` : ""}` });
    await tellShop(r, `${qty} SMS added to your balance. You now have ${balance} SMS.`);
    return res.status(200).json({ status: "success", message: `${store.name} now has ${balance} SMS`, data: { smsBalance: balance } });
  } catch (error) {
    next(error);
  }
};

/** Reject a shop's SMS request. Body: { note } – the reason, shown to the shop. */
exports.rejectSmsRequest = async (req, res, next) => {
  try {
    const note = String(req.body.note || "").trim().slice(0, 300);
    if (!note) throw apiError.badRequest("Write the reason, the shop sees it");
    const r = await prisma.smsRequest.findUnique({ where: { id: req.params.id } });
    if (!r) throw apiError.notFound("Request not found");
    const claimed = await prisma.smsRequest.updateMany({
      where: { id: r.id, status: "pending" },
      data: { status: "rejected", decisionNote: note, decidedBy: req.platformUser.name || req.platformUser.email || null, decidedAt: new Date() },
    });
    if (!claimed.count) throw apiError.badRequest("This request was already decided");
    const store = await prisma.store.findUnique({ where: { id: r.storeId } });
    await audit(req.platformUser, "sms.request.rejected", { store, detail: `${r.quantity} SMS · ${note}` });
    await tellShop(r, `Your request for ${r.quantity} SMS was not approved: ${note}`);
    return res.status(200).json({ status: "success", message: "Request rejected", data: null });
  } catch (error) {
    next(error);
  }
};

/** Add (or take back, with a minus amount) SMS credits of a shop. Body: { amount, note } */
exports.addShopCredits = async (req, res, next) => {
  try {
    const amount = parseInt(req.body.amount, 10);
    if (!amount || Math.abs(amount) > 100000) throw apiError.badRequest("Enter how many SMS");
    const store = await prisma.store.findUnique({ where: { id: req.params.id } });
    if (!store) throw apiError.notFound("Shop not found");
    // checked in the same step as the change, so two at once (or SMS going out) can't take it below 0
    const { count } = await prisma.store.updateMany({ where: { id: store.id, ...(amount < 0 ? { smsBalance: { gte: -amount } } : {}) }, data: { smsBalance: { increment: amount } } });
    if (!count) throw apiError.badRequest(`The shop has only ${store.smsBalance} SMS`);
    const updated = await prisma.store.findUnique({ where: { id: store.id } });
    await audit(req.platformUser, "sms.credits", { store, detail: `${amount > 0 ? "+" : ""}${amount} SMS → ${updated.smsBalance}${req.body.note ? ` · ${req.body.note}` : ""}` });
    return res.status(200).json({ status: "success", message: `${store.name} now has ${updated.smsBalance} SMS`, data: { smsBalance: updated.smsBalance } });
  } catch (error) {
    next(error);
  }
};
