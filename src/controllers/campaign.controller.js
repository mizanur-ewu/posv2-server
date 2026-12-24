const dayjs = require("dayjs");
require("dayjs/locale/bn"); // registers Bangla months for {expiry}; the global locale stays English
const { logger } = require("../utils/logger");
const { prisma } = require("../config/db");
const apiError = require("../utils/apiError");
const { r2, tenant, today } = require("../utils/helperFunction");
const { getPlatformSettings } = require("../utils/platform");
const smsService = require("../services/sms/sms");
const { couponLabel, itemsText } = require("../services/coupon");
const { storeTransaction } = require("../utils/storeTransaction");

/**
 * Marketing → SMS Campaign. Find customers (what they bought and when, how often they come, what they spent),
 * tick the ones to send to, write one message (optionally with a coupon) and send it to all of them.
 *
 * Each SMS is an SmsLog row (type "campaign", campaignId) in the same queue the other shop SMS use: the
 * worker sends it and takes 1 SMS from the balance per part. Nothing here changes how SMS are sent.
 */

const MAX_SEND = 2000;
const list = (v) => (Array.isArray(v) ? v.filter(Boolean).map(String) : []);
const num = (v) => (v === undefined || v === null || v === "" ? null : Number(v));
const dayStart = (d) => dayjs(d).startOf("day").toDate();
const dayEnd = (d) => dayjs(d).endOf("day").toDate();

/** Placeholders a message can use. */
const PLACEHOLDERS = ["name", "shop", "code", "discount", "expiry", "product"];

/** Shop info the page needs: SMS balance, live or test mode, SMS language. */
const shopInfo = async (storeId) => {
  const [store, settings] = await Promise.all([
    prisma.store.findUnique({ where: { id: storeId }, select: { name: true, smsBalance: true, smsSettings: true } }),
    getPlatformSettings(),
  ]);
  return {
    shop: store.name,
    balance: store.smsBalance,
    live: !!settings.smsLive && smsService.isConfigured(),
    rate: settings.smsRate != null ? Number(settings.smsRate) : null,
    language: smsService.shopSmsSettings(store).language,
  };
};

/**
 * The customers a set of filters finds. Every filter is optional; together they must all hold.
 *   products / categories / subCategories / brands   bought any of these (a product includes its variants)
 *   from / to (YYYY-MM-DD)                            ... between these days (no item filter: any purchase)
 *   notSince                                         ... and not bought again after `to`
 *   inactiveDays                                     no purchase at all in the last N days
 *   minSpent / minVisits                             total bought (less returns) / number of sales, all time
 *   areaIds                                          customers of these areas
 * Only active customers with a valid mobile number; one row per number (the most recent customer).
 */
