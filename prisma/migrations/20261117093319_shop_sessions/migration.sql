-- CreateEnum
CREATE TYPE "ShopSessionKind" AS ENUM ('OWNER', 'EMPLOYEE');

-- CreateTable
CREATE TABLE "ShopSession" (
    "id" UUID NOT NULL,
    "kind" "ShopSessionKind" NOT NULL,
    "userId" UUID NOT NULL,
    "appSessionId" UUID NOT NULL,
    "memberId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "revokedReason" VARCHAR(40),

    CONSTRAINT "ShopSession_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ShopSession_appSessionId_idx" ON "ShopSession"("appSessionId");

-- CreateIndex
CREATE INDEX "ShopSession_memberId_idx" ON "ShopSession"("memberId");

-- AddForeignKey
ALTER TABLE "ShopSession" ADD CONSTRAINT "ShopSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShopSession" ADD CONSTRAINT "ShopSession_appSessionId_fkey" FOREIGN KEY ("appSessionId") REFERENCES "Session"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShopSession" ADD CONSTRAINT "ShopSession_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "ShopMember"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The kind is explicit and must match memberId: an employee session can never be read as an owner one.
ALTER TABLE "ShopSession" ADD CONSTRAINT "ShopSession_kind_member_check"
  CHECK (("kind" = 'OWNER' AND "memberId" IS NULL) OR ("kind" = 'EMPLOYEE' AND "memberId" IS NOT NULL));
