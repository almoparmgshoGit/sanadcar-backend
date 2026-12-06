-- A payout may now recover refunds made after earlier payouts: net = gross - fee - recoveredRefunds.
ALTER TABLE "Payout" DROP CONSTRAINT "Payout_amounts_check";
ALTER TABLE "Payout" ADD CONSTRAINT "Payout_amounts_check"
  CHECK ("gross" > 0 AND "fee" >= 0 AND "recoveredRefunds" >= 0
         AND "net" = "gross" - "fee" - "recoveredRefunds" AND "net" > 0 AND "invoiceCount" > 0
         AND "commissionBps" BETWEEN 0 AND 3000);
