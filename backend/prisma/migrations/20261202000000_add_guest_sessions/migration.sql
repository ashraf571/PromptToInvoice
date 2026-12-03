-- CreateTable
CREATE TABLE "guest_sessions" (
    "id" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "ipAddress" TEXT NOT NULL DEFAULT '',
    "aiGenerationsUsed" INTEGER NOT NULL DEFAULT 0,
    "aiGenerationLimit" INTEGER NOT NULL DEFAULT 3,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "migratedToUserId" TEXT,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "guest_sessions_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "invoices"
    ALTER COLUMN "owner" DROP NOT NULL,
    ADD COLUMN "guestSessionId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "guest_sessions_tokenHash_key" ON "guest_sessions"("tokenHash");

-- CreateIndex
CREATE INDEX "guest_sessions_expiresAt_idx" ON "guest_sessions"("expiresAt");

-- CreateIndex
CREATE INDEX "invoices_guestSessionId_idx" ON "invoices"("guestSessionId");

-- AddForeignKey
ALTER TABLE "invoices"
    ADD CONSTRAINT "invoices_guestSessionId_fkey"
    FOREIGN KEY ("guestSessionId") REFERENCES "guest_sessions"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

