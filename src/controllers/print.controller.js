const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { logger } = require("../utils/logger");
const apiError = require("../utils/apiError");

/**
 * Direct printing (client Settings › Printer) goes through QZ Tray, a small program on the shop's computer.
 * QZ Tray asks "Allow this website?" unless each request is signed with a certificate it trusts. The platform
 * keeps one certificate for all shops:
 *   QZ_CERT_FILE        – the public certificate (PEM). Shops put a copy in QZ Tray's folder as override.crt.
 *   QZ_PRIVATE_KEY_FILE – its private key (PEM). Never leaves the server.
 * Paths are absolute or relative to the server folder. Without them the app still prints directly, but QZ Tray
 * asks "Allow?" each time. The files are read once; a restart reads new ones.
 */
const SERVER_ROOT = path.join(__dirname, "..", "..");
const fromRoot = (p) => (p ? (path.isAbsolute(p) ? p : path.join(SERVER_ROOT, p)) : "");

let files = null;
const qzFiles = () => {
  if (files) return files;
  const certFile = fromRoot(process.env.QZ_CERT_FILE);
  const keyFile = fromRoot(process.env.QZ_PRIVATE_KEY_FILE);
  files = { cert: "", key: "" };
  if (!certFile || !keyFile) return files;
  try {
    files = { cert: fs.readFileSync(certFile, "utf8"), key: fs.readFileSync(keyFile, "utf8") };
  } catch (e) {
    logger.error(`QZ Tray certificate could not be read: ${e.message}`);
  }
  return files;
};

/** The public certificate ('' when direct printing is not set up on this server). */
exports.getQzCert = (req, res) => {
  const { cert, key } = qzFiles();
  return res.status(200).json({ status: "success", data: { cert: cert && key ? cert : "" } });
};

/** Signs what QZ Tray sends (a SHA-256 hash of the call, 64 hex characters) with the private key. */
exports.signQz = (req, res, next) => {
  try {
    const request = req.body?.request;
    if (typeof request !== "string" || !request || request.length > 512) throw apiError.badRequest("Nothing to sign");
    const { cert, key } = qzFiles();
    if (!cert || !key) throw apiError.notFound("Direct printing is not set up on the server");
    const signature = crypto.createSign("RSA-SHA512").update(request).sign(key, "base64");
    return res.status(200).json({ status: "success", data: { signature } });
  } catch (e) {
    next(e);
  }
};
