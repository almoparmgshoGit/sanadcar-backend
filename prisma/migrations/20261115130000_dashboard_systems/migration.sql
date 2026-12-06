-- New notification kind for payouts.
ALTER TYPE "NotificationKind" ADD VALUE IF NOT EXISTS 'PAYOUT';

-- CreateEnum
CREATE TYPE "ReportReason" AS ENUM ('ABUSE', 'FAKE', 'COMPETITOR', 'OFF_TOPIC');

-- CreateEnum
CREATE TYPE "ReportStatus" AS ENUM ('OPEN', 'HIDDEN', 'KEPT');

-- AlterTable
ALTER TABLE "Category" ADD COLUMN     "icon" VARCHAR(20) NOT NULL DEFAULT 'wrench',
ADD COLUMN     "nameEn" VARCHAR(60) NOT NULL DEFAULT '',
ADD COLUMN     "onHome" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "visible" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "Shop" ADD COLUMN     "payoutHold" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "payoutHoldReason" VARCHAR(300);

-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN     "payoutId" UUID;

-- AlterTable
ALTER TABLE "Review" ADD COLUMN     "hidden" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "ReviewReport" (
    "id" UUID NOT NULL,
    "reviewId" UUID NOT NULL,
    "reporterId" UUID NOT NULL,
    "reason" "ReportReason" NOT NULL,
    "note" VARCHAR(300) NOT NULL DEFAULT '',
    "status" "ReportStatus" NOT NULL DEFAULT 'OPEN',
    "handledById" UUID,
    "handledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReviewReport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShopBankAccount" (
    "shopId" UUID NOT NULL,
    "bankName" VARCHAR(60) NOT NULL,
    "accountHolder" VARCHAR(80) NOT NULL,
    "ibanEncrypted" VARCHAR(200) NOT NULL,
    "ibanLast4" CHAR(4) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShopBankAccount_pkey" PRIMARY KEY ("shopId")
);

-- CreateTable
CREATE TABLE "Payout" (
    "id" UUID NOT NULL,
    "reference" VARCHAR(20) NOT NULL,
    "shopId" UUID NOT NULL,
    "gross" INTEGER NOT NULL,
    "fee" INTEGER NOT NULL,
    "net" INTEGER NOT NULL,
    "commissionBps" INTEGER NOT NULL,
    "invoiceCount" INTEGER NOT NULL,
    "bankName" VARCHAR(60) NOT NULL,
    "ibanLast4" CHAR(4) NOT NULL,
    "transferRef" VARCHAR(60) NOT NULL,
    "note" VARCHAR(300) NOT NULL DEFAULT '',
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Payout_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformSettings" (
    "id" VARCHAR(16) NOT NULL DEFAULT 'platform',
    "supportEmail" VARCHAR(120) NOT NULL DEFAULT '',
    "supportPhone" VARCHAR(20) NOT NULL DEFAULT '',
    "supportWhatsapp" VARCHAR(20) NOT NULL DEFAULT '',
    "termsUrl" VARCHAR(300) NOT NULL DEFAULT '',
    "privacyUrl" VARCHAR(300) NOT NULL DEFAULT '',
    "commissionBps" INTEGER NOT NULL DEFAULT 250,
    "payoutCycle" VARCHAR(10) NOT NULL DEFAULT 'weekly',
    "minPayout" INTEGER NOT NULL DEFAULT 10000,
    "defaultDueDays" INTEGER NOT NULL DEFAULT 3,
    "overdueReminders" BOOLEAN NOT NULL DEFAULT true,
    "payApplePay" BOOLEAN NOT NULL DEFAULT true,
    "payMada" BOOLEAN NOT NULL DEFAULT true,
    "payCard" BOOLEAN NOT NULL DEFAULT true,
    "payTabby" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "updatedById" UUID,

    CONSTRAINT "PlatformSettings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ReviewReport_status_createdAt_idx" ON "ReviewReport"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ReviewReport_reviewId_reporterId_key" ON "ReviewReport"("reviewId", "reporterId");

-- CreateIndex
CREATE UNIQUE INDEX "Payout_reference_key" ON "Payout"("reference");

-- CreateIndex
CREATE INDEX "Payout_shopId_createdAt_idx" ON "Payout"("shopId", "createdAt");

-- CreateIndex
CREATE INDEX "Payout_createdAt_idx" ON "Payout"("createdAt");

-- CreateIndex
CREATE INDEX "Invoice_shopId_payoutId_idx" ON "Invoice"("shopId", "payoutId");

-- AddForeignKey
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "Payout"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReviewReport" ADD CONSTRAINT "ReviewReport_reviewId_fkey" FOREIGN KEY ("reviewId") REFERENCES "Review"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReviewReport" ADD CONSTRAINT "ReviewReport_reporterId_fkey" FOREIGN KEY ("reporterId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReviewReport" ADD CONSTRAINT "ReviewReport_handledById_fkey" FOREIGN KEY ("handledById") REFERENCES "Staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShopBankAccount" ADD CONSTRAINT "ShopBankAccount_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payout" ADD CONSTRAINT "Payout_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payout" ADD CONSTRAINT "Payout_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "Staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Defense in depth: money invariants enforced by the database too (the API already validates).
ALTER TABLE "Payout" ADD CONSTRAINT "Payout_amounts_check"
  CHECK ("gross" > 0 AND "fee" >= 0 AND "net" = "gross" - "fee" AND "net" >= 0 AND "invoiceCount" > 0
         AND "commissionBps" BETWEEN 0 AND 3000);
ALTER TABLE "PlatformSettings" ADD CONSTRAINT "PlatformSettings_values_check"
  CHECK ("id" = 'platform' AND "commissionBps" BETWEEN 0 AND 3000 AND "minPayout" >= 0
         AND "defaultDueDays" BETWEEN 0 AND 90 AND "payoutCycle" IN ('weekly', 'biweekly', 'monthly'));

-- The single settings row.
INSERT INTO "PlatformSettings" ("id", "updatedAt") VALUES ('platform', CURRENT_TIMESTAMP) ON CONFLICT DO NOTHING;
