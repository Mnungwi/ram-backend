// Short-lived, single-letter access tokens for the two letter URLs a browser
// opens without our Authorization header (an <iframe> preview and attachment
// download links). Each token is bound to ONE letter and ONE user and expires
// quickly, so a leaked URL is useless elsewhere or later.
const jwt = require("jsonwebtoken");
const { User } = require("../models");
const { errorResponse } = require("./response");

const TYP = "letter-view";
const TTL = "2h";

function signLetterViewToken(userId, letterId) {
  return jwt.sign({ sub: userId, lid: letterId, typ: TYP }, process.env.JWT_SECRET, { expiresIn: TTL, issuer: "ram-projects" });
}

/** Attach `viewToken` to letter rows / a letter object for the current user */
function withViewTokens(rows, userId) {
  return rows.map((r) => ({ ...r, viewToken: signLetterViewToken(userId, r.id) }));
}

/**
 * Accepts either ?vt=<letter view token> (for <iframe>/links) or a normal
 * authenticated request from someone involved with the letter.
 */
function letterViewAccess() {
  const { authenticate } = require("../middleware/auth");
  const { relevanceGuard } = require("./workflow");
  const guard = relevanceGuard("letter");
  return async (req, res, next) => {
    const vt = req.query.vt;
    if (!vt) return authenticate(req, res, () => guard(req, res, next));
    try {
      const p = jwt.verify(String(vt), process.env.JWT_SECRET, { issuer: "ram-projects" });
      if (p.typ !== TYP || p.lid !== req.params.letterId) return errorResponse(res, "This link is not valid for this letter.", 403);
      const user = await User.findOne({ where: { id: p.sub, isActive: true }, attributes: ["id"] });
      if (!user) return errorResponse(res, "User not found or account is inactive.", 401);
      req.userId = user.id;
      next();
    } catch (err) {
      const expired = err && err.name === "TokenExpiredError";
      return errorResponse(res, expired ? "This link has expired — reopen the letter." : "Invalid link.", 401);
    }
  };
}

module.exports = { signLetterViewToken, withViewTokens, letterViewAccess };
