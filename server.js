// Always this folder's .env, whatever folder the server is started from (otherwise the SMS keys
// and other settings are silently missing while the database, which Prisma loads itself, still works)
require("dotenv").config({ path: require("path").join(__dirname, ".env") });
// Business time zone first: "today", date-only fields and day-wise reports follow it
process.env.TZ = process.env.TZ || "Asia/Dhaka";
require("./src/cron/cronJobs"); // initialize all cron jobs

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const jwt = require("jsonwebtoken");
const { logger } = require("./src/utils/logger");
const apiError = require("./src/utils/apiError");
const { connectDB, prisma } = require("./src/config/db");
const globalErrorHandler = require("./src/middlewares/globalErrorHandler");
const rateLimitHandler = require("./src/utils/rateLimitHandler");
const onePressOneSave = require("./src/middlewares/onePressOneSave");
const compressJson = require("./src/middlewares/compressJson");

const authRoutes = require("./src/routes/auth.routes");
const settingsRoutes = require("./src/routes/settings.routes");
const productRoutes = require("./src/routes/product.routes");
const supplierRoutes = require("./src/routes/supplier.routes");
const stockRoutes = require("./src/routes/stock.routes");
const adjustmentRoutes = require("./src/routes/adjustment.routes");
const discountRoutes = require("./src/routes/discount.routes");
const expenseRoutes = require("./src/routes/expense.routes");
const invoiceRoutes = require("./src/routes/invoice.routes");
const salesReturnRoutes = require("./src/routes/salesReturn.routes");
const dueRoutes = require("./src/routes/due.routes");
const customerRoutes = require("./src/routes/customer.routes");
const employeeRoutes = require("./src/routes/employee.routes");
const salesOrderRoutes = require("./src/routes/salesOrder.routes");
const productIssueRoutes = require("./src/routes/productIssue.routes");
const dashboardRoutes = require("./src/routes/dashboard.routes");
const reportRoutes = require("./src/routes/report.routes");
const platformRoutes = require("./src/routes/platform.routes");
const cashRoutes = require("./src/routes/cash.routes");
const warrantyRoutes = require("./src/routes/warranty.routes");
const couponRoutes = require("./src/routes/coupon.routes");
const campaignRoutes = require("./src/routes/campaign.routes");
const installmentRoutes = require("./src/routes/installment.routes");
const printRoutes = require("./src/routes/print.routes");

const app = express();
// Behind a web server on this machine or network (nginx …): take the visitor's own address from it, so the limits
// below count each visitor, not the web server. An address sent by anyone else is not believed.
app.set("trust proxy", "loopback, linklocal, uniquelocal");

// ======================
// Security Middlewares
// ======================

// 1. Helmet - সিকিউরিটি হেডার
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:"],
      },
    },
    hsts: {
      maxAge: 31536000, // 1 বছর
      includeSubDomains: true,
      preload: true,
    },
    frameguard: { action: "deny" }, // Clickjacking protection
  }),
);

// 2. CORS – ALLOWED_ORIGINS=https://a.com,https://b.com (empty = allow all, for development)
const allowedOrigins = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);
app.use(cors(allowedOrigins.length ? { origin: allowedOrigins } : undefined));
app.use(compressJson);

// Uploaded pictures (uploads/products, uploads/logo, uploads/user – see src/utils/uploads.js). Public on
// purpose: an <img> can't send the sign-in token, and every file has a long random name. A changed picture
// gets a new name, so a file can be cached for good. Served before the rate limiter (a product list loads
// many photos) and only under the API base, so it works wherever the API is put behind a proxy.
const { UPLOAD_ROOT, ensureUploadDirs } = require("./src/utils/uploads");
ensureUploadDirs();
app.use(
  "/api/v1/uploads",
  express.static(UPLOAD_ROOT, {
    index: false,
    dotfiles: "deny",
    fallthrough: false, // a missing file is a plain 404, not the API's JSON error
    maxAge: "365d",
    immutable: true,
    setHeaders: (res) => {
      res.set("Cross-Origin-Resource-Policy", "cross-origin"); // the app runs on another address than the API
      res.set("X-Content-Type-Options", "nosniff");
    },
  }),
);

