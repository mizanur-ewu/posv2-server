/** The token itself is wrong or expired (anything else, such as the database being away, is not the token's fault). */
const isTokenError = (err) => ["JsonWebTokenError", "TokenExpiredError", "NotBeforeError"].includes(err?.name);

/** True when the token was made before the password was changed (tokens carry whole seconds). */
const issuedBefore = (decoded, passwordChangedAt) => !!passwordChangedAt && ((decoded.iat || 0) + 1) * 1000 <= new Date(passwordChangedAt).getTime();

module.exports = { isTokenError, issuedBefore };
