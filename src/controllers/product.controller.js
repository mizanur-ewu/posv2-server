const dayjs = require("dayjs");
const { logger } = require("../utils/logger");
const { prisma } = require("../config/db");
const apiError = require("../utils/apiError");
const { r2, r3, tenant, ctxOf } = require("../utils/helperFunction");
const { readTerms } = require("../utils/warrantyTerms");
const { stockTransaction, nextCounter } = require("../utils/stock/stockWork");
const { createStock } = require("../utils/stock/stockEntry");
const { standardUnit } = require("../utils/units");
const { productDeleteCheck, deleteProduct } = require("../utils/productDelete");
const { imageFromBody, withUpload } = require("../utils/uploads");

/* ---------------- products ---------------- */

/**
 * Products with names of category / brand / unit and stock totals of their SKUs.
 * A product with variants (hasVariants) is listed with its variants' stock added up; each variant
 * is also in the list (parentId set) – the UI shows them under their parent.
 */
exports.getAllProduct = async (req, res, next) => {
  try {
    const where = { storeId: req.storeId };
    const [products, skus, serials] = await Promise.all([
      prisma.product.findMany({
        where,
        orderBy: { createdAt: "asc" },
        include: {
          category: { select: { name: true } },
          subCategory: { select: { name: true } },
          brand: { select: { name: true } },
          unit: { select: { name: true, code: true } },
        },
      }),
      prisma.stockSummary.findMany({
        where,
        select: { productId: true, stockQuantity: true, issuedQuantity: true, sellingPrice: true },
      }),
      prisma.serialNumber.groupBy({ by: ["productId"], where: { ...where, status: "in_stock" }, _count: { _all: true } }),
    ]);
    const serialCount = new Map(serials.map((s) => [s.productId, s._count._all]));
    // photo path (relative to the API base: /uploads/products/…); a variant shows its parent's photo
    const imageOf = new Map(products.filter((p) => p.imagePath).map((p) => [p.id, p.imagePath]));

    const rows = products.map(({ category, subCategory, brand, unit, imagePath, ...p }) => {
      const own = skus.filter((s) => s.productId === p.id);
      return {
        ...p,
        fullName: p.variantName ? `${p.name} (${p.variantName})` : p.name,
        category: category?.name,
        subCategory: subCategory?.name || null,
        image: imageOf.get(p.id) || (p.parentId && imageOf.get(p.parentId)) || null,
        brand: brand?.name,
        unit: unit?.name,
        unitCode: unit?.code || null, // standard unit (unit conversion), e.g. kg
        stockQuantity: r3(own.reduce((a, s) => a + s.stockQuantity, 0)),
        issuedQuantity: r3(own.reduce((a, s) => a + s.issuedQuantity, 0)),
        skuPrices: own.filter((s) => s.stockQuantity > 0).map((s) => s.sellingPrice).sort((a, b) => a - b),
        serialsInStock: serialCount.get(p.id) || 0,
      };
    });
    // a parent shows its variants' totals
    const data = rows.map((p) => {
      if (!p.hasVariants) return p;
      const kids = rows.filter((v) => v.parentId === p.id);
      return {
        ...p,
        variantCount: kids.length,
        stockQuantity: r3(kids.reduce((a, v) => a + v.stockQuantity, 0)),
        issuedQuantity: r3(kids.reduce((a, v) => a + v.issuedQuantity, 0)),
        skuPrices: [...new Set(kids.flatMap((v) => v.skuPrices))].sort((a, b) => a - b),
        serialsInStock: kids.reduce((a, v) => a + v.serialsInStock, 0),
      };
    });

    return res.status(200).json({ status: "success", results: data.length, data });
  } catch (error) {
    logger.error(`Products retrieval error: ${error.message}`);
    next(error);
  }
};

const checkBarcode = async (storeId, barcode, exceptIds = []) => {
  if (!barcode) return;
  const used = await prisma.product.findFirst({
    where: { storeId, barcode, ...(exceptIds.length ? { id: { notIn: exceptIds } } : {}) },
    select: { id: true },
  });
  if (used) throw apiError.conflict(`Barcode ${barcode} is already used by another product`);
};

