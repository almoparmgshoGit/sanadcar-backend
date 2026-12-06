-- CreateEnum
CREATE TYPE "PolicyKind" AS ENUM ('TERMS', 'PRIVACY');

-- CreateTable
CREATE TABLE "PolicyPage" (
    "kind" "PolicyKind" NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "body" TEXT NOT NULL,
    "published" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "updatedById" UUID,

    CONSTRAINT "PolicyPage_pkey" PRIMARY KEY ("kind")
);

-- AddForeignKey
ALTER TABLE "PolicyPage" ADD CONSTRAINT "PolicyPage_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "Staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;
