-- AlterTable
ALTER TABLE "User" ADD COLUMN     "avatarFile" VARCHAR(60),
ADD COLUMN     "email" VARCHAR(254);

-- CreateTable
CREATE TABLE "Vehicle" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "make" VARCHAR(40) NOT NULL,
    "model" VARCHAR(40) NOT NULL,
    "year" INTEGER NOT NULL,
    "plate" VARCHAR(20) NOT NULL DEFAULT '',
    "color" VARCHAR(30) NOT NULL DEFAULT '',
    "nickname" VARCHAR(40) NOT NULL DEFAULT '',
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Vehicle_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "User_avatarFile_key" ON "User"("avatarFile");

-- CreateIndex
CREATE INDEX "Vehicle_userId_idx" ON "Vehicle"("userId");

-- AddForeignKey
ALTER TABLE "Vehicle" ADD CONSTRAINT "Vehicle_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
