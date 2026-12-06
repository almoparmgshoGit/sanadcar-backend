-- CreateEnum
CREATE TYPE "ShopMemberStatus" AS ENUM ('INVITED', 'ACTIVE', 'SUSPENDED', 'REMOVED');

-- CreateEnum
CREATE TYPE "ShopMemberRole" AS ENUM ('SUPERVISOR', 'CASHIER', 'TECHNICIAN', 'CUSTOM');

-- AlterEnum
ALTER TYPE "NotificationKind" ADD VALUE 'STAFF';

-- CreateTable
CREATE TABLE "ShopMember" (
    "id" UUID NOT NULL,
    "shopId" UUID NOT NULL,
    "phone" VARCHAR(9) NOT NULL,
    "userId" UUID,
    "name" VARCHAR(60) NOT NULL,
    "jobTitle" VARCHAR(60) NOT NULL DEFAULT '',
    "role" "ShopMemberRole" NOT NULL,
    "permissions" TEXT[],
    "status" "ShopMemberStatus" NOT NULL DEFAULT 'INVITED',
    "invitedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "joinedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShopMember_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShopActivity" (
    "id" UUID NOT NULL,
    "shopId" UUID NOT NULL,
    "actorId" UUID,
    "memberId" UUID,
    "actorName" VARCHAR(60) NOT NULL,
    "action" VARCHAR(40) NOT NULL,
    "targetId" VARCHAR(64),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ShopActivity_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ShopMember_phone_status_idx" ON "ShopMember"("phone", "status");

-- CreateIndex
CREATE INDEX "ShopMember_userId_status_idx" ON "ShopMember"("userId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ShopMember_shopId_phone_key" ON "ShopMember"("shopId", "phone");

-- CreateIndex
CREATE INDEX "ShopActivity_shopId_createdAt_idx" ON "ShopActivity"("shopId", "createdAt");

-- CreateIndex
CREATE INDEX "ShopActivity_memberId_createdAt_idx" ON "ShopActivity"("memberId", "createdAt");

-- AddForeignKey
ALTER TABLE "ShopMember" ADD CONSTRAINT "ShopMember_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShopMember" ADD CONSTRAINT "ShopMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShopActivity" ADD CONSTRAINT "ShopActivity_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShopActivity" ADD CONSTRAINT "ShopActivity_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShopActivity" ADD CONSTRAINT "ShopActivity_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "ShopMember"("id") ON DELETE SET NULL ON UPDATE CASCADE;
