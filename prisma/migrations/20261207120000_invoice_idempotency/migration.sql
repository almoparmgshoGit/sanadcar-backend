-- Idempotent invoice creation: a retried "send invoice" with the same key returns the first invoice.
ALTER TABLE "Invoice" ADD COLUMN "idempotencyKey" UUID;

-- NULLs never collide, so invoices from older clients (no key) are unaffected.
CREATE UNIQUE INDEX "Invoice_shopId_idempotencyKey_key" ON "Invoice"("shopId", "idempotencyKey");