/**
 * The product's sub category. Shop option off, or not sent: the saved one stays while it is still under the
 * product's category (so turning the option off and on again loses nothing), otherwise it is cleared.
 */
const subCategoryFor = async (req, categoryId, existing) => {
  const given = req.body.subCategoryId;
  const store = await prisma.store.findUnique({ where: { id: req.storeId }, select: { useSubCategories: true } });
  if (given === undefined || !store.useSubCategories) {
    return existing?.subCategoryId && existing.categoryId === categoryId ? existing.subCategoryId : null;
  }
  if (!given) return null;
  if (!categoryId) throw apiError.badRequest("Select a category first, then its sub category");
  const sub = await prisma.subCategory.findFirst({ where: { id: String(given), storeId: req.storeId }, select: { categoryId: true } });
  if (!sub) throw apiError.badRequest("Sub category not found");
  if (sub.categoryId !== categoryId) throw apiError.badRequest("This sub category is not under the selected category");
  return String(given);
};

/** The product's warranty from the body. What the form didn't send stays as it is. */
const warrantyFields = (b, existing) => {
  const or = (v, old) => (v === undefined ? old : v);
  const months = or(b.warrantyMonths, existing?.warrantyMonths);
  const days = b.warrantyDays === undefined && Number(months) > 0 ? null : or(b.warrantyDays, existing?.warrantyDays);
  const t = readTerms({ months, days, by: or(b.warrantyBy, existing?.warrantyBy), note: or(b.warrantyNote, existing?.warrantyNote) });
  return { warrantyMonths: t.months || null, warrantyDays: t.days || null, warrantyBy: t.by, warrantyNote: t.note };
};

/** Validated product fields from the body (shared by create and update). `existing`: the product being edited. */
const productFields = async (req, existing) => {
  const existingId = existing?.id;
  const { name, barcode, categoryId, brandId, unitId, vatPercent, purchasePrice, sellingPrice, status, trackSerial } = req.body;
  const where = { storeId: req.storeId };
  const clean = {
    name: String(name || "").trim(),
    barcode: barcode ? String(barcode).trim() : null,
    categoryId: categoryId || null,
    brandId: brandId || null,
    unitId,
    vatPercent: Number(vatPercent) || 0,
    purchasePrice: r2(purchasePrice),
    sellingPrice: r2(sellingPrice),
    status: status === "inactive" ? "inactive" : "active",
    trackSerial: !!trackSerial,
    ...warrantyFields(req.body, existing),
    // what identifies each unit: "imei", "imei2" (two IMEIs per device) or "serial" (any code of 4+ characters)
    serialType: ["imei", "imei2", "serial"].includes(req.body.serialType) ? req.body.serialType : existing?.serialType || "imei",
  };
  if (!clean.name) throw apiError.badRequest("Product name is required");
  if (!unitId || !(await prisma.unit.findFirst({ where: { ...where, id: unitId } }))) throw apiError.badRequest("Select a unit");
  if (clean.categoryId && !(await prisma.category.findFirst({ where: { ...where, id: clean.categoryId } }))) throw apiError.badRequest("Category not found");
  clean.subCategoryId = await subCategoryFor(req, clean.categoryId, existing);
  if (clean.brandId && !(await prisma.brand.findFirst({ where: { ...where, id: clean.brandId } }))) throw apiError.badRequest("Brand not found");
  if (clean.vatPercent < 0 || clean.vatPercent > 100) throw apiError.badRequest("VAT must be between 0 and 100");
  if (clean.purchasePrice < 0 || clean.sellingPrice < 0) throw apiError.badRequest("Prices can't be negative");
  await checkBarcode(req.storeId, clean.barcode, existingId ? [existingId] : []);
  return clean;
};