const findAudience = async (storeId, f = {}) => {
  const products = list(f.products);
  const categories = list(f.categories);
  const subCategories = list(f.subCategories);
  const brands = list(f.brands);
  const byItem = products.length + categories.length + subCategories.length + brands.length > 0;
  const from = f.from ? dayStart(f.from) : null;
  const to = f.to ? dayEnd(f.to) : null;
  const notSince = !!f.notSince && !!to;
  const inactiveDays = num(f.inactiveDays);
  const minSpent = num(f.minSpent);
  const minVisits = num(f.minVisits);
  const areaIds = list(f.areaIds);

  // 1) every customer's sales: visits, spent, due, last visit (all time)
  const stats = await prisma.salesInvoice.groupBy({
    by: ["soldToId"],
    where: { storeId, soldToId: { not: null } },
    _count: { _all: true },
    _sum: { totalAmount: true, returnedAmount: true, totalDue: true },
    _max: { soldDate: true },
  });
  const statOf = new Map(
    stats.map((s) => [
      s.soldToId,
      { visits: s._count._all, spent: r2((s._sum.totalAmount || 0) - (s._sum.returnedAmount || 0)), due: r2(s._sum.totalDue || 0), lastVisit: s._max.soldDate },
    ]),
  );

  // 2) what they bought: the chosen items (or any purchase) – first / last time in the period, and last time ever
  let matched = null; // Map customerId → { lastInPeriod, lastEver, qty } ; null = no purchase filter
  if (byItem) {
    const or = [];
    if (products.length) or.push({ id: { in: products } }, { parentId: { in: products } });
    if (categories.length) or.push({ categoryId: { in: categories } });
    if (subCategories.length) or.push({ subCategoryId: { in: subCategories } });
    if (brands.length) or.push({ brandId: { in: brands } });
    const ids = (await prisma.product.findMany({ where: { storeId, OR: or }, select: { id: true } })).map((p) => p.id);
    matched = new Map();
    if (ids.length) {
      const rows = await prisma.invoiceDetails.findMany({
        where: { storeId, productId: { in: ids }, invoice: { soldToId: { not: null }, ...(notSince ? {} : { soldDate: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } }) } },
        select: { salesQuantity: true, returnedQuantity: true, invoice: { select: { soldToId: true, soldDate: true } } },
      });
      rows.forEach((r) => {
        if (!(r.salesQuantity - r.returnedQuantity > 0)) return; // all of it came back
        const when = new Date(r.invoice.soldDate);
        const m = matched.get(r.invoice.soldToId) || { lastInPeriod: null, lastEver: null };
        if (!m.lastEver || when > m.lastEver) m.lastEver = when;
        if ((!from || when >= from) && (!to || when <= to) && (!m.lastInPeriod || when > m.lastInPeriod)) m.lastInPeriod = when;
        matched.set(r.invoice.soldToId, m);
      });
      for (const [id, m] of matched) {
        if (!m.lastInPeriod) matched.delete(id); // bought, but not in the period
        else if (notSince && m.lastEver > to) matched.delete(id); // bought again after the period
      }
    }
  } else if (from || to) {
    // no item filter: any purchase in the period
    const rows = await prisma.salesInvoice.groupBy({
      by: ["soldToId"],
      where: { storeId, soldToId: { not: null }, soldDate: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } },
      _max: { soldDate: true },
    });
    matched = new Map(rows.map((r) => [r.soldToId, { lastInPeriod: new Date(r._max.soldDate) }]));
    if (notSince) for (const [id] of matched) if (new Date(statOf.get(id)?.lastVisit || 0) > to) matched.delete(id);
  }

  // 3) the customers, with the other filters
  const where = { storeId, status: "active", phone: { not: null } };
  if (areaIds.length) where.areaId = { in: areaIds };
  if (matched) where.id = { in: [...matched.keys()] };
  const customers = await prisma.customer.findMany({ where, select: { id: true, name: true, phone: true, areaId: true } });
  const quiet = inactiveDays !== null && inactiveDays > 0 ? dayjs().subtract(inactiveDays, "day").toDate() : null;

  const rows = [];
  let noPhone = 0;
  customers.forEach((c) => {
    const s = statOf.get(c.id) || { visits: 0, spent: 0, due: 0, lastVisit: null };
    if (quiet && s.lastVisit && new Date(s.lastVisit) > quiet) return;
    if (minSpent !== null && s.spent < minSpent) return;
    if (minVisits !== null && s.visits < minVisits) return;
    const number = smsService.bdNumber(c.phone);
    if (!number) {
      noPhone += 1;
      return;
    }
    rows.push({ ...c, number, ...s, bought: matched?.get(c.id)?.lastInPeriod?.toISOString() || null });
  });

  // one SMS per number: the customer seen most recently keeps it
  const byNumber = new Map();
  rows.forEach((r) => {
    const ex = byNumber.get(r.number);
    if (!ex || new Date(r.lastVisit || 0) > new Date(ex.lastVisit || 0)) byNumber.set(r.number, r);
  });
  const out = [...byNumber.values()].sort((a, b) => new Date(b.bought || b.lastVisit || 0) - new Date(a.bought || a.lastVisit || 0));
  return { customers: out, noPhone, sameNumber: rows.length - out.length };
};

