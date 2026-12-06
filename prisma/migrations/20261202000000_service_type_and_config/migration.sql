-- AlterTable
ALTER TABLE "Lead" ADD COLUMN "serviceType" TEXT;

-- CreateTable
CREATE TABLE "ServiceConfig" (
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ServiceConfig_pkey" PRIMARY KEY ("key")
);