/** Fields every variant takes from its parent. */
const SHARED = ["name", "categoryId", "subCategoryId", "brandId", "unitId", "vatPercent", "trackSerial", "serialType", "warrantyMonths", "warrantyDays", "warrantyBy", "warrantyNote"];
const shared = (p) => Object.fromEntries(SHARED.map((k) => [k, p[k]]));

/** One variant line from the body: { id?, variantName, barcode, purchasePrice, sellingPrice, status, initialStock } */
const variantFields = (v, parent) => {
  const variantName = String(v.variantName || "").trim();
  if (!variantName) throw apiError.badRequest("Every variant needs a name, e.g. XL / Red");
  return {
    variantName,
    barcode: v.barcode ? String(v.barcode).trim() : null,
    purchasePrice: v.purchasePrice !== undefined && v.purchasePrice !== null && v.purchasePrice !== "" ? r2(v.purchasePrice) : parent.purchasePrice,
    sellingPrice: v.sellingPrice !== undefined && v.sellingPrice !== null && v.sellingPrice !== "" ? r2(v.sellingPrice) : parent.sellingPrice,
    status: v.status === "inactive" ? "inactive" : "active",
  };
};

/**
 * Opening stock of a new product or variant from its body: { quantity, serials }. The stock of an IMEI product is its
 * `serials` ("IMEI" or { serial, serial2 }), one for each unit; createStock checks them like in a stock entry.
 */
const openingOf = (x, trackSerial) => {
  const quantity = Number(x.initialStock) || 0;
  if (!trackSerial) return { quantity };
  const serials = Array.isArray(x.serials) ? x.serials : [];
  if (quantity > 0 && quantity !== serials.length) throw apiError.badRequest("Enter one IMEI / serial for each unit of the opening stock");
  return { quantity: serials.length, serials };
};

/** The stock entry line of a product's opening stock, at its own prices. */
const openingLine = (product, opening) => ({ productId: product.id, quantity: opening.quantity, purchasePrice: product.purchasePrice, sellingPrice: product.sellingPrice, vatPercent: product.vatPercent, ...(opening.serials ? { serials: opening.serials } : {}) });

const checkOpeningPrices = (vList) =>
  vList.forEach((v) => {
    if (v.opening?.quantity > 0 && !(v.sellingPrice > 0)) throw apiError.badRequest(`${v.variantName}: enter a selling price for the opening stock`);
  });

const checkVariantList = async (storeId, list, exceptIds) => {
  const names = new Set();
  const codes = new Set();
  list.forEach((v) => {
    const k = v.variantName.toLowerCase();
    if (names.has(k)) throw apiError.badRequest(`Variant "${v.variantName}" is there twice`);
    names.add(k);
    if (v.barcode) {
      if (codes.has(v.barcode)) throw apiError.badRequest(`Barcode ${v.barcode} is used by two variants`);
      codes.add(v.barcode);
    }
  });
  for (const v of list) await checkBarcode(storeId, v.barcode, exceptIds);
};

/**
 * Create a product. `initialStock` > 0 also posts an "Opening stock" stock entry (no supplier)
 * at the product's default purchase / selling price.
 * With `variants: [...]` (shop option "variants") the product becomes a parent and each variant a
 * product of its own (own barcode, prices and stock); `initialStock` then goes per variant.
 * An IMEI product's opening stock comes with its `serials`, one per unit.
 */
