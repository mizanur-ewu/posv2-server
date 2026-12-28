const dayjs = require("dayjs");
const bcrypt = require("bcryptjs");
const { logger } = require("../utils/logger");
const { prisma } = require("../config/db");
const apiError = require("../utils/apiError");
const { storeTransaction } = require("../utils/storeTransaction");
const { normPhone, normEmail, tenant, toDate } = require("../utils/helperFunction");
const { getPlatformSettings, loginTaken, checkUserLimit } = require("../utils/platform");
const smsService = require("../services/sms/sms");
const { cleanPermissions, fullPermissions } = require("../utils/permissions");
const { isShopType, cleanText } = require("../utils/shopTypes");
const { usesWarranty } = require("../utils/warrantyTerms");
const { shopMethodIds, cleanMethodIds } = require("../utils/stock/constants");
const { addCoreUnits } = require("../utils/units");
const { safeUser } = require("../utils/viewHelper");
const { imageFromBody, withUpload, removeStoreUploads } = require("../utils/uploads");
const { wipeBusinessData } = require("../utils/shopData");
const { removeStoreDocs } = require("../services/installment/docs");
const { ownerLoginRow } = require("../utils/owners");

/** Paper sizes a sales receipt can print on (Store.receiptSize). */
const RECEIPT_SIZES = ["58mm", "80mm", "a5", "a4"];
/** Longest terms and conditions a shop can save (Store.receiptTerms). */
const MAX_TERMS = 1000;

const checkPassword = (pw) => {
  if (String(pw || "").length < 6) throw apiError.badRequest("Password must be at least 6 characters");
};

/** Throws when another account already has this email or phone (logins are unique across all shops and the platform). */
const checkUnique = async (client, { email, phone }, exceptId) => {
  const taken = await loginTaken(client, { email, phone }, { exceptUserId: exceptId });
  if (taken) throw apiError.conflict(taken);
};

/** Warranty options as the app uses them (useWarranty never null: it follows the IMEI switch until the shop sets it). */
const warrantyOptions = (store) => ({ useWarranty: usesWarranty(store), receiptWarranty: store.receiptWarranty, sellerWarranty: store.sellerWarranty, receiptBarcode: store.receiptBarcode });

/* ---------------- meta / session ---------------- */
/** Store, plan, master lists, users and roles – everything the app shell needs after sign in. */
exports.getMeta = async (req, res, next) => {
  try {
    const where = { storeId: req.storeId };
    const byName = { orderBy: { name: "asc" } };
    const today = toDate(dayjs());
    const [settings, announcements] = await Promise.all([
      getPlatformSettings(),
      prisma.announcement.findMany({ where: { active: true, OR: [{ endDate: null }, { endDate: { gte: today } }] }, orderBy: { createdAt: "desc" } }),
    ]);
    const [store, units, categories, subCategories, brands, suppliers, paymentMethods, areas, routes, employees, users, roles] = await Promise.all([
      prisma.store.findUnique({ where: { id: req.storeId }, include: { company: { select: { name: true } }, plan: true } }),
      prisma.unit.findMany({ where, ...byName }),
      prisma.category.findMany({ where, ...byName }),
      prisma.subCategory.findMany({ where, ...byName }),
      prisma.brand.findMany({ where, ...byName }),
      prisma.supplier.findMany({ where, ...byName }),
      prisma.paymentMethod.findMany({ orderBy: { sortOrder: "asc" } }),
      prisma.area.findMany({ where, ...byName }),
      prisma.route.findMany({ where, ...byName }),
      prisma.employee.findMany({ where, orderBy: { createdAt: "asc" } }),
      prisma.user.findMany({ where, orderBy: { createdAt: "asc" } }),
      prisma.role.findMany({ where, orderBy: { createdAt: "asc" } }),
    ]);

    return res.status(200).json({
      status: "success",
      data: {
        store: { id: store.id, code: store.code, name: store.name, logo: store.logo, address: store.address, phone: store.phone, binNo: store.binNo, receiptSize: store.receiptSize, receiptTerms: store.receiptTerms, useVariants: store.useVariants, useSerials: store.useSerials, ...warrantyOptions(store), useUnitConversion: store.useUnitConversion, useSubCategories: store.useSubCategories, useExpiry: store.useExpiry, allowDue: store.allowDue, useInstallment: store.useInstallment, payMethodIds: shopMethodIds(store), shopType: store.shopType, district: store.district, thana: store.thana, setupPending: store.setupPending, smsBalance: store.smsBalance, companyId: store.companyId, companyName: store.company?.name, createdAt: store.createdAt },
        subscription: store.subscription,
        billing: {
          ...req.billing,
          plan: store.plan
            ? { name: store.plan.name, modules: store.plan.modules, maxUsers: store.plan.maxUsers, priceMonthly: Number(store.plan.priceMonthly), priceYearly: Number(store.plan.priceYearly) }
            : null,
          activeUsers: users.filter((u) => u.status === "active").length,
        },
        platform: { brandName: settings.brandName, supportPhone: settings.supportPhone, supportEmail: settings.supportEmail, paymentInfo: settings.paymentInfo },
        announcements: announcements.map(({ id, title, message, level, endDate }) => ({ id, title, message, level, endDate })),
        units,
        categories,
        subCategories, // [{ id, name, categoryId }] – used only when store.useSubCategories
        brands,
        suppliers,
        paymentMethods,
        areas,
        routes,
        employees,
        users: users.map(safeUser),
        roles: roles.map((r) => (r.system ? { ...r, permissions: fullPermissions() } : r)),
        session: { userId: req.user.id, impersonatedBy: req.impersonator?.name || null },
      },
    });
  } catch (error) {
    logger.error(`Meta retrieval error: ${error.message}`);
    next(error);
  }
};

