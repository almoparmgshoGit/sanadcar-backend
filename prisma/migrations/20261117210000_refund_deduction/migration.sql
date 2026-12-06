-- CreateEnum
CREATE TYPE "RefundDeduction" AS ENUM ('FULL', 'NONE', 'CUSTOM');

-- AlterTable
ALTER TABLE "Refund" ADD COLUMN     "deduction" "RefundDeduction" NOT NULL DEFAULT 'FULL';


-- Refunds made before the shop's payout used to shrink the invoice's gross instead of carrying a debt.
-- Dues now always use the full invoice total and subtract each refund's shopDebt, so convert those
-- (unsettled invoices only) into an explicit FULL debt: refund minus the commission on it.
UPDATE "Refund" r
SET "shopDebt" = r."amount" - ROUND(r."amount" * s."commissionBps" / 10000.0)::int
FROM "Invoice" i, "PlatformSettings" s
WHERE i."id" = r."invoiceId" AND i."payoutId" IS NULL
  AND r."afterPayout" = false AND r."recoveredInPayoutId" IS NULL AND r."shopDebt" = 0;
