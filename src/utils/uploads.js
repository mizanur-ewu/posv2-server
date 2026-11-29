/**
 * Uploaded pictures are kept as files on the server:
 *
 *   uploads/products/<storeId>/<file>   product photos
 *   uploads/logo/<storeId>/<file>       shop logos
 *   uploads/user/<storeId>/<file>       user photos
 *
 * The browser makes every picture small before it is sent (as a data: URL in the JSON body); here the bytes
 * are checked (JPEG / PNG / WEBP only, read from the file itself) and written under a new random name, so a
 * changed picture gets a new address and browsers may cache each file for good. The database keeps the
 * public path ("/uploads/products/<storeId>/<file>"), served under the API base (/api/v1/uploads/...).
 * One folder per shop, so deleting or resetting a shop removes its files with it.
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const apiError = require("./apiError");
const { logger } = require("./logger");

const UPLOAD_ROOT = path.resolve(__dirname, "../../uploads");
const FOLDERS = ["products", "logo", "user"];

/** Largest file accepted per folder (the browser aims a little lower). */
const MAX_BYTES = { products: 20 * 1024, logo: 60 * 1024, user: 25 * 1024 };
const LABEL = { products: "photo", logo: "logo", user: "photo" };
const EXT = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

/** Makes uploads/ and its sub folders (on start). */
const ensureUploadDirs = () => FOLDERS.forEach((f) => fs.mkdirSync(path.join(UPLOAD_ROOT, f), { recursive: true }));

/** The file type from its first bytes (what the browser said is not trusted). */
const sniffImage = (b) => {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length > 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
};

/**
 * A picture field of a request body: undefined = leave it as it is, null / "" = remove it,
 * "data:image/…;base64,…" = a new picture. Returns undefined, null or { data, mime }.
 * A saved path sent back unchanged ("/uploads/…") also means "leave it".
 */
const imageFromBody = (v, folder) => {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  if (String(v).startsWith("/uploads/")) return undefined;
  const label = LABEL[folder];
  const m = /^data:image\/[\w.+-]+;base64,([A-Za-z0-9+/=]+)$/.exec(String(v));
  const data = m ? Buffer.from(m[1], "base64") : null;
  const mime = data && data.length ? sniffImage(data) : null;
  if (!mime) throw apiError.badRequest(`The ${label} could not be read. Pick a JPG, PNG or WEBP picture.`);
  if (data.length > MAX_BYTES[folder]) {
    throw apiError.badRequest(`The ${label} is too big (${Math.ceil(data.length / 1024)} KB). Pick it again so it is made smaller.`);
  }
  return { data, mime };
};

/** Absolute file of a public path, or null when the path is not inside uploads/. */
const fileOf = (publicPath) => {
  if (!publicPath || !String(publicPath).startsWith("/uploads/")) return null;
  const abs = path.resolve(UPLOAD_ROOT, String(publicPath).slice("/uploads/".length));
  return abs.startsWith(UPLOAD_ROOT + path.sep) ? abs : null;
};

/** Writes a picture (from imageFromBody) for a shop; returns its public path. */
const saveUpload = async (folder, storeId, img) => {
  if (!FOLDERS.includes(folder)) throw new Error(`Unknown upload folder ${folder}`);
  const dir = path.join(UPLOAD_ROOT, folder, String(storeId));
  await fs.promises.mkdir(dir, { recursive: true });
  const name = `${Date.now().toString(36)}-${crypto.randomBytes(6).toString("hex")}.${EXT[img.mime]}`;
  await fs.promises.writeFile(path.join(dir, name), img.data);
  return `/uploads/${folder}/${storeId}/${name}`;
};

/** Deletes saved pictures by public path; a missing file is fine, nothing outside uploads/ is touched. */
const removeUploads = async (...paths) => {
  for (const p of paths.flat()) {
    const file = fileOf(p);
    if (!file) continue;
    try {
      await fs.promises.unlink(file);
    } catch (e) {
      if (e.code !== "ENOENT") logger.warn(`Could not delete upload ${p}: ${e.message}`);
    }
  }
};

/** Deletes a shop's upload folders (all, or only the given ones), e.g. when the shop or its data is deleted. */
const removeStoreUploads = async (storeId, folders = FOLDERS) => {
  if (!storeId || /[\\/.]/.test(String(storeId))) return;
  for (const f of folders) {
    try {
      await fs.promises.rm(path.join(UPLOAD_ROOT, f, String(storeId)), { recursive: true, force: true });
    } catch (e) {
      logger.warn(`Could not delete uploads/${f}/${storeId}: ${e.message}`);
    }
  }
};

/**
 * Saves a new picture, runs `work(path)` (the database change), then deletes the picture it replaced.
 * If the work fails the new file is deleted again, so no stray files are left.
 * `img`: from imageFromBody (undefined = no change → work(undefined)).
 */
const withUpload = async (folder, storeId, img, oldPath, work) => {
  if (img === undefined) return work(undefined);
  const newPath = img ? await saveUpload(folder, storeId, img) : null;
  let result;
  try {
    result = await work(newPath);
  } catch (e) {
    if (newPath) await removeUploads(newPath);
    throw e;
  }
  if (oldPath && oldPath !== newPath) await removeUploads(oldPath);
  return result;
};

module.exports = { UPLOAD_ROOT, FOLDERS, ensureUploadDirs, sniffImage, imageFromBody, saveUpload, removeUploads, removeStoreUploads, withUpload };
