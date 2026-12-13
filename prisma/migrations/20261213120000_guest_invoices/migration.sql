-- Guest invoices: a shop can invoice a phone number that has no Sanad Car account. The customer pays
-- in cash at the shop, or online through a public payment link (no account needed).

ALTER TABLE "Invoice" ALTER COLUMN "customerId" DROP NOT NULL;
ALTER TABLE "Invoice" ADD COLUMN "guestPhone" VARCHAR(9);
ALTER TABLE "Invoice" ADD COLUMN "guestName" VARCHAR(60);
ALTER TABLE "Invoice" ADD COLUMN "payToken" VARCHAR(64);
CREATE UNIQUE INDEX "Invoice_payToken_key" ON "Invoice"("payToken");

-- Exactly one kind of customer: a registered account, or a guest phone. Only guests get payment links.
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_customer_or_guest_check"
  CHECK (("customerId" IS NOT NULL AND "guestPhone" IS NULL AND "guestName" IS NULL AND "payToken" IS NULL)
      OR ("customerId" IS NULL AND "guestPhone" ~ '^5[0-9]{8}$'));

-- Guest payments have no user.
ALTER TABLE "Payment" ALTER COLUMN "userId" DROP NOT NULL;

-- (userId, idempotencyKey) stays unique for customers; NULLs never collide, so guest payments get their own index.
CREATE UNIQUE INDEX "Payment_guest_idempotencyKey_key" ON "Payment"("idempotencyKey") WHERE "userId" IS NULL;
