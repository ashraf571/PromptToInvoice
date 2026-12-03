import crypto from "node:crypto";
import prisma from "../config/db.js";
import { extractGuestToken, hashGuestToken } from "../middleware/requireAuth.js";
import { getClientIp } from "../middleware/rateLimit.js";

const DEFAULT_GUEST_AI_LIMIT = Number(process.env.GUEST_AI_LIMIT || 3);
const DEFAULT_GUEST_TTL_HOURS = Number(process.env.GUEST_SESSION_TTL_HOURS || 24);

export function serializeGuestSession(session, invoiceCount = 0) {
  const remaining = Math.max(
    0,
    (session.aiGenerationLimit ?? DEFAULT_GUEST_AI_LIMIT) -
      (session.aiGenerationsUsed ?? 0)
  );
  return {
    id: session.id,
    expiresAt: session.expiresAt,
    aiGenerationsUsed: session.aiGenerationsUsed,
    aiGenerationLimit: session.aiGenerationLimit,
    remainingAiGenerations: remaining,
    invoiceCount,
    createdAt: session.createdAt,
  };
}

// POST /api/guest/session
export async function createGuestSession(req, res) {
  try {
    const rawToken = crypto.randomBytes(32).toString("hex");
    const tokenHash = hashGuestToken(rawToken);
    const expiresAt = new Date(
      Date.now() + DEFAULT_GUEST_TTL_HOURS * 60 * 60 * 1000
    );

    const session = await prisma.guestSession.create({
      data: {
        tokenHash,
        ipAddress: getClientIp(req),
        aiGenerationsUsed: 0,
        aiGenerationLimit: DEFAULT_GUEST_AI_LIMIT,
        expiresAt,
      },
    });

    return res.status(201).json({
      success: true,
      guestToken: rawToken,
      guest: serializeGuestSession(session, 0),
    });
  } catch (err) {
    console.error("createGuestSession error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to create guest session.",
    });
  }
}

// GET /api/guest/session
export async function getGuestSession(req, res) {
  try {
    const guestToken = extractGuestToken(req);
    if (!guestToken) {
      return res.status(401).json({
        success: false,
        errorType: "AUTH_REQUIRED",
        message: "Guest session token is required.",
      });
    }

    const tokenHash = hashGuestToken(guestToken);
    const session = await prisma.guestSession.findUnique({
      where: { tokenHash },
      include: {
        _count: {
          select: { invoices: true },
        },
      },
    });

    if (!session || session.revokedAt || new Date(session.expiresAt) <= new Date()) {
      return res.status(401).json({
        success: false,
        errorType: "GUEST_SESSION_EXPIRED",
        message: "Guest session is invalid or expired.",
      });
    }

    return res.status(200).json({
      success: true,
      guest: serializeGuestSession(session, session._count?.invoices ?? 0),
    });
  } catch (err) {
    console.error("getGuestSession error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to load guest session.",
    });
  }
}

// DELETE /api/guest/session
export async function revokeGuestSession(req, res) {
  try {
    const guestToken = extractGuestToken(req);
    if (!guestToken) {
      return res.status(200).json({ success: true });
    }

    const tokenHash = hashGuestToken(guestToken);
    await prisma.guestSession.updateMany({
      where: { tokenHash, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    return res.status(200).json({
      success: true,
      message: "Guest session ended.",
    });
  } catch (err) {
    console.error("revokeGuestSession error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to end guest session.",
    });
  }
}

// POST /api/guest/migrate  (requires authenticated user JWT + valid guest token)
export async function migrateGuestToUser(req, res) {
  try {
    const userId = req.userId;
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    const guestToken = req.body?.guestToken || extractGuestToken(req);
    if (!guestToken || typeof guestToken !== "string") {
      return res.status(400).json({
        success: false,
        message: "Guest session token is required to transfer invoices.",
      });
    }

    const tokenHash = hashGuestToken(guestToken.trim());
    const session = await prisma.guestSession.findUnique({
      where: { tokenHash },
    });

    if (!session) {
      return res.status(404).json({
        success: false,
        errorType: "INVALID_GUEST_SESSION",
        message: "Guest session not found.",
      });
    }

    if (session.migratedToUserId) {
      if (session.migratedToUserId === userId) {
        return res.status(200).json({
          success: true,
          migratedCount: 0,
          message: "Guest invoices were already transferred to your account.",
        });
      }
      return res.status(403).json({
        success: false,
        errorType: "GUEST_SESSION_ALREADY_MIGRATED",
        message: "This guest session has already been claimed.",
      });
    }

    if (session.revokedAt || new Date(session.expiresAt) <= new Date()) {
      return res.status(410).json({
        success: false,
        errorType: "GUEST_SESSION_EXPIRED",
        message: "This guest session has expired and can no longer be transferred.",
      });
    }

    const result = await prisma.$transaction(async (tx) => {
      const updated = await tx.invoice.updateMany({
        where: {
          guestSessionId: session.id,
          owner: null,
        },
        data: {
          owner: userId,
          guestSessionId: null,
        },
      });

      await tx.guestSession.update({
        where: { id: session.id },
        data: {
          migratedToUserId: userId,
          revokedAt: new Date(),
        },
      });

      return updated.count;
    });

    return res.status(200).json({
      success: true,
      migratedCount: result,
      message:
        result > 0
          ? `Transferred ${result} invoice${result === 1 ? "" : "s"} to your account.`
          : "No guest invoices to transfer; guest session closed.",
    });
  } catch (err) {
    console.error("migrateGuestToUser error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to transfer guest invoices.",
    });
  }
}

