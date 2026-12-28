/**
 * Kinds of shop the app is made for. The client has the same keys (src/shopTypes.js) with the labels,
 * the words it uses for "category" / "brand" and the setup suggestions.
 * `options` are the shop options a new shop of that kind starts with.
 */
const SHOP_TYPES = {
  mobile: { useSerials: true, useWarranty: true },
  gadget: { useSerials: true, useWarranty: true },
  computer: { useSerials: true, useWarranty: true },
  electronics: { useSerials: true, useWarranty: true },
  electrical: { useWarranty: true },
  clothing: { useVariants: true },
  footwear: { useVariants: true },
  bags: {},
  kids: { useVariants: true, useExpiry: true },
  sports: { useVariants: true },
  cosmetics: { useExpiry: true },
  stationery: {},
  bookshop: {},
  toys: {},
  auto: {},
  pet: { useExpiry: true },
  agro: { useExpiry: true },
  pharmacy: { useExpiry: true },
  furniture: {},
  grocery: { useUnitConversion: true, useExpiry: true },
  building: { useUnitConversion: true },
  other: {},
};

const isShopType = (k) => Object.prototype.hasOwnProperty.call(SHOP_TYPES, k);

/** Options a new shop of this kind starts with. */
const typeOptions = (k) => ({
  useVariants: !!SHOP_TYPES[k]?.useVariants,
  useSerials: !!SHOP_TYPES[k]?.useSerials,
  useWarranty: !!SHOP_TYPES[k]?.useWarranty,
  useUnitConversion: !!SHOP_TYPES[k]?.useUnitConversion,
  useSubCategories: !!SHOP_TYPES[k]?.useSubCategories, // off for every kind: the owner turns it on when needed
  useExpiry: !!SHOP_TYPES[k]?.useExpiry, // kinds that sell dated goods (food, medicine, cosmetics …)
});

/** Trimmed text or null, cut to `max` characters. */
const cleanText = (v, max = 60) => {
  const s = String(v ?? "").trim().replace(/\s+/g, " ");
  return s ? s.slice(0, max) : null;
};

module.exports = { SHOP_TYPES, isShopType, typeOptions, cleanText };