/**
 * Values for {placeholders} of one customer. product: what an items coupon is for ("Glory Face Wash").
 * language: the SMS language picked on the page; {expiry} is said in it ("05 Jan" / "05 জানু"), so an English SMS
 * stays English (160 per SMS). Same as the page's preview.
 */
const varsFor = (shop, coupon, customer, product = "", language = "en") => ({
  name: customer.name,
  shop,
  code: coupon?.code,
  discount: coupon ? couponLabel(coupon) : undefined,
  expiry: coupon ? dayjs(coupon.endDate).locale(language === "bn" ? "bn" : "en").format("DD MMM") : undefined,
  product: product || undefined,
});

/** Page data: SMS balance and mode, and the campaigns sent (newest first) with what came of them. */
exports.getCampaigns = async (req, res, next) => {
  try {
    const [info, campaigns] = await Promise.all([shopInfo(req.storeId), prisma.smsCampaign.findMany({ where: { storeId: req.storeId }, orderBy: { createdAt: "desc" }, take: 50 })]);
    const ids = campaigns.map((c) => c.id);
    const couponIds = [...new Set(campaigns.map((c) => c.couponId).filter(Boolean))];
    const [logs, coupons] = await Promise.all([
      ids.length ? prisma.smsLog.groupBy({ by: ["campaignId", "status"], where: { storeId: req.storeId, campaignId: { in: ids } }, _count: { _all: true } }) : [],
      couponIds.length ? prisma.coupon.findMany({ where: { storeId: req.storeId, id: { in: couponIds } }, select: { id: true, code: true } }) : [],
    ]);
    const data = [];
    for (const c of campaigns) {
      const counts = {};
      logs.filter((l) => l.campaignId === c.id).forEach((l) => (counts[l.status] = l._count._all));
      // customers who bought again after the SMS, and the coupon's uses since then
      const sentTo = list(c.filters?.customerIds);
      const [back, couponUses] = await Promise.all([
        sentTo.length ? prisma.salesInvoice.groupBy({ by: ["soldToId"], where: { storeId: req.storeId, soldToId: { in: sentTo }, soldDate: { gte: c.createdAt } }, _sum: { totalAmount: true } }) : [],
        c.couponId ? prisma.salesInvoice.count({ where: { storeId: req.storeId, couponId: c.couponId, soldDate: { gte: c.createdAt } } }) : 0,
      ]);
      const { customerIds, ...filters } = c.filters || {};
      data.push({
        ...c,
        filters,
        couponCode: coupons.find((x) => x.id === c.couponId)?.code || null,
        sent: (counts.sent || 0) + (counts.test || 0),
        waiting: (counts.queued || 0) + (counts.sending || 0),
        failed: (counts.failed || 0) + (counts.skipped || 0),
        test: counts.test || 0,
        cameBack: back.length,
        cameBackSales: r2(back.reduce((a, b) => a + (b._sum.totalAmount || 0), 0)),
        couponUses,
      });
    }
    return res.status(200).json({ status: "success", data: { ...info, placeholders: PLACEHOLDERS, campaigns: data } });
  } catch (error) {
    next(error);
  }
};

/** The customers the filters find (body: the filters). */
exports.findCustomers = async (req, res, next) => {
  try {
    const result = await findAudience(req.storeId, req.body || {});
    return res.status(200).json({ status: "success", data: result });
  } catch (error) {
    next(error);
  }
};

/**
 * Send now. Body: { name, message, couponId?, customerIds, filters }.
 * Refused as a whole (nothing queued) when the SMS balance is less than all the SMS need, so a campaign never
 * goes to only part of the list without the shop knowing.
 */
