const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const apiError = require("../../utils/apiError");
const { logger } = require("../../utils/logger");
const { sniffImage } = require("../../utils/uploads");

/**
 * কিস্তি identity pictures (customer photo, NID front / back, guarantor NID).
 * These are personal documents, so unlike product photos they are NOT under uploads/ (which is served to
 * anyone with the link): they live in private/installment/<storeId>/ and are sent only through
 * GET /api/v1/installment/:id/docs/:key to a signed-in user who may view installments.
 * The plan keeps only the file name per key (InstallmentPlan.docs). Keep private/ on persistent disk and in backups.
 */
const ROOT = path.resolve(__dirname, "../../../private/installment");
const MAX_BYTES = 200 * 1024;
const EXT = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const MIME = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };

const safeId = (id) => /^[A-Za-z0-9_-]+$/.test(String(id || ""));
const dirOf = (storeId) => {
  if (!safeId(storeId)) throw new Error("Bad store id");
  return path.join(ROOT, String(storeId));
};

/** data: URL → { data, mime } (JPEG / PNG / WEBP, read from the bytes), or throws a 400. */
const pictureFromBody = (v) => {
  const m = /^data:image\/[\w.+-]+;base64,([A-Za-z0-9+/=]+)$/.exec(String(v || ""));
  const data = m ? Buffer.from(m[1], "base64") : null;
  const mime = data && data.length ? sniffImage(data) : null;
  if (!mime) throw apiError.badRequest("The picture could not be read. Pick a JPG, PNG or WEBP picture.");
  if (data.length > MAX_BYTES) throw apiError.badRequest("The picture is too big. Pick it again so it is made smaller.");
  return { data, mime };
};

/** Writes a picture, returns its file name. */
const saveDoc = async (storeId, img) => {
  const dir = dirOf(storeId);
  await fs.promises.mkdir(dir, { recursive: true });
  const name = `${Date.now().toString(36)}-${crypto.randomBytes(8).toString("hex")}.${EXT[img.mime]}`;
  await fs.promises.writeFile(path.join(dir, name), img.data);
  return name;
};

const fileOf = (storeId, name) => {
  if (!/^[a-z0-9]+-[a-f0-9]+\.(jpg|png|webp)$/.test(String(name || ""))) return null;
  return path.join(dirOf(storeId), name);
};

const removeDoc = async (storeId, name) => {
  const file = fileOf(storeId, name);
  if (!file) return;
  try {
    await fs.promises.unlink(file);
  } catch (e) {
    if (e.code !== "ENOENT") logger.warn(`Could not delete installment picture ${name}: ${e.message}`);
  }
};

/** { file, mime } of a saved picture, or null. */
const docFile = (storeId, name) => {
  const file = fileOf(storeId, name);
  if (!file || !fs.existsSync(file)) return null;
  return { file, mime: MIME[path.extname(file).slice(1)] };
};

/** Deletes a shop's installment pictures (shop deleted / data wiped). */
const removeStoreDocs = async (storeId) => {
  if (!safeId(storeId)) return;
  await fs.promises.rm(dirOf(storeId), { recursive: true, force: true }).catch(() => {});
};

module.exports = { ROOT, MAX_BYTES, pictureFromBody, saveDoc, removeDoc, docFile, removeStoreDocs };
