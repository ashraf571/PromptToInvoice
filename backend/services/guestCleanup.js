import prisma from "../config/db.js";

const CLEANUP_INTERVAL_MINUTES = Number(
  process.env.GUEST_CLEANUP_INTERVAL_MINUTES || 60
);
const REVOKED_RETENTION_HOURS = Number(
  process.env.GUEST_REVOKED_RETENTION_HOURS || 24
);

// Deletes expired guest sessions (and cascades to their unmigrated temporary invoices)
// as well as old revoked sessions past retention. Migrated invoices already have
// guestSessionId = null and owner = userId, so they are untouched.
export async function cleanupExpiredGuestSessions() {
  try {
    const now = new Date();
    const revokedCutoff = new Date(
      now.getTime() - REVOKED_RETENTION_HOURS * 60 * 60 * 1000
    );

    const result = await prisma.guestSession.deleteMany({
      where: {
        OR: [
          { expiresAt: { lt: now } },
          { revokedAt: { lt: revokedCutoff } },
        ],
      },
    });

    if (result.count > 0) {
      console.log(
        `[GuestCleanup] Removed ${result.count} expired/revoked guest session(s).`
      );
    }
    return result.count;
  } catch (err) {
    console.error("[GuestCleanup] Cleanup failed:", err?.message || err);
    return 0;
  }
}

export function startGuestCleanupScheduler() {
  // Run once shortly after startup, then periodically
  const initialTimer = setTimeout(() => {
    cleanupExpiredGuestSessions();
  }, 5_000);
  if (initialTimer.unref) initialTimer.unref();

  const intervalMs = Math.max(5, CLEANUP_INTERVAL_MINUTES) * 60 * 1000;
  const interval = setInterval(() => {
    cleanupExpiredGuestSessions();
  }, intervalMs);
  if (interval.unref) interval.unref();

  return interval;
}

