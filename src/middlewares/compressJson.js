const zlib = require("zlib");

/**
 * Answers over 2 KB go out gzip-compressed (a product or sales list gets about ten times smaller), so lists open
 * quickly on a mobile connection. Compressing runs outside the main thread. A browser that does not ask for gzip,
 * and an answer that is compressed already, are left as they are.
 */
const compressJson = (req, res, next) => {
  if (req.method === "HEAD" || !/\bgzip\b/.test(String(req.headers["accept-encoding"] || ""))) return next();
  const send = res.send.bind(res);
  res.send = (body) => {
    if (typeof body !== "string" || body.length < 2048 || res.get("Content-Encoding")) return send(body);
    zlib.gzip(body, { level: 5 }, (err, small) => {
      if (res.headersSent || res.destroyed) return;
      if (err) return void send(body);
      res.vary("Accept-Encoding");
      if (!res.get("Content-Type")) res.type("html"); // what Express gives a plain text answer
      res.set("Content-Encoding", "gzip");
      send(small);
    });
    return res;
  };
  return next();
};

module.exports = compressJson;
