-- The payment gateway choice and the public URLs are set from the dashboard (null = the server env value).
ALTER TABLE "PlatformSettings" ADD COLUMN "paymentProvider" VARCHAR(10);
ALTER TABLE "PlatformSettings" ADD COLUMN "publicWebUrl" VARCHAR(200);
ALTER TABLE "PlatformSettings" ADD COLUMN "publicApiUrl" VARCHAR(200);
ALTER TABLE "PlatformSettings" ADD CONSTRAINT "PlatformSettings_paymentProvider_check"
  CHECK ("paymentProvider" IS NULL OR "paymentProvider" IN ('mock', 'telr'));
ALTER TABLE "PlatformSettings" ADD CONSTRAINT "PlatformSettings_publicWebUrl_check"
  CHECK ("publicWebUrl" IS NULL OR "publicWebUrl" ~ '^https?://[^/?#]+$');
ALTER TABLE "PlatformSettings" ADD CONSTRAINT "PlatformSettings_publicApiUrl_check"
  CHECK ("publicApiUrl" IS NULL OR "publicApiUrl" ~ '^https?://[^/?#]+$');