exports.createProduct = async (req, res, next) => {
  try {
    const clean = await productFields(req);
    const image = imageFromBody(req.body.image, "products");
    const variants = Array.isArray(req.body.variants) ? req.body.variants : [];
    const store = await prisma.store.findUnique({ where: { id: req.storeId }, select: { useVariants: true, useSerials: true } });
    if (variants.length && !store.useVariants) throw apiError.badRequest("Turn on product variants in Settings first");
    if (clean.trackSerial && !store.useSerials) throw apiError.badRequest("Turn on IMEI / serial numbers in Settings first");
    const own = variants.length ? { quantity: 0 } : openingOf(req.body, clean.trackSerial);
    if (own.quantity > 0 && !(clean.sellingPrice > 0)) throw apiError.badRequest("Enter a selling price for the opening stock");
    const vList = variants.map((v) => ({ ...variantFields(v, clean), opening: openingOf(v, clean.trackSerial) }));
    if (variants.length) await checkVariantList(req.storeId, vList, []);
    checkOpeningPrices(vList);

    // the photo file is written first; if saving the product fails it is deleted again
    const product = await withUpload("products", req.storeId, image || undefined, null, (imagePath) => stockTransaction(ctxOf(req), async (work) => {
      const n = await nextCounter(work.tx, work.ctx, "PRD");
      const code = `P${String(n).padStart(3, "0")}`;
      const created = await work.tx.product.create({
        data: { ...tenant(req), ...clean, ...(vList.length ? { hasVariants: true, barcode: null } : {}), ...(imagePath ? { imagePath } : {}), code, createdById: req.user.id },
      });
      const opening = [];
      if (own.quantity > 0) opening.push(openingLine(created, own));
      let i = 0;
      for (const v of vList) {
        i += 1;
        const variant = await work.tx.product.create({
          data: {
            ...tenant(req),
            ...shared(clean),
            parentId: created.id,
            variantName: v.variantName,
            barcode: v.barcode,
            purchasePrice: v.purchasePrice,
            sellingPrice: v.sellingPrice,
            status: v.status,
            code: `${code}-${i}`,
            createdById: req.user.id,
          },
        });
        if (v.opening.quantity > 0) opening.push(openingLine(variant, v.opening));
      }
      if (opening.length) await createStock(work, { date: dayjs(), remark: "Opening stock", lines: opening });
      return created;
    }));

    return res.status(201).json({ status: "success", message: vList.length ? `Product created with ${vList.length} variants` : "Product created", data: product });
  } catch (error) {
    logger.error(`Product creation error: ${error.message}`);
    next(error);
  }
};

/** Units of a product (and of its variants) in hand: in store + out with SR / delivery men. */
const unitsInHand = async (storeId, productIds) => {
  const agg = await prisma.stockSummary.aggregate({ where: { storeId, productId: { in: productIds } }, _sum: { stockQuantity: true, issuedQuantity: true } });
  return r3(Number(agg._sum.stockQuantity || 0) + Number(agg._sum.issuedQuantity || 0));
};

/**
 * Edit a product. For a parent, the shared fields (name, category, brand, unit, VAT, IMEI, warranty)
 * go to every variant too; `variants: [...]` edits variants (with id) and adds new ones (without id, with their
 * opening stock like in createProduct).
 */
