/**
 * Business owners with several shops.
 * Every shop of a company has its own owner row (User.isOwner, Admin role of that shop), so each shop's
 * data, "created by" names and permissions work as for any shop user. Only the owner row in the main shop
 * has the email / phone to sign in with (the "login row"); the others are reached from the shop picker.
 */

/** The owner rows of a company, one per shop: [{ id, storeId, status, email, phoneKey }]. */
const ownerRows = (client, companyId) =>
  client.user.findMany({ where: { companyId, isOwner: true }, select: { id: true, storeId: true, status: true, email: true, phoneKey: true, password: true, passwordChangedAt: true } });

/** The owner row that signs in (has an email or phone). */
const ownerLoginRow = async (client, companyId) => {
  const rows = await ownerRows(client, companyId);
  return rows.find((r) => r.email || r.phoneKey) || null;
};

/**
 * The shops an owner can open: [{ store, userId }], main shop first then by name.
 * Only shops of the same company with an active owner row are listed.
 */
const ownerShops = async (client, companyId) => {
  const rows = (await ownerRows(client, companyId)).filter((r) => r.status === "active");
  if (!rows.length) return [];
  const stores = await client.store.findMany({ where: { id: { in: rows.map((r) => r.storeId) } } });
  const byStore = new Map(rows.map((r) => [r.storeId, r]));
  return stores
    .map((store) => ({ store, userId: byStore.get(store.id).id, main: !!(byStore.get(store.id).email || byStore.get(store.id).phoneKey) }))
    .sort((a, b) => Number(b.main) - Number(a.main) || a.store.name.localeCompare(b.store.name));
};

module.exports = { ownerRows, ownerLoginRow, ownerShops };