/**
 * The shop's own details printed on receipts and slips: name, address, phone.
 * (Modules and plan are set by the platform, not by the shop.)
 */
exports.updateStore = async (req, res, next) => {
  try {
    const b = req.body;
    const data = {};
    if (b.name !== undefined) {
      const name = String(b.name || "").trim();
      if (!name) throw apiError.badRequest("Enter the shop name");
      data.name = name;
    }
    ["address", "phone", "binNo"].forEach((k) => {
      if (b[k] !== undefined) data[k] = b[k] ? String(b[k]).trim() : null;
    });
    // what the shop sells (labels and setup suggestions follow it) and where it is
    if (b.shopType !== undefined) {
      if (!isShopType(b.shopType)) throw apiError.badRequest("Select the shop category");
      data.shopType = b.shopType;
    }
    ["district", "thana"].forEach((k) => {
      if (b[k] !== undefined) data[k] = cleanText(b[k]);
    });
    // paper the sales receipt prints on by default (the print window can pick another for one print)
    if (b.receiptSize !== undefined) {
      if (!RECEIPT_SIZES.includes(b.receiptSize)) throw apiError.badRequest("Select a receipt size");
      data.receiptSize = b.receiptSize;
    }
    // terms and conditions at the bottom of the sales receipt: lines are kept as typed, empty = none
    if (b.receiptTerms !== undefined) {
      const terms = String(b.receiptTerms ?? "").replace(/\r\n?/g, "\n").replace(/[^\S\n]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
      if (terms.length > MAX_TERMS) throw apiError.badRequest("Terms and conditions can be at most 1,000 characters");
      data.receiptTerms = terms || null;
    }
    // optional features: product variants, IMEI / serial numbers
    if (b.useVariants !== undefined) data.useVariants = !!b.useVariants;
    if (b.useSerials !== undefined) data.useSerials = !!b.useSerials;
    // warranty: its own switch, on the receipt or not, changed by every seller or only the Admin; invoice barcode on the receipt
    ["useWarranty", "receiptWarranty", "sellerWarranty", "receiptBarcode"].forEach((k) => {
      if (b[k] !== undefined && b[k] !== null) data[k] = !!b[k];
    });
    // unit conversion (kg ↔ gram …): turning it on adds the core standard units the shop is missing (its own
    // units are not touched – the owner maps them in the unit list)
    if (b.useUnitConversion !== undefined) data.useUnitConversion = !!b.useUnitConversion;
    // sub categories: turning it off only hides them – products keep theirs for when it is turned on again
    if (b.useSubCategories !== undefined) data.useSubCategories = !!b.useSubCategories;
    // expiry dates: turning it off only hides them – lots keep theirs, and FEFO still uses them
    if (b.useExpiry !== undefined) data.useExpiry = !!b.useExpiry;
    // POS: sell on due or not, and the payment methods the shop takes
    if (b.allowDue !== undefined) data.allowDue = !!b.allowDue;
    // installments (কিস্তি): off hides the screens and stops reminder SMS; plans and their dues are kept
    if (b.useInstallment !== undefined) data.useInstallment = !!b.useInstallment;
    if (b.payMethodIds !== undefined) data.payMethodIds = cleanMethodIds(b.payMethodIds);
    // logo: a new picture (data: URL) replaces the old file, null removes it, absent keeps it
    const logo = imageFromBody(b.logo, "logo");
    const before = await prisma.store.findUnique({ where: { id: req.storeId }, select: { useUnitConversion: true, logo: true } });
    const store = await withUpload("logo", req.storeId, logo, before.logo, (logoPath) =>
      prisma.$transaction(async (tx) => {
        const s = await tx.store.update({ where: { id: req.storeId }, data: { ...data, ...(logoPath === undefined ? {} : { logo: logoPath }) } });
        if (s.useUnitConversion && !before.useUnitConversion) await addCoreUnits(tx, tenant(req));
        return s;
      }),
    );
    return res.status(200).json({
      status: "success",
      message: "Shop details saved",
      data: { name: store.name, logo: store.logo, address: store.address, phone: store.phone, binNo: store.binNo, receiptSize: store.receiptSize, receiptTerms: store.receiptTerms, useVariants: store.useVariants, useSerials: store.useSerials, ...warrantyOptions(store), useUnitConversion: store.useUnitConversion, useSubCategories: store.useSubCategories, useExpiry: store.useExpiry, allowDue: store.allowDue, useInstallment: store.useInstallment, payMethodIds: shopMethodIds(store), shopType: store.shopType, district: store.district, thana: store.thana },
    });
  } catch (error) {
    logger.error(`Store update error: ${error.message}`);
    next(error);
  }
};

/* ---------------- SMS ---------------- */
/** Balance, which messages go out, templates (with the defaults) and whether the platform sends for real. */
exports.getSmsSettings = async (req, res, next) => {
  try {
    const [store, settings, sentMonth] = await Promise.all([
      prisma.store.findUnique({ where: { id: req.storeId }, select: { smsBalance: true, smsSettings: true } }),
      getPlatformSettings(),
      prisma.smsLog.aggregate({ where: { storeId: req.storeId, status: "sent", charged: true, createdAt: { gte: dayjs().startOf("month").toDate() } }, _sum: { parts: true } }),
    ]);
    return res.status(200).json({
      status: "success",
      data: {
        balance: store.smsBalance,
        usedThisMonth: sentMonth._sum.parts || 0,
        live: settings.smsLive && smsService.isConfigured(),
        // price of 1 SMS (Tk) set by the platform, for the "Buy SMS" form; null = not shown
        rate: settings.smsRate != null ? Number(settings.smsRate) : null,
        settings: smsService.shopSmsSettings(store),
        defaults: smsService.TEMPLATES,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Body: { language, events: { sale, payment, daily_summary, warranty_ready }, templates: { key: text | "" }, ownerPhone, saleItems }.
 * Empty template = default. saleItems: "none" | "names" | "details" (products in the sale SMS).
 */
exports.updateSmsSettings = async (req, res, next) => {
  try {
    const b = req.body;
    const store = await prisma.store.findUnique({ where: { id: req.storeId }, select: { smsSettings: true } });
    const cur = store.smsSettings && typeof store.smsSettings === "object" ? store.smsSettings : {};
    const next_ = { ...cur };
    if (b.language) next_.language = b.language === "bn" ? "bn" : "en";
    if (b.events) next_.events = { sale: !!b.events.sale, payment: !!b.events.payment, daily_summary: !!b.events.daily_summary, warranty_ready: !!(b.events.warranty_ready ?? cur.events?.warranty_ready) };
    if (b.templates) {
      const t = {};
      smsService.EVENT_KEYS.forEach((k) => {
        const v = String(b.templates[k] || "").trim();
        if (v) {
          if (v.length > 480) throw apiError.badRequest("A message can be at most 480 characters");
          t[k] = v;
        }
      });
      next_.templates = t;
    }
    if (b.saleItems !== undefined) next_.saleItems = smsService.SALE_ITEMS.includes(b.saleItems) ? b.saleItems : "none";
    if (b.ownerPhone !== undefined) {
      if (b.ownerPhone && !smsService.bdNumber(b.ownerPhone)) throw apiError.badRequest("Enter a valid mobile number for the daily summary");
      next_.ownerPhone = b.ownerPhone ? String(b.ownerPhone).trim() : "";
    }
    if (next_.events?.daily_summary && !next_.ownerPhone) throw apiError.badRequest("Enter the owner's mobile number for the daily summary");
    await prisma.store.update({ where: { id: req.storeId }, data: { smsSettings: next_ } });
    return res.status(200).json({ status: "success", message: "SMS settings saved", data: null });
  } catch (error) {
    next(error);
  }
};

/* ---------------- buying SMS ---------------- */
// how a shop can pay the platform for SMS
const SMS_PAY_METHODS = ["bKash", "Nagad", "Rocket", "Bank", "Cash"];

/** This shop's SMS requests, newest first. */
exports.getSmsRequests = async (req, res, next) => {
  try {
    const data = await prisma.smsRequest.findMany({ where: { storeId: req.storeId }, orderBy: { createdAt: "desc" }, take: 50 });
    return res.status(200).json({ status: "success", data: data.map((r) => ({ ...r, amount: r.amount != null ? Number(r.amount) : null })) });
  } catch (error) {
    next(error);
  }
};

/**
 * Ask the platform for more SMS after paying it. Body: { quantity, amount?, method, reference?, note? }.
 * The SMS are added when a platform admin approves the request (Admin console → SMS).
 */
exports.requestSms = async (req, res, next) => {
  try {
    const b = req.body;
    const quantity = parseInt(b.quantity, 10);
    if (!(quantity >= 1 && quantity <= 100000)) throw apiError.badRequest("Enter how many SMS you want");
    const method = SMS_PAY_METHODS.find((m) => m.toLowerCase() === String(b.method || "").trim().toLowerCase());
    if (!method) throw apiError.badRequest("Select how you paid");
    const reference = b.reference ? String(b.reference).trim().slice(0, 80) : null;
    if (method !== "Cash" && !reference) throw apiError.badRequest("Enter the transaction ID of your payment");
    let amount = b.amount === undefined || b.amount === null || b.amount === "" ? null : Number(b.amount);
    if (amount !== null && !(amount >= 0 && amount <= 10000000)) throw apiError.badRequest("Enter a valid amount");
    if (amount === null) {
      const settings = await getPlatformSettings();
      if (settings.smsRate != null) amount = Math.round(quantity * Number(settings.smsRate) * 100) / 100;
    }
    const pending = await prisma.smsRequest.count({ where: { storeId: req.storeId, status: "pending" } });
    if (pending >= 3) throw apiError.badRequest("You already have 3 requests waiting. Please wait until they are checked.");
    const data = await prisma.smsRequest.create({
      data: {
        storeId: req.storeId,
        quantity,
        amount,
        method,
        reference,
        note: b.note ? String(b.note).trim().slice(0, 300) : null,
        createdById: req.user.id,
      },
    });
    logger.info(`SMS request ${data.id}: ${quantity} SMS by ${req.user.id} (${req.storeId})`);
    return res.status(201).json({ status: "success", message: "Request sent. The SMS are added once your payment is checked.", data });
  } catch (error) {
    next(error);
  }
};

/** The last 300 SMS of this shop. */
exports.getSmsLog = async (req, res, next) => {
  try {
    const data = await prisma.smsLog.findMany({ where: { storeId: req.storeId }, orderBy: { createdAt: "desc" }, take: 300 });
    // a password code is for the person it was sent to: whoever reads this list could sign in as them
    return res.status(200).json({ status: "success", data: data.map((l) => ({ ...l, message: smsService.maskCode(l) })) });
  } catch (error) {
    next(error);
  }
};

/** A test message to a number (default: the owner phone). Free, at most 5 a day. */
exports.sendTestSms = async (req, res, next) => {
  try {
    const store = await prisma.store.findUnique({ where: { id: req.storeId }, select: { name: true, smsSettings: true } });
    const to = req.body.to || smsService.shopSmsSettings(store).ownerPhone || req.user.phone;
    if (!smsService.bdNumber(to)) throw apiError.badRequest("Enter a valid mobile number");
    const today = await prisma.smsLog.count({ where: { storeId: req.storeId, type: "test", createdAt: { gte: dayjs().startOf("day").toDate() } } });
    if (today >= 5) throw apiError.badRequest("You can send 5 test messages a day");
    const log = await smsService.queueSms({ storeId: req.storeId, to, type: "test", message: `Test message from ${store.name}. SMS is working.`, createdById: req.user.id });
    return res.status(200).json({ status: "success", message: log.status === "queued" ? "Test message is on its way" : log.error, data: log });
  } catch (error) {
    next(error);
  }
};

/** Subscription payments this shop made (Settings → Plan & billing). */
exports.getBillingHistory = async (req, res, next) => {
  try {
    const data = await prisma.subscriptionPayment.findMany({
      where: { storeId: req.storeId },
      orderBy: [{ date: "desc" }, { createdAt: "desc" }],
      select: { id: true, date: true, amount: true, months: true, method: true, reference: true, periodFrom: true, periodTo: true, planName: true },
    });
    return res.status(200).json({ status: "success", data });
  } catch (error) {
    next(error);
  }
};

/* ---------------- roles ---------------- */
exports.createRole = async (req, res, next) => {
  try {
    const name = String(req.body.name || "").trim();
    if (!name) throw apiError.badRequest("Role name is required");
    const role = await prisma.role.create({
      data: { ...tenant(req), name, permissions: cleanPermissions(req.body.permissions) },
    });
    return res.status(201).json({ status: "success", message: "Role saved", data: role });
  } catch (error) {
    logger.error(`Role creation error: ${error.message}`);
    next(error);
  }
};

exports.updateRole = async (req, res, next) => {
  try {
    const role = await prisma.role.findFirst({ where: { id: req.params.id, storeId: req.storeId } });
    if (!role) throw apiError.notFound("Role not found");
    if (role.system) throw apiError.badRequest("Admin has every permission and cannot be edited.");
    if (role.id === req.user.roleId) throw apiError.forbidden("You can't change your own role. Ask an Admin.");
    const name = String(req.body.name ?? role.name).trim();
    if (!name) throw apiError.badRequest("Role name is required");
    const updated = await prisma.role.update({
      where: { id: role.id },
      data: { name, permissions: cleanPermissions(req.body.permissions ?? role.permissions) },
    });
    return res.status(200).json({ status: "success", message: "Role saved", data: updated });
  } catch (error) {
    logger.error(`Role update error: ${error.message}`);
    next(error);
  }
};

exports.deleteRole = async (req, res, next) => {
  try {
    const role = await prisma.role.findFirst({ where: { id: req.params.id, storeId: req.storeId } });
    if (!role) throw apiError.notFound("Role not found");
    if (role.system) throw apiError.badRequest("The Admin role can't be deleted");
    if (role.key === "sr") throw apiError.badRequest("The Sales Rep (SR) role is needed for SR logins and can't be deleted");
    const used = await prisma.user.count({ where: { roleId: role.id } });
    if (used) throw apiError.badRequest("Role is assigned to a user");
    await prisma.role.delete({ where: { id: role.id } });
    return res.status(200).json({ status: "success", message: "Role deleted", data: null });
  } catch (error) {
    logger.error(`Role delete error: ${error.message}`);
    next(error);
  }
};

/* ---------------- users ---------------- */
const userFields = async (req) => {
  const { name, email, phone, roleId } = req.body;
  const clean = {
    name: String(name || "").trim(),
    email: normEmail(email) || null,
    phone: phone ? String(phone).trim() : null,
  };
  clean.phoneKey = clean.phone ? normPhone(clean.phone) || null : null;
  if (!clean.name) throw apiError.badRequest("Name is required");
  if (!clean.email && !clean.phone) throw apiError.badRequest("Give an email or a phone number to log in with");
  const role = await prisma.role.findFirst({ where: { id: roleId || "", storeId: req.storeId } });
  if (!role) throw apiError.badRequest("Select a role");
  return clean;
};

/** Only an Admin may give the Admin role, or change how an Admin signs in (a role with Settings › edit is not an Admin). */
const isAdmin = (req) => !!req.role?.system;

/** New user (Settings → Users). */
exports.createUser = async (req, res, next) => {
  try {
    const clean = await userFields(req);
    await checkUnique(prisma, clean);
    checkPassword(req.body.password);
    const giveAdmin = await prisma.role.count({ where: { id: req.body.roleId, storeId: req.storeId, system: true } });
    if (giveAdmin && !isAdmin(req)) throw apiError.forbidden("Only an Admin can give the Admin role");
    const photo = imageFromBody(req.body.photo, "user");
    const password = await bcrypt.hash(String(req.body.password), 10);
    const user = await withUpload("user", req.storeId, photo || undefined, null, (photoPath) =>
      // counted and saved under the store's lock: several at once can't pass the plan's user limit
      storeTransaction(req.storeId, async (tx) => {
        if (req.body.status !== "inactive") await checkUserLimit(tx, req.storeId);
        return tx.user.create({
          data: {
            ...tenant(req),
            ...clean,
            ...(photoPath ? { photo: photoPath } : {}),
            loginWith: clean.email ? "email" : "phone",
            roleId: req.body.roleId,
            status: req.body.status === "inactive" ? "inactive" : "active",
            password,
          },
        });
      }),
    );
    return res.status(201).json({ status: "success", message: `${user.name} can now log in`, data: safeUser(user) });
  } catch (error) {
    logger.error(`User creation error: ${error.message}`);
    next(error);
  }
};

/**
 * Edit a user. `password` is optional (sets a new one).
 * The signed-in user cannot deactivate themself or change their own role.
 */
exports.updateUser = async (req, res, next) => {
  try {
    const id = req.params.id;
    const u = await prisma.user.findFirst({ where: { id, storeId: req.storeId }, include: { role: { select: { system: true } } } });
    if (!u) throw apiError.notFound("User not found");
    // the owner's row in one of their other shops has no login of its own: they sign in from the main shop
    if (u.isOwner && !u.email && !u.phoneKey) throw apiError.badRequest("The owner signs in with the login of their main shop. Change it there.");
    const clean = await userFields(req);
    await checkUnique(prisma, clean, id);
    const status = req.body.status === "inactive" ? "inactive" : req.body.status === "active" ? "active" : u.status;
    if (id === req.user.id && (status === "inactive" || req.body.roleId !== u.roleId)) {
      throw apiError.badRequest("You cannot deactivate yourself or change your own role");
    }
    if (u.isOwner && id !== req.user.id && (status === "inactive" || req.body.roleId !== u.roleId)) {
      throw apiError.badRequest("The business owner cannot be deactivated or given another role");
    }
    // how someone signs in decides who gets into the shop: the owner's only by the owner, an Admin's only by an Admin
    const signIn = clean.email !== (u.email || null) || clean.phoneKey !== (u.phoneKey || null) || !!req.body.password;
    if (signIn && u.isOwner && id !== req.user.id) throw apiError.forbidden("Only the owner can change the owner's phone, email or password");
    if (!isAdmin(req) && id !== req.user.id) {
      const toAdmin = req.body.roleId !== u.roleId && (await prisma.role.count({ where: { id: req.body.roleId, storeId: req.storeId, system: true } }));
      if (toAdmin) throw apiError.forbidden("Only an Admin can give the Admin role");
      if (u.role?.system && (signIn || status !== u.status || req.body.roleId !== u.roleId)) throw apiError.forbidden("Only an Admin can change an Admin");
    }
    if (u.status !== "active" && status === "active") await checkUserLimit(prisma, req.storeId);
    const data = { ...clean, roleId: req.body.roleId, status };
    if (u.loginWith === "email" && !clean.email) data.loginWith = "phone";
    if (req.body.password) {
      checkPassword(req.body.password);
      data.password = await bcrypt.hash(String(req.body.password), 10);
      data.passwordChangedAt = dayjs().toISOString();
    }
    const photo = imageFromBody(req.body.photo, "user");
    const user = await withUpload("user", req.storeId, photo, u.photo, (photoPath) => prisma.$transaction(async (tx) => {
      const saved = await tx.user.update({ where: { id }, data: { ...data, ...(photoPath === undefined ? {} : { photo: photoPath }) } });
      // keep the linked SR's name and phone in step
      const linked = await tx.employee.findMany({ where: { storeId: req.storeId, userId: id } });
      for (const e of linked) {
        await tx.employee.update({ where: { id: e.id }, data: { name: saved.name, phone: saved.phone || e.phone } });
      }
      return saved;
    }));
    return res.status(200).json({ status: "success", message: `${user.name} updated`, data: safeUser(user) });
  } catch (error) {
    logger.error(`User update error: ${error.message}`);
    next(error);
  }
};

/* ---------------- clear all data ---------------- */
/**
 * "Clear all data": every list the store filled in is emptied. Store, plan, roles, users and the
 * employee records behind logins stay.
 */
exports.clearData = async (req, res, next) => {
  try {
    // nothing brings the data back: the person proves it is them (a platform person who opened the shop: with their own password)
    const password = String(req.body?.password || "");
    if (!password) throw apiError.badRequest("Type your password to clear all data");
    const me = req.impersonator
      ? await prisma.platformUser.findUnique({ where: { id: req.impersonator.id }, select: { password: true } })
      : (req.user.isOwner && (await ownerLoginRow(prisma, req.companyId))) || (await prisma.user.findUnique({ where: { id: req.user.id }, select: { password: true } }));
    if (!me || !(await bcrypt.compare(password, me.password))) throw apiError.badRequest("The password is wrong. Nothing was cleared.");

    const where = { storeId: req.storeId };
    await storeTransaction(req.storeId, async (tx) => {
      await wipeBusinessData(tx, req.storeId);
      // SRs who log in are accounts, not data: keep their employee record so the login keeps working
      await tx.employee.deleteMany({ where: { ...where, userId: null } });
      // as a new shop: the setup assistant shows again (without it there would be no unit to add a product with)
      await tx.store.update({ where: { id: req.storeId }, data: { setupPending: true } });
    });
    await removeStoreDocs(req.storeId); // customers' identity pictures (installments)
    await removeStoreUploads(req.storeId, ["products"]); // the product photos went with the products; logo and user photos stay
    logger.info(`All data cleared for store ${req.storeCode} by ${req.user.id}`);
    return res.status(200).json({ status: "success", message: "All data has been cleared", data: null });
  } catch (error) {
    logger.error(`Clear data error: ${error.message}`);
    next(error);
  }
};

/* ---------------- notifications ---------------- */
exports.getNotifications = async (req, res, next) => {
  try {
    const [list, users] = await Promise.all([
      prisma.notification.findMany({ where: { storeId: req.storeId }, orderBy: { createdAt: "desc" }, take: 100 }),
      prisma.user.findMany({ where: { storeId: req.storeId }, select: { id: true, name: true } }),
    ]);
    const uName = (id) => users.find((u) => u.id === id)?.name || "—";
    return res.status(200).json({
      status: "success",
      data: list.map((n) => ({ ...n, userName: uName(n.userId) })),
    });
  } catch (error) {
    logger.error(`Notifications error: ${error.message}`);
    next(error);
  }
};

module.exports.checkUnique = checkUnique;
module.exports.checkPassword = checkPassword;