exports.updateProduct = async (req, res, next) => {
  try {
    const id = req.params.id;
    const existing = await prisma.product.findFirst({ where: { id, storeId: req.storeId } });
    if (!existing) throw apiError.notFound("Product not found");
    if (existing.parentId) throw apiError.badRequest("Edit a variant from its main product");
    const clean = await productFields(req, existing);
    const image = imageFromBody(req.body.image, "products");
    const kids = existing.hasVariants ? await prisma.product.findMany({ where: { storeId: req.storeId, parentId: id }, orderBy: { code: "asc" } }) : [];
    const family = [id, ...kids.map((k) => k.id)];

    // stock is counted in the product's unit: changing it would turn 100 kg into 100 gram
    if (clean.unitId !== existing.unitId && (await unitsInHand(req.storeId, family)) > 0) {
      throw apiError.badRequest("This product has stock, so its unit can't be changed. Sell or adjust the stock to 0 first, or make a new product.");
    }

    // IMEI tracking can start any time (IMEI is optional: stock already in the shop is units without one), but not
    // while units are out with an SR / delivery man (IMEI products are sold from POS only); it stops when no IMEI unit is in stock
    if (clean.trackSerial !== existing.trackSerial) {
      const store = await prisma.store.findUnique({ where: { id: req.storeId }, select: { useSerials: true } });
      if (clean.trackSerial && !store.useSerials) throw apiError.badRequest("Turn on IMEI / serial numbers in Settings first");
      if (clean.trackSerial) {
        const agg = await prisma.stockSummary.aggregate({ where: { storeId: req.storeId, productId: { in: family } }, _sum: { stockQuantity: true, issuedQuantity: true } });
        if (Number(agg._sum.issuedQuantity || 0) > 0) throw apiError.badRequest("Some of this product is out with an SR / delivery man. Settle that sales out first, then turn IMEI tracking on.");
        const inStock = Number(agg._sum.stockQuantity || 0);
        if (!Number.isInteger(Math.round(inStock * 1000) / 1000)) throw apiError.badRequest("This product's stock is not in whole units, so IMEI tracking can't be turned on");
      }
      if (!clean.trackSerial && (await prisma.serialNumber.count({ where: { storeId: req.storeId, productId: { in: family }, status: "in_stock" } }))) {
        throw apiError.badRequest("IMEI units of this product are still in stock, so tracking can't be turned off");
      }
    }

    const variants = Array.isArray(req.body.variants) ? req.body.variants : null;
    let vList = [];
    if (variants) {
      if (!existing.hasVariants && variants.length) {
        const store = await prisma.store.findUnique({ where: { id: req.storeId }, select: { useVariants: true } });
        if (!store.useVariants) throw apiError.badRequest("Turn on product variants in Settings first");
        if ((await unitsInHand(req.storeId, [id])) > 0) throw apiError.badRequest("This product has stock. Variants can only be added to a product without stock; make a new product with variants instead.");
      }
      vList = variants.map((v) => ({ id: v.id || null, ...variantFields(v, clean), opening: v.id ? null : openingOf(v, clean.trackSerial) }));
      checkOpeningPrices(vList);
      if (vList.some((v) => v.id && !kids.some((k) => k.id === v.id))) throw apiError.badRequest("Variant not found");
      const keepNames = kids.filter((k) => !vList.some((v) => v.id === k.id)).map((k) => ({ variantName: k.variantName, barcode: k.barcode }));
      await checkVariantList(req.storeId, [...vList, ...keepNames], family);
    }

    // a new photo replaces the old file (deleted once the product is saved); null removes the photo
    // new variants with opening stock are saved together with their stock entry, in the shop's stock transaction
    const withStock = vList.some((v) => v.opening?.quantity > 0);
    const inTransaction = (fn) => (withStock ? stockTransaction(ctxOf(req), (work) => fn(work.tx, work)) : prisma.$transaction((tx) => fn(tx)));
    const product = await withUpload("products", req.storeId, image, existing.imagePath, (imagePath) => inTransaction(async (tx, work) => {
      const opening = [];
      const isParent = existing.hasVariants || vList.length > 0;
      const photo = imagePath === undefined ? {} : { imagePath };
      const saved = await tx.product.update({ where: { id }, data: { ...clean, ...photo, ...(isParent ? { hasVariants: true, barcode: null } : {}) } });
      if (kids.length) await tx.product.updateMany({ where: { storeId: req.storeId, parentId: id }, data: shared(clean) });
      let n = kids.length;
      for (const v of vList) {
        if (v.id) {
          await tx.product.update({ where: { id: v.id }, data: { variantName: v.variantName, barcode: v.barcode, purchasePrice: v.purchasePrice, sellingPrice: v.sellingPrice, status: v.status } });
        } else {
          n += 1;
          let code = `${existing.code}-${n}`;
          while (await tx.product.findFirst({ where: { storeId: req.storeId, code }, select: { id: true } })) code = `${existing.code}-${(n += 1)}`;
          const variant = await tx.product.create({
            data: { ...tenant(req), ...shared(clean), parentId: id, variantName: v.variantName, barcode: v.barcode, purchasePrice: v.purchasePrice, sellingPrice: v.sellingPrice, status: v.status, code, createdById: req.user.id },
          });
          if (v.opening.quantity > 0) opening.push(openingLine(variant, v.opening));
        }
      }
      if (opening.length) await createStock(work, { date: dayjs(), remark: "Opening stock", lines: opening });
      return saved;
    }));
    return res.status(200).json({ status: "success", message: "Product updated", data: product });
  } catch (error) {
    logger.error(`Product update error: ${error.message}`);
    next(error);
  }
};

