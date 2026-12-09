/**
 * Standard units for the shop option "unit conversion" (Store.useUnitConversion).
 * The client has the same list in src/utils/units.js – keep the two in step.
 *
 * A product keeps its stock in its own unit (Product.unitId). When that unit is mapped to a standard unit
 * (Unit.code), the product can also be bought and sold in the other units of the same group:
 * kg ↔ gram ↔ ton, litre ↔ ml, pcs ↔ dozen. Only fixed, universal conversions – never "1 box = 6 pcs".
 * `toBase` is the size of the unit in its group's base (kg, litre, pcs, metre, square metre).
 *
 * The mapping is always chosen by a person (unit list, setup assistant) – never guessed from a unit's name.
 */
const STANDARD_UNITS = [
  // weight
  { code: "g", group: "weight", toBase: 0.001, name: "Gram" },
  { code: "kg", group: "weight", toBase: 1, name: "Kg" },
  { code: "quintal", group: "weight", toBase: 100, name: "Quintal" },
  { code: "ton", group: "weight", toBase: 1000, name: "Ton" },
  // volume
  { code: "ml", group: "volume", toBase: 0.001, name: "ml" },
  { code: "l", group: "volume", toBase: 1, name: "Litre" },
  // count
  { code: "pcs", group: "count", toBase: 1, name: "Pcs" },
  { code: "hali", group: "count", toBase: 4, name: "Hali" },
  { code: "dozen", group: "count", toBase: 12, name: "Dozen" },
  { code: "gross", group: "count", toBase: 144, name: "Gross" },
  // length
  { code: "mm", group: "length", toBase: 0.001, name: "mm" },
  { code: "cm", group: "length", toBase: 0.01, name: "cm" },
  { code: "inch", group: "length", toBase: 0.0254, name: "Inch" },
  { code: "ft", group: "length", toBase: 0.3048, name: "Feet" },
  { code: "rft", group: "length", toBase: 0.3048, name: "Rft" },
  { code: "yard", group: "length", toBase: 0.9144, name: "Yard" },
  { code: "m", group: "length", toBase: 1, name: "Meter" },
  // area
  { code: "sqinch", group: "area", toBase: 0.00064516, name: "Sq inch" },
  { code: "sqft", group: "area", toBase: 0.09290304, name: "Sqft" },
  { code: "sqm", group: "area", toBase: 1, name: "Sqm" },
];

/** Units a shop gets when it turns unit conversion on (the rest can be added from the unit list). */
const CORE_UNITS = ["pcs", "kg", "g", "l", "ml", "dozen"];

const BY_CODE = new Map(STANDARD_UNITS.map((u) => [u.code, u]));
const norm = (s) => String(s || "").trim().toLowerCase();

const standardUnit = (code) => BY_CODE.get(code) || null;

/** 1 `fromCode` = this many `toCode` (6 decimals), or null when they are not the same kind. */
const factorOf = (fromCode, toCode) => {
  const a = BY_CODE.get(fromCode);
  const b = BY_CODE.get(toCode);
  if (!a || !b || a.group !== b.group) return null;
  return Math.round((a.toBase / b.toBase) * 1e6) / 1e6;
};

/**
 * Can a product stocked in `baseCode` be bought / sold in `code`? Same group, and a unit smaller than the
 * stock unit only when it is a whole number of thousandths of it (quantities keep 3 decimals):
 * kg → gram yes, dozen → pcs no (1 pcs = 0.0833… dozen).
 */
const canUse = (baseCode, code) => {
  const f = factorOf(code, baseCode);
  if (f === null) return false;
  if (f >= 1) return true;
  const milli = f * 1000;
  return Math.abs(milli - Math.round(milli)) < 1e-6;
};

/** The units a product stocked in `baseCode` can be bought / sold in (its own unit first). */
const unitsFor = (baseCode) => {
  const base = BY_CODE.get(baseCode);
  if (!base) return [];
  return [base, ...STANDARD_UNITS.filter((u) => u.code !== baseCode && canUse(baseCode, u.code))].map((u) => ({
    code: u.code,
    name: u.name,
    factor: factorOf(u.code, baseCode),
  }));
};

/**
 * Adds the core units (Pcs, Kg, Gram, Litre, ml, Dozen) the shop is missing, each already mapped. A code the
 * shop has mapped, or a name it already uses (mapped or not), is left alone: existing units are never touched –
 * the owner maps them in the unit list. Runs when the shop turns unit conversion on. Returns how many were added.
 */
const addCoreUnits = async (tx, tenant) => {
  const units = await tx.unit.findMany({ where: { storeId: tenant.storeId }, select: { name: true, code: true } });
  const taken = new Set(units.filter((u) => u.code).map((u) => u.code));
  const names = new Set(units.map((u) => norm(u.name)));
  let added = 0;
  for (const code of CORE_UNITS) {
    const std = BY_CODE.get(code);
    if (taken.has(code) || names.has(norm(std.name))) continue;
    await tx.unit.create({ data: { ...tenant, name: std.name, code } });
    added += 1;
  }
  return added;
};

/**
 * For sales and stock entries that name another unit: loads the shop option and the shop's unit codes once.
 * `conv.of(product, code, label)` → { code, name, factor } (1 `code` = factor product units), or throws `fail`.
 * `kept` (optional): the line already had this unit (an edited sale): it stays usable after the shop turned
 * the option off, so old sales sold in gram / dozen can still be edited.
 */
const loadConverter = async (tx, storeId, fail) => {
  const [store, units] = await Promise.all([
    tx.store.findUnique({ where: { id: storeId }, select: { useUnitConversion: true } }),
    tx.unit.findMany({ where: { storeId }, select: { id: true, code: true } }),
  ]);
  const codeOf = new Map(units.map((u) => [u.id, u.code]));
  return {
    on: !!store?.useUnitConversion,
    baseCode: (product) => codeOf.get(product?.unitId) || null,
    of(product, code, label, kept = false) {
      if (!store?.useUnitConversion && !kept) fail("Unit conversion is off for this shop. Turn it on in Settings.");
      const std = BY_CODE.get(code);
      if (!std) fail(`${label}: unknown unit`);
      if (product?.trackSerial) fail(`${label}: IMEI / serial products are counted one by one`);
      const base = codeOf.get(product?.unitId);
      if (!base || !canUse(base, code)) fail(`${label} can't be counted in ${std.name}`);
      return { code, name: std.name, factor: factorOf(code, base) };
    },
  };
};

module.exports = { STANDARD_UNITS, CORE_UNITS, standardUnit, factorOf, canUse, unitsFor, addCoreUnits, loadConverter };
