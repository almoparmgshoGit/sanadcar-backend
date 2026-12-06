-- AlterTable
ALTER TABLE "PlatformSettings" ADD COLUMN     "otpDevMode" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "WhatsappChallenge" (
    "id" UUID NOT NULL,
    "phone" VARCHAR(9) NOT NULL,
    "purpose" "OtpPurpose" NOT NULL,
    "tokenHash" CHAR(64) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WhatsappChallenge_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WhatsappInbound" (
    "id" VARCHAR(160) NOT NULL,
    "sender" VARCHAR(20) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WhatsappInbound_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WhatsappChallenge_tokenHash_key" ON "WhatsappChallenge"("tokenHash");

-- CreateIndex
CREATE INDEX "WhatsappChallenge_phone_purpose_createdAt_idx" ON "WhatsappChallenge"("phone", "purpose", "createdAt");

-- CreateIndex
CREATE INDEX "WhatsappInbound_sender_createdAt_idx" ON "WhatsappInbound"("sender", "createdAt");
