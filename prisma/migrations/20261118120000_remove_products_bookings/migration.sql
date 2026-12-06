-- Products and bookings are removed from the app (invoices only). Offers stay, display only.

-- Notifications that pointed at bookings, and employee permissions that no longer exist.
DELETE FROM "Notification" WHERE "kind" = 'BOOKING';
UPDATE "ShopMember" SET "permissions" = array_remove(array_remove("permissions", 'bookings.view'), 'bookings.manage');

-- AlterEnum
BEGIN;
CREATE TYPE "NotificationKind_new" AS ENUM ('INVOICE', 'REMINDER', 'PAID', 'RATE', 'SHOP_REVIEW', 'ANNOUNCEMENT', 'PAYOUT', 'REFUND', 'NOTE', 'NEW_REVIEW', 'REVIEW_REPLY', 'OFFER', 'STAFF');
ALTER TABLE "Notification" ALTER COLUMN "kind" TYPE "NotificationKind_new" USING ("kind"::text::"NotificationKind_new");
ALTER TYPE "NotificationKind" RENAME TO "NotificationKind_old";
ALTER TYPE "NotificationKind_new" RENAME TO "NotificationKind";
DROP TYPE "public"."NotificationKind_old";
COMMIT;

-- DropForeignKey
ALTER TABLE "Booking" DROP CONSTRAINT "Booking_customerId_fkey";

-- DropForeignKey
ALTER TABLE "Booking" DROP CONSTRAINT "Booking_offerId_fkey";

-- DropForeignKey
ALTER TABLE "Booking" DROP CONSTRAINT "Booking_productId_fkey";

-- DropForeignKey
ALTER TABLE "Booking" DROP CONSTRAINT "Booking_shopId_fkey";

-- DropForeignKey
ALTER TABLE "Product" DROP CONSTRAINT "Product_shopId_fkey";

-- DropTable
DROP TABLE "Booking";

-- DropTable
DROP TABLE "Product";

-- DropEnum
DROP TYPE "BookingFulfillment";

-- DropEnum
DROP TYPE "BookingKind";

-- DropEnum
DROP TYPE "BookingStatus";

-- DropEnum
DROP TYPE "ProductCondition";

-- DropEnum
DROP TYPE "ProductInstallation";

