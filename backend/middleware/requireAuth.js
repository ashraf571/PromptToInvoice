import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import prisma from "../config/db.js";

const JWT_SECRET = process.env.JWT_SECRET || "dev-insecure-secret-change-me";

export function hashGuestToken(rawToken) {
  return crypto.createHash("sha256").update(String(rawToken)).digest("hex");
}

export function extractBearerToken(req) {
  const header = req.headers.authorization || "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : null;
}

export function extractGuestToken(req) {
  const headerToken = req.headers["x-guest-token"];
  if (typeof headerToken === "string" && headerToken.trim()) {
    return headerToken.trim();
  }
  const auth = req.headers.authorization || "";
  if (auth.startsWith("Guest ")) {
    const t = auth.slice(6).trim();
    if (t) return t;
  }
  return null;
}

// Verifies the "Authorization: Bearer <token>" header and attaches
// req.userId / req.userEmail / req.actor for downstream handlers.
export function requireAuth(req, res, next) {
  try {
    const token = extractBearerToken(req);

    if (!token) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const payload = jwt.verify(token, JWT_SECRET);
    req.userId = payload.sub;
    req.userEmail = payload.email;
    req.actor = { type: "user", id: payload.sub, email: payload.email };
    return next();
  } catch (err) {
    return res.status(401).json({
      success: false,
      message: "Invalid or expired session",
    });
  }
}

// Accepts EITHER a valid authenticated user JWT ("Authorization: Bearer <jwt>")
// OR a valid, non-expired, non-revoked guest session token ("X-Guest-Token: <token>").
// Never trusts a client-supplied guestId — identity is always derived from the verified token.
export async function requireUserOrGuest(req, res, next) {
  const bearerToken = extractBearerToken(req);
  if (bearerToken) {
    try {
      const payload = jwt.verify(bearerToken, JWT_SECRET);
      req.userId = payload.sub;
      req.userEmail = payload.email;
      req.actor = { type: "user", id: payload.sub, email: payload.email };
      return next();
    } catch {
      return res.status(401).json({
        success: false,
        errorType: "INVALID_SESSION",
        message: "Invalid or expired session. Please sign in again.",
      });
    }
  }

  const guestToken = extractGuestToken(req);
  if (!guestToken) {
    return res.status(401).json({
      success: false,
      errorType: "AUTH_REQUIRED",
      message: "Authentication or a valid guest session is required.",
    });
  }

  try {
    const tokenHash = hashGuestToken(guestToken);
    const session = await prisma.guestSession.findUnique({
      where: { tokenHash },
    });

    if (!session) {
      return res.status(401).json({
        success: false,
        errorType: "INVALID_GUEST_SESSION",
        message: "Invalid guest session. Please start a new free session.",
      });
    }

    if (session.revokedAt) {
      return res.status(401).json({
        success: false,
        errorType: "GUEST_SESSION_REVOKED",
        message: "This guest session has ended. Please sign in or start a new session.",
      });
    }

    if (new Date(session.expiresAt) <= new Date()) {
      return res.status(401).json({
        success: false,
        errorType: "GUEST_SESSION_EXPIRED",
        message: "Your guest session has expired. Sign up or start a new free session.",
      });
    }

    req.guestSession = session;
    req.actor = { type: "guest", id: session.id, session };
    return next();
  } catch (err) {
    console.error("requireUserOrGuest error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to validate session.",
    });
  }
}

export { JWT_SECRET };
