const { CronJob } = require("cron");
const { logger } = require("../utils/logger");
const { endExpiredDiscounts } = require("./discountSweep");
const { startSmsWorker, sendDailySummaries, sendSubscriptionReminders } = require("../services/sms/sms");
const { sendInstallmentReminders } = require("../services/installment/sms");

const TZ = process.env.TZ || "Asia/Dhaka";
const job = (when, name, fn) =>
  new CronJob(
    when,
    async () => {
      try {
        await fn();
      } catch (error) {
        logger.error(`${name} cron failed: ${error.message}`);
      }
    },
    null,
    true,
    TZ,
  );

// 00:01 every day (store time zone): discounts past their last day end, their stock goes back
job("0 1 0 * * *", "Discount sweep", endExpiredDiscounts);
// SMS_SEND=off: this server only queues SMS (sales, tests …); another server on the same database –
// the live one, whose IP the SMS gateway has whitelisted – sends them and runs the scheduled SMS.
// Otherwise every server would send (from an IP the gateway refuses) and the daily SMS would go twice.
if (String(process.env.SMS_SEND || "").toLowerCase() === "off") {
  logger.info("✉️ SMS_SEND=off: SMS are queued here and sent by the live server");
} else {
  // 10:00: SMS shop owners whose trial / subscription is about to end
  job("0 0 10 * * *", "Subscription reminders", sendSubscriptionReminders);
  // 21:30: today's numbers to shop owners who turned the daily summary on
  job("0 30 21 * * *", "Daily SMS summary", sendDailySummaries);
  // every hour at :05: installment reminders for shops whose send hour has come (each one goes once)
  job("0 5 * * * *", "Installment reminders", () => sendInstallmentReminders());
  // queued SMS go out every few seconds
  startSmsWorker();
}

logger.info("⏰ Cron jobs initialized");