/** Before deleting: { canDelete, reasons: [{ kind, count, refs }], removes: { variants, openingStock, openingQty } }. */
exports.checkDeleteProduct = async (req, res, next) => {
  try {
    const check = await productDeleteCheck(prisma, req.storeId, req.params.id);
    if (!check) throw apiError.notFound("Product not found");
    const { canDelete, reasons, removes } = check;
    return res.status(200).json({ status: "success", data: { canDelete, reasons, removes } });
  } catch (error) {
    next(error);
  }
};

/** Delete a product (or one variant) that nothing uses; see utils/productDelete.js for what stops it. */
exports.deleteProduct = async (req, res, next) => {
  try {
    const data = await deleteProduct(ctxOf(req), req.params.id);
    logger.info(`Product ${data.code} (${data.id}) deleted by ${req.user.id}`);
    return res.status(200).json({ status: "success", message: "Product deleted", data });
  } catch (error) {
    logger.error(`Product delete error: ${error.message}`);
    next(error);
  }
};

/* ---------------- categories / brands / units ---------------- */
const MASTER = {
  categories: { model: "category", field: "categoryId", label: "Category" },
  subcategories: { model: "subCategory", field: "subCategoryId", label: "Sub category" },
  brands: { model: "brand", field: "brandId", label: "Brand" },
  units: { model: "unit", field: "unitId", label: "Unit" },
};

const masterOf = (kind) => {
  const m = MASTER[kind];
  if (!m) throw apiError.notFound("Unknown list");
  return m;
};

