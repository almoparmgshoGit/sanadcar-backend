-- AlterTable
ALTER TABLE "Notification" ADD COLUMN     "shopId" UUID;

-- CreateIndex
CREATE INDEX "Notification_userId_shopId_createdAt_idx" ON "Notification"("userId", "shopId", "createdAt");

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Existing notifications that were about the owner's shop move to shop mode (they stay the owner's).
UPDATE "Notification" n
SET "shopId" = s."id"
FROM "Shop" s
WHERE s."ownerId" = n."userId"
  AND n."shopId" IS NULL
  AND (
    n."target" ? 'traderInvoiceId'
    OR n."target" ? 'traderBookingId'
    OR n."target" ? 'shopMemberId'
    OR n."kind" IN ('NEW_REVIEW', 'PAYOUT', 'SHOP_REVIEW', 'OFFER')
    OR (n."kind" = 'NOTE' AND n."target" IS NULL)
  );
