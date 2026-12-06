-- CreateEnum
CREATE TYPE "ProductInstallation" AS ENUM ('NONE', 'INCLUDED', 'PAID');

-- CreateEnum
CREATE TYPE "BookingFulfillment" AS ENUM ('PICKUP', 'DELIVERY', 'INSTALL');

-- AlterTable
ALTER TABLE "Booking" ADD COLUMN     "deliveryAddress" VARCHAR(200) NOT NULL DEFAULT '',
ADD COLUMN     "fulfillment" "BookingFulfillment",
ADD COLUMN     "installPrice" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "deliveryAvailable" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "installOriginalPrice" INTEGER,
ADD COLUMN     "installPrice" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "installation" "ProductInstallation" NOT NULL DEFAULT 'NONE',
ADD COLUMN     "stock" INTEGER NOT NULL DEFAULT 1;