/** Case-insensitive duplicate name check (a sub category: within its category). */
const checkMasterName = async (m, storeId, name, exceptId, categoryId) => {
  const dup = await prisma[m.model].findFirst({
    where: { storeId, ...(categoryId ? { categoryId } : {}), name: { equals: name, mode: "insensitive" }, ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { id: true },
  });
  if (dup) throw apiError.conflict(categoryId ? `${m.label} "${name}" is already under this category` : `${m.label} "${name}" already exists`);
};

/**
 * The category a sub category goes under (sub categories only). Left out on an edit, it stays. A sub category
 * with products can't move: those products are in its old category.
 */
const subCategoryParent = async (req, existing) => {
  const given = req.body.categoryId;
  if (given === undefined && existing) return existing.categoryId;
  if (!given) throw apiError.badRequest("Select the category it goes under");
  const cat = await prisma.category.findFirst({ where: { id: String(given), storeId: req.storeId }, select: { id: true } });
  if (!cat) throw apiError.badRequest("Category not found");
  if (existing && cat.id !== existing.categoryId) {
    const used = await prisma.product.count({ where: { storeId: req.storeId, subCategoryId: existing.id } });
    if (used) throw apiError.badRequest(`Used by ${used} product(s), so it can't move to another category. Make a new sub category there instead.`);
  }
  return cat.id;
};

exports.getMasters = async (req, res, next) => {
  try {
    const m = masterOf(req.params.kind);
    const [list, counts] = await Promise.all([
      prisma[m.model].findMany({
        where: { storeId: req.storeId },
        orderBy: { name: "asc" },
        ...(m.model === "subCategory" ? { include: { category: { select: { name: true } } } } : {}),
      }),
      prisma.product.groupBy({ by: [m.field], where: { storeId: req.storeId }, _count: { _all: true } }),
    ]);
    const data = list.map(({ category, ...x }) => ({
      ...x,
      ...(category ? { categoryName: category.name } : {}),
      productCount: counts.find((c) => c[m.field] === x.id)?._count._all || 0,
    }));
    return res.status(200).json({ status: "success", data });
  } catch (error) {
    logger.error(`Master list error: ${error.message}`);
    next(error);
  }
};

/**
 * The mapping of a unit (units only): `code` in the body is a standard unit (kg, pcs …) or "" / null for a plain
 * unit (Box, Bag …). A new unit must say which – nothing is guessed from its name, and the name is saved as
 * typed. Left out on an edit, the mapping stays. One unit per standard unit, and a unit whose products have
 * stock keeps its mapping (the stock is counted in it).
 */
const unitCode = async (req, name, existing) => {
  const given = req.body.code;
  if (given === undefined) {
    if (existing) return existing.code;
    throw apiError.badRequest("Choose the unit's mapping: a standard unit, or a plain unit with no conversion");
  }
  const code = given ? String(given) : null;
  if (code && !standardUnit(code)) throw apiError.badRequest("Unknown standard unit");
  const clash = code && (await prisma.unit.findFirst({ where: { storeId: req.storeId, code, ...(existing ? { id: { not: existing.id } } : {}) }, select: { name: true } }));
  if (clash) throw apiError.conflict(`Unit "${clash.name}" is already mapped to ${standardUnit(code).name}`);
  if (existing?.code && code !== existing.code) {
    const ids = (await prisma.product.findMany({ where: { storeId: req.storeId, unitId: existing.id }, select: { id: true } })).map((p) => p.id);
    if (ids.length && (await unitsInHand(req.storeId, ids)) > 0) {
      throw apiError.badRequest(`Products in "${existing.name}" have stock, so it stays ${standardUnit(existing.code).name}`);
    }
  }
  return code;
};

exports.createMaster = async (req, res, next) => {
  try {
    const m = masterOf(req.params.kind);
    const name = String(req.body.name || "").trim();
    if (!name) throw apiError.badRequest("Name is required");
    const extra = {};
    if (m.model === "subCategory") {
      const store = await prisma.store.findUnique({ where: { id: req.storeId }, select: { useSubCategories: true } });
      if (!store.useSubCategories) throw apiError.badRequest("Turn on sub categories in Settings first");
      extra.categoryId = await subCategoryParent(req, null);
    }
    await checkMasterName(m, req.storeId, name, null, extra.categoryId);
    if (m.model === "unit") extra.code = await unitCode(req, name, null);
    const item = await prisma[m.model].create({ data: { ...tenant(req), name, ...extra } });
    return res.status(201).json({ status: "success", message: `${m.label} created`, data: item });
  } catch (error) {
    logger.error(`Master creation error: ${error.message}`);
    next(error);
  }
};

exports.updateMaster = async (req, res, next) => {
  try {
    const m = masterOf(req.params.kind);
    const id = req.params.id;
    const name = String(req.body.name || "").trim();
    if (!name) throw apiError.badRequest("Name is required");
    const existing = await prisma[m.model].findFirst({ where: { id, storeId: req.storeId } });
    if (!existing) throw apiError.notFound(`${m.label} not found`);
    const extra = {};
    if (m.model === "subCategory") extra.categoryId = await subCategoryParent(req, existing);
    await checkMasterName(m, req.storeId, name, id, extra.categoryId);
    if (m.model === "unit") extra.code = await unitCode(req, name, existing);
    const item = await prisma[m.model].update({ where: { id }, data: { name, ...extra } });
    return res.status(200).json({ status: "success", message: `${m.label} updated`, data: item });
  } catch (error) {
    logger.error(`Master update error: ${error.message}`);
    next(error);
  }
};

exports.deleteMaster = async (req, res, next) => {
  try {
    const m = masterOf(req.params.kind);
    const id = req.params.id;
    if (!(await prisma[m.model].findFirst({ where: { id, storeId: req.storeId } }))) throw apiError.notFound(`${m.label} not found`);
    const used = await prisma.product.count({ where: { storeId: req.storeId, [m.field]: id } });
    if (used) throw apiError.badRequest(`Used by ${used} product(s). Move them first.`);
    await prisma[m.model].delete({ where: { id } });
    return res.status(200).json({ status: "success", message: `${m.label} deleted`, data: null });
  } catch (error) {
    logger.error(`Master delete error: ${error.message}`);
    next(error);
  }
};