exports.sendCampaign = async (req, res, next) => {
  try {
    const name = String(req.body.name || "").trim().slice(0, 80);
    const message = String(req.body.message || "").trim();
    const language = req.body.language === "bn" ? "bn" : "en";
    const ids = [...new Set(list(req.body.customerIds))];
    if (!name) throw apiError.badRequest("Give the campaign a name");
    if (!message) throw apiError.badRequest("Write the message");
    if (message.length > 1000) throw apiError.badRequest("The message is too long (1000 letters at most)");
    if (!ids.length) throw apiError.badRequest("Select at least one customer");
    if (ids.length > MAX_SEND) throw apiError.badRequest(`Send to at most ${MAX_SEND} customers at a time`);

    let coupon = null;
    if (req.body.couponId) {
      coupon = await prisma.coupon.findFirst({ where: { id: req.body.couponId, storeId: req.storeId } });
      if (!coupon) throw apiError.badRequest("Coupon not found");
      if (coupon.status !== "active") throw apiError.badRequest(`Coupon ${coupon.code} is turned off. Turn it on first.`);
      if (today() > coupon.endDate) throw apiError.badRequest(`Coupon ${coupon.code} has ended. Change its last day first.`);
    }
    if (!coupon && /\{(code|discount|expiry)\}/.test(message)) throw apiError.badRequest("The message has {code}, {discount} or {expiry}: choose the coupon");
    const product = coupon?.appliesTo === "items" ? await itemsText(prisma, req.storeId, coupon) : "";
    if (!product && /\{product\}/.test(message)) throw apiError.badRequest("The message has {product}: choose a coupon that is for chosen products");

    const info = await shopInfo(req.storeId);
    const customers = await prisma.customer.findMany({ where: { storeId: req.storeId, id: { in: ids } }, select: { id: true, name: true, phone: true } });
    const seen = new Set();
    const rows = [];
    customers.forEach((c) => {
      const number = smsService.bdNumber(c.phone);
      if (!number || seen.has(number)) return;
      seen.add(number);
      const text = smsService.fill(message, varsFor(info.shop, coupon, c, product, language));
      rows.push({ customerId: c.id, to: number, message: text, parts: smsService.smsParts(text).parts });
    });
    if (!rows.length) throw apiError.badRequest("None of these customers has a valid mobile number");
    const parts = rows.reduce((a, r) => a + r.parts, 0);

    const filters = req.body.filters && typeof req.body.filters === "object" ? req.body.filters : {};
    // SMS are paid for when they go out, so what is still waiting is already spoken for: checked under the store's lock,
    // or two campaigns could both be sent on one balance and half of each would stop midway
    const campaign = await storeTransaction(req.storeId, async (tx) => {
      const [store, waiting] = await Promise.all([
        tx.store.findUnique({ where: { id: req.storeId }, select: { smsBalance: true } }),
        tx.smsLog.aggregate({ where: { storeId: req.storeId, status: "queued", type: { notIn: ["otp", "subscription", "test"] } }, _sum: { parts: true } }),
      ]);
      const free = Math.max(0, store.smsBalance - (waiting._sum.parts || 0));
      if (parts > free) throw apiError.badRequest(`This campaign needs ${parts} SMS, but the SMS balance is ${free}. Buy more SMS or send to fewer customers.`);
      const c = await tx.smsCampaign.create({
        data: { ...tenant(req), name, message, couponId: coupon?.id || null, filters: { ...filters, customerIds: rows.map((r) => r.customerId) }, recipients: rows.length, smsParts: parts, createdById: req.user.id },
      });
      for (let i = 0; i < rows.length; i += 500) {
        await tx.smsLog.createMany({
          data: rows.slice(i, i + 500).map((r) => ({ storeId: req.storeId, to: r.to, message: r.message, type: "campaign", parts: r.parts, status: "queued", createdById: req.user.id, campaignId: c.id })),
        });
      }
      return c;
    });
    logger.info(`SMS campaign "${name}" (${rows.length} SMS, ${parts} parts) queued by ${req.user.id}`);
    return res.status(201).json({
      status: "success",
      message: info.live ? `${rows.length} SMS are being sent` : `${rows.length} SMS saved in test mode (not really sent)`,
      data: { id: campaign.id, recipients: rows.length, smsParts: parts, skipped: ids.length - rows.length },
    });
  } catch (error) {
    next(error);
  }
};