// 3. Body Parser with Limit (stock entries / sales returns can carry many lines)
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));
// an empty row in a list (lines, payments …) is no row
app.use((req, res, next) => {
  if (req.body && typeof req.body === "object" && !Array.isArray(req.body)) {
    for (const [k, v] of Object.entries(req.body)) if (Array.isArray(v) && v.includes(null)) req.body[k] = v.filter((x) => x !== null);
  }
  next();
});

// 4. Rate Limiter (Brute force + Abuse Protection)
// A signed-in person has a limit of their own: tills behind one internet line (or one mobile operator
// address) don't use up each other's. Without a valid sign-in it counts per address.
const limitKey = (req) => {
  const token = String(req.headers.authorization || "").replace(/^Bearer /, "");
  if (token) {
    try {
      return `user:${jwt.verify(token, process.env.JWT_SECRET).id}`;
    } catch {
      /* not signed in: by address */
    }
  }
  return ipKeyGenerator(req.ip || "");
};
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 3000, // a POS screen refreshes many lists – keep this generous
  keyGenerator: limitKey,
  standardHeaders: true,
  legacyHeaders: false,
  handler: rateLimitHandler,
});

// Auth routes এর জন্য কঠিন লিমিট (Brute force আটকাতে)
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 50, // লগইন এ খুব কম
  handler: rateLimitHandler,
});

app.use("/api/v1/", generalLimiter); // সব API রুটে
// sign-ins that work don't count: many people can sit behind one address of a mobile operator
app.use("/api/v1/auth/login", rateLimit({ windowMs: 15 * 60 * 1000, max: 50, skipSuccessfulRequests: true, handler: rateLimitHandler }));
app.use("/api/v1/auth/signup", authLimiter); // new shops: same strict limit
app.use("/api/v1/auth/forgot", authLimiter); // SMS codes
app.use("/api/v1/auth/reset", authLimiter);

// Logger middleware (passwords, codes, pictures and people's private data are never written to the log, however deep)
const PRIVATE = /password|secret|^code$|token|signature|^nid|nidNo|image|logo|photo|picture|phone|email|address|guarantor/i;
const forLog = (v, depth = 0) => {
  if (Array.isArray(v)) return depth > 5 ? "…" : v.slice(0, 50).map((x) => forLog(x, depth + 1));
  if (v && typeof v === "object") return depth > 5 ? "…" : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, PRIVATE.test(k) && x ? "***" : forLog(x, depth + 1)]));
  return typeof v === "string" && v.length > 300 ? `${v.slice(0, 300)}…` : v;
};
app.use((req, res, next) => {
  logger.info(`${req.method} ${req.originalUrl}`, {
    body: forLog(req.body || {}),
    query: forLog(req.query),
  });
  next();
});

app.get("/", (req, res) => {
  res.status(200).json({
    status: "success",
    message: "Welcome to the POS & Dealer API",
    port: process.env.PORT || 4000,
  });
});

// The same save sent again after a lost answer is not saved twice (the app sends ?rk= with every change)
app.use("/api/v1", onePressOneSave);

