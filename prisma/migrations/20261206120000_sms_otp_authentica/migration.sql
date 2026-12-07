-- OTP by SMS through Authentica (replaces WhatsApp reverse OTP).

-- Provider-issued codes are generated and verified by Authentica: no local hash.
ALTER TABLE "OtpCode" ALTER COLUMN "codeHash" DROP NOT NULL;

-- Provider settings, edited from the dashboard. The API key is stored encrypted only.
ALTER TABLE "PlatformSettings" ADD COLUMN     "smsApiKeyEnc" TEXT,
ADD COLUMN     "smsApiKeyLast4" VARCHAR(4),
ADD COLUMN     "smsCodeLength" INTEGER NOT NULL DEFAULT 4,
ADD COLUMN     "smsTemplateId" INTEGER;

ALTER TABLE "PlatformSettings" ADD CONSTRAINT "PlatformSettings_smsCodeLength_check" CHECK ("smsCodeLength" BETWEEN 4 AND 8);
ALTER TABLE "PlatformSettings" ADD CONSTRAINT "PlatformSettings_smsTemplateId_check" CHECK ("smsTemplateId" IS NULL OR "smsTemplateId" > 0);
-- Key and its visible suffix are set and cleared together.
ALTER TABLE "PlatformSettings" ADD CONSTRAINT "PlatformSettings_smsApiKey_pair_check" CHECK (("smsApiKeyEnc" IS NULL) = ("smsApiKeyLast4" IS NULL));

-- WhatsApp reverse OTP is gone.
DROP TABLE "WhatsappChallenge";
DROP TABLE "WhatsappInbound";
