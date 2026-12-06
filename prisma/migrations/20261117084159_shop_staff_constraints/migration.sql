-- An account can work in one shop at a time (enforced by the DB, not only the API).
CREATE UNIQUE INDEX "ShopMember_one_active_shop_per_user"
  ON "ShopMember" ("userId") WHERE "status" = 'ACTIVE' AND "userId" IS NOT NULL;

-- Saudi mobile, 9 digits starting with 5 (same rule as User.phone).
ALTER TABLE "ShopMember" ADD CONSTRAINT "ShopMember_phone_check" CHECK ("phone" ~ '^5[0-9]{8}$');

-- An active employee is always linked to an account.
ALTER TABLE "ShopMember" ADD CONSTRAINT "ShopMember_active_has_user_check"
  CHECK ("status" NOT IN ('ACTIVE', 'SUSPENDED') OR "userId" IS NOT NULL);