// API routes
app.use("/api/v1/auth", authRoutes);
app.use("/api/v1/settings", settingsRoutes);
app.use("/api/v1/product", productRoutes);
app.use("/api/v1/supplier", supplierRoutes);
app.use("/api/v1/stock", stockRoutes);
app.use("/api/v1/adjustment", adjustmentRoutes);
app.use("/api/v1/discount", discountRoutes);
app.use("/api/v1/expense", expenseRoutes);
app.use("/api/v1/invoice", invoiceRoutes);
app.use("/api/v1/salesReturn", salesReturnRoutes);
app.use("/api/v1/due", dueRoutes);
app.use("/api/v1/customer", customerRoutes);
app.use("/api/v1/employee", employeeRoutes);
app.use("/api/v1/salesOrder", salesOrderRoutes);
app.use("/api/v1/productIssue", productIssueRoutes);
app.use("/api/v1/dashboard", dashboardRoutes);
app.use("/api/v1/report", reportRoutes);
app.use("/api/v1/platform", platformRoutes);
app.use("/api/v1/cash", cashRoutes);
app.use("/api/v1/warranty", warrantyRoutes);
app.use("/api/v1/coupons", couponRoutes);
app.use("/api/v1/campaigns", campaignRoutes);
app.use("/api/v1/installment", installmentRoutes); // কিস্তি (installment sales)
app.use("/api/v1/print", printRoutes); // QZ Tray signing for direct printing

// Health check endpoint
app.get("/healthcheck", (req, res) => {
  res.status(200).json({
    status: "ok",
    message: "Server is running",
    timestamp: new Date().toISOString(),
  });
});

// Handle 404 routes
app.all("*", (req, res, next) => {
  next(apiError(404, `Can't find ${req.originalUrl} on this server!`));
});

// Global error handler
app.use(globalErrorHandler);

// ======================
// Server Setup + Graceful Shutdown
// ======================
const PORT = process.env.PORT || 4000;

let server;

const startServer = async () => {
  try {
    // 1. DB আগে connect হবে — DB fail করলে server listen-ই করবে না
    await connectDB();

    // 2. তারপর server listen
    server = app.listen(PORT, () => {
      logger.info(`🚀 Server running on port ${PORT}`);

      // PM2-কে জানানো যে app ready (wait_ready ব্যবহার করলে)
      if (process.send) {
        process.send("ready");
      }
    });
  } catch (error) {
    logger.error("💥 Failed to start server:", error.message);
    process.exit(1);
  }
};

let shuttingDown = false;

const shutdown = async (signal) => {
  if (shuttingDown) return; // দুইবার signal আসলে ignore
  shuttingDown = true;

  logger.info(`⚠️ ${signal} received, shutting down gracefully...`);

  // Safety net: cleanup আটকে গেলে 10 সেকেন্ড পর force exit
  const forceExitTimer = setTimeout(() => {
    logger.error("💥 Forced shutdown after 10s timeout");
    process.exit(1);
  }, 10000);
  forceExitTimer.unref();

  // Server এখনো start না হলে শুধু Prisma disconnect করে exit
  if (!server) {
    await prisma.$disconnect().catch(() => {});
    process.exit(0);
  }

  // 1. নতুন connection নেওয়া বন্ধ, চলমান request গুলো শেষ হওয়া পর্যন্ত wait
  server.close(async (err) => {
    if (err) {
      logger.error("Error closing HTTP server:", err);
    }

    // 2. তারপর Prisma disconnect (pg connection pool বন্ধ হবে)
    try {
      await prisma.$disconnect();
      logger.info("✅ Prisma disconnected, shutdown complete");
      process.exit(err ? 1 : 0);
    } catch (e) {
      logger.error("Error disconnecting Prisma:", e);
      process.exit(1);
    }
  });
};

process.on("SIGINT", () => shutdown("SIGINT")); // PM2 stop/reload
process.on("SIGTERM", () => shutdown("SIGTERM")); // kill / systemd

// Crash হলেও যেন DB connection পরিষ্কারভাবে বন্ধ হয়
process.on("uncaughtException", (err) => {
  logger.error("💥 Uncaught Exception:", err);
  shutdown("uncaughtException");
});

process.on("unhandledRejection", (reason) => {
  logger.error("💥 Unhandled Rejection:", reason);
  shutdown("unhandledRejection");
});

// Test এর সময় server চালু হবে না, শুধু app export হবে
if (require.main === module) {
  logger.info("🟢 Running as MAIN entry — starting server (server mode)");
  startServer();
} else {
  logger.info("🟡 Imported as MODULE — server NOT started (test mode)");
}

module.exports = app; // For testing purposes
