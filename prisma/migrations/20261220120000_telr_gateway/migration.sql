-- Telr payment gateway: hosted payment page (website), native SDK (app), webhooks and card refunds.

-- Payments: the gateway order behind the non-wallet part.
ALTER TABLE "Payment" ADD COLUMN "provider" VARCHAR(10);
ALTER TABLE "Payment" ADD COLUMN "providerRef" VARCHAR(64);
ALTER TABLE "Payment" ADD COLUMN "channel" VARCHAR(10);
ALTER TABLE "Payment" ADD COLUMN "providerTest" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Payment" ADD COLUMN "checkout" JSONB;
ALTER TABLE "Payment" ADD COLUMN "cardRefunded" INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX "Payment_providerRef_key" ON "Payment"("providerRef");
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_provider_check" CHECK ("provider" IS NULL OR "provider" IN ('telr'));
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_channel_check" CHECK ("channel" IS NULL OR "channel" IN ('web', 'app'));
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_cardRefunded_check" CHECK ("cardRefunded" >= 0 AND "cardRefunded" <= "amount" - "walletAmount");
-- Pending gateway payments are reconciled by a background job.
CREATE INDEX "Payment_pending_provider_idx" ON "Payment"("createdAt") WHERE "status" = 'PENDING' AND "provider" IS NOT NULL;

-- Refunds: to the wallet (as before) or to the card through Telr. Guests (no account) get card refunds only.
CREATE TYPE "RefundDestination" AS ENUM ('WALLET', 'CARD');
ALTER TABLE "Refund" ADD COLUMN "destination" "RefundDestination" NOT NULL DEFAULT 'WALLET';
ALTER TABLE "Refund" ADD COLUMN "providerRef" VARCHAR(64);
ALTER TABLE "Refund" ALTER COLUMN "customerId" DROP NOT NULL;
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_wallet_customer_check" CHECK ("destination" = 'CARD' OR "customerId" IS NOT NULL);

-- Telr settings (keys encrypted by the API; only the last 4 characters in clear).
ALTER TABLE "PlatformSettings" ADD COLUMN "telrStoreId" VARCHAR(20) NOT NULL DEFAULT '';
ALTER TABLE "PlatformSettings" ADD COLUMN "telrAuthKeyEnc" TEXT;
ALTER TABLE "PlatformSettings" ADD COLUMN "telrAuthKeyLast4" VARCHAR(4);
ALTER TABLE "PlatformSettings" ADD COLUMN "telrApiKeyEnc" TEXT;
ALTER TABLE "PlatformSettings" ADD COLUMN "telrApiKeyLast4" VARCHAR(4);
ALTER TABLE "PlatformSettings" ADD COLUMN "telrRemoteKeyEnc" TEXT;
ALTER TABLE "PlatformSettings" ADD COLUMN "telrRemoteKeyLast4" VARCHAR(4);
ALTER TABLE "PlatformSettings" ADD COLUMN "telrAdviceKeyEnc" TEXT;
ALTER TABLE "PlatformSettings" ADD COLUMN "telrAdviceKeyLast4" VARCHAR(4);
ALTER TABLE "PlatformSettings" ADD COLUMN "telrTestMode" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "PlatformSettings" ADD COLUMN "telrCardRefunds" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "PlatformSettings" ADD CONSTRAINT "PlatformSettings_telrStoreId_check" CHECK ("telrStoreId" ~ '^[0-9]{0,20}$');
