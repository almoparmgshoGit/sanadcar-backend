-- AlterEnum
ALTER TYPE "NotificationKind" ADD VALUE 'NEW_REVIEW';
ALTER TYPE "NotificationKind" ADD VALUE 'REVIEW_REPLY';

-- AlterTable
ALTER TABLE "Review" ADD COLUMN     "reply" VARCHAR(500),
ADD COLUMN     "repliedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "notifyPayments" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "notifyReviews" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "Shop" ADD COLUMN     "vatNumber" VARCHAR(15);
