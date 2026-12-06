-- Shop review results reach owners whose shop isn't approved yet (customer mode): keep them personal.
UPDATE "Notification" SET "shopId" = NULL WHERE "kind" = 'SHOP_REVIEW' AND "shopId" IS NOT NULL;
