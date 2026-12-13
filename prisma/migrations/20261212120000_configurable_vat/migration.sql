-- VAT becomes a dashboard setting (on/off + rate) instead of a hard-coded 15%.
ALTER TABLE "PlatformSettings" ADD COLUMN "vatEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "PlatformSettings" ADD COLUMN "vatBps" INTEGER NOT NULL DEFAULT 1500;

-- Each invoice keeps the rate it was issued with. Existing invoices were all issued at 15%.
ALTER TABLE "Invoice" ADD COLUMN "vatBps" INTEGER NOT NULL DEFAULT 1500;
ALTER TABLE "PlatformSettings" ADD CONSTRAINT "PlatformSettings_vatBps_check" CHECK ("vatBps" BETWEEN 0 AND 10000);
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_vatBps_check" CHECK ("vatBps" BETWEEN 0 AND 10000);
