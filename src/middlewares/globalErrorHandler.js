const { Prisma } = require("@prisma/client");
const { logger } = require("../utils/logger");

/** What the person at the till reads instead of a technical message (the real one goes to the log). */
const BUSY = "The server is busy. Please try again in a moment.";
const NO_DATABASE = "The server can't reach the database now. Please try again in a minute.";
const BROKEN = "Something went wrong on the server. Please try again.";

const globalErrorHandler = (err, req, res, next) => {
  err.statusCode = err.statusCode || 500;
  err.status = err.status || "error";

  // 🛠 Prisma errors the user can fix
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === "P2002") {
      const fields = [].concat(err.meta?.target || []).join(", ");
      err.statusCode = 409;
      err.message = `Duplicate value for ${fields || "a unique field"}`;
    }
    if (err.code === "P2003") {
      err.statusCode = 400;
      err.message = "This record is still used somewhere else";
    }
    if (err.code === "P2025") {
      err.statusCode = 404;
      err.message = "Requested record not found.";
    }
  }
  // a number too big for its column (৳99,99,99,99,99,99,999), or a text too long
  if (["P2020", "P2000"].includes(err.code) || /numeric field overflow|out of range|value too long|could not convert argument value/i.test(err.message || "")) {
    err.statusCode = 400;
    err.message = "A number is too big or a text is too long. Check what you typed.";
  }
  // an unreadable character (a broken paste): the database can't keep it
  if (/invalid byte sequence|\\u0000 cannot be converted/i.test(err.message || "")) {
    err.statusCode = 400;
    err.message = "There is a character that can't be saved. Type the text again.";
  }
  // a picture that isn't there: the answer must not tell where the server keeps its files
  if (err.code === "ENOENT") {
    err.statusCode = 404;
    err.shown = "Not found";
  }
  if (err instanceof Prisma.PrismaClientValidationError) {
    err.statusCode = 400;
    err.message = "Validation error: Invalid input data.";
  }
  // JSON body that can't be parsed
  if (err.type === "entity.parse.failed") {
    err.statusCode = 400;
    err.message = "Invalid JSON body";
  }

  // the database is away, or too much is going on at once: worth trying again
  if (err instanceof Prisma.PrismaClientInitializationError || ["P1001", "P1002", "P1008", "P1017"].includes(err.code)) {
    err.statusCode = 503;
    err.shown = NO_DATABASE;
  } else if (["P2024", "P2028", "P2034"].includes(err.code)) {
    err.statusCode = 503;
    err.shown = BUSY;
  }
  // anything unplanned: its text (queries, file paths) is for the log, not for the screen
  if (err.statusCode >= 500 && !err.shown && !err.isOperational) err.shown = BROKEN;

  logger.error(`❌ ${err.statusCode} ${req.method} ${req.originalUrl} ${err.message}`, err.statusCode >= 500 ? { stack: err.stack } : undefined);
  // the answer already went out (it broke while sending): let Express close the connection
  if (res.headersSent) return next(err);

  if (process.env.NODE_ENV === "development" && err.statusCode >= 500) {
    res.status(err.statusCode).json({
      status: err.status,
      message: err.message,
      error: err,
      stack: err.stack,
    });
  } else {
    res.status(err.statusCode).json({
      status: err.status,
      message: err.shown || err.message,
    });
  }
};

module.exports = globalErrorHandler;
