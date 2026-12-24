const crypto = require("crypto");

/**
 * One press = one save. The app sends a request key (?rk=…) with every change (client: src/api/client.js).
 * When the answer of a save got lost (the internet dropped, the request timed out) the app sends the same
 * request with the same key: the first answer is returned and nothing is saved a second time.
 *
 * Kept in memory for 15 minutes, only for the same sign-in, address and key. An error is not kept, so a
 * refused save can be tried again. A request without a key works as before.
 */
const KEEP_MS = 15 * 60 * 1000;
const STUCK_MS = 2 * 60 * 1000; // a first request that never answered: let the next one run
const MAX = 3000;
const seen = new Map(); // id → { at, done, status, body, waiting: [res] }

const cleanUp = () => {
  const old = Date.now() - KEEP_MS;
  for (const [id, x] of seen) {
    if (x.at > old && seen.size <= MAX) break; // oldest first
    seen.delete(id);
  }
};

const onePressOneSave = (req, res, next) => {
  const key = req.query.rk;
  if (key === undefined) return next();
  delete req.query.rk; // not a filter of the route
  if (req.method === "GET" || typeof key !== "string" || key.length < 8 || key.length > 80) return next();

  const id = crypto.createHash("sha256").update([req.headers.authorization || "", req.method, req.originalUrl, key].join("\n")).digest("hex");
  const first = seen.get(id);
  if (first?.done) return res.status(first.status).json(first.body);
  if (first && Date.now() - first.at < STUCK_MS) return first.waiting.push(res); // still being saved: same answer when it comes

  const entry = { at: Date.now(), done: false, waiting: [] };
  seen.delete(id);
  seen.set(id, entry);
  cleanUp();

  const json = res.json.bind(res);
  res.json = (body) => {
    if (!entry.done) {
      if (res.statusCode < 400) Object.assign(entry, { done: true, status: res.statusCode, body });
      else if (seen.get(id) === entry) seen.delete(id);
      entry.waiting.splice(0).forEach((w) => w.status(res.statusCode).json(body));
    }
    return json(body);
  };
  return next();
};

module.exports = onePressOneSave;
