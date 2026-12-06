-- CreateEnum
CREATE TYPE "SendStatus" AS ENUM ('PENDING', 'SENT', 'DELIVERED', 'READ', 'FAILED');

-- CreateTable
CREATE TABLE "Lead" (
    "placeId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" TEXT,
    "niche" TEXT,
    "phone" TEXT,
    "rawPhone" TEXT,
    "address" TEXT,
    "subArea" TEXT,
    "city" TEXT,
    "websiteUrl" TEXT,
    "rating" DOUBLE PRECISION,
    "auditIssues" TEXT[],
    "leadType" TEXT NOT NULL,
    "auditScore" INTEGER,
    "hasSsl" BOOLEAN,
    "isSent" BOOLEAN NOT NULL DEFAULT false,
    "sentMessageNumber" INTEGER NOT NULL DEFAULT 0,
    "isInterested" BOOLEAN NOT NULL DEFAULT true,
    "lastSentAt" TIMESTAMP(3),
    "lastInboundAt" TIMESTAMP(3),
    "awaitingHumanReply" BOOLEAN NOT NULL DEFAULT false,
    "lastError" TEXT,
    "failedAttempts" INTEGER NOT NULL DEFAULT 0,
    "isUnreachable" BOOLEAN NOT NULL DEFAULT false,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Lead_pkey" PRIMARY KEY ("placeId")
);

-- CreateTable
CREATE TABLE "ArchivedLead" (
    "id" TEXT NOT NULL,
    "placeId" TEXT,
    "phone" TEXT,
    "reason" TEXT NOT NULL,
    "snapshot" JSONB,
    "archivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ArchivedLead_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SendLog" (
    "id" TEXT NOT NULL,
    "placeId" TEXT NOT NULL,
    "messageNumber" INTEGER NOT NULL,
    "templateName" TEXT NOT NULL,
    "status" "SendStatus" NOT NULL DEFAULT 'PENDING',
    "waMessageId" TEXT,
    "errorCode" INTEGER,
    "error" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "sentAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "readAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SendLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WebhookEvent" (
    "id" TEXT NOT NULL,
    "eventKey" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "waId" TEXT,
    "payload" JSONB NOT NULL,
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WebhookEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RunReport" (
    "id" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "eligible" INTEGER NOT NULL DEFAULT 0,
    "attempted" INTEGER NOT NULL DEFAULT 0,
    "sent" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,
    "skipped" INTEGER NOT NULL DEFAULT 0,
    "completed" INTEGER NOT NULL DEFAULT 0,
    "aborted" BOOLEAN NOT NULL DEFAULT false,
    "abortReason" TEXT,

    CONSTRAINT "RunReport_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Lead_isInterested_sentMessageNumber_lastSentAt_idx" ON "Lead"("isInterested", "sentMessageNumber", "lastSentAt");

-- CreateIndex
CREATE INDEX "Lead_phone_idx" ON "Lead"("phone");

-- CreateIndex
CREATE UNIQUE INDEX "ArchivedLead_placeId_key" ON "ArchivedLead"("placeId");

-- CreateIndex
CREATE INDEX "ArchivedLead_phone_idx" ON "ArchivedLead"("phone");

-- CreateIndex
CREATE UNIQUE INDEX "SendLog_waMessageId_key" ON "SendLog"("waMessageId");

-- CreateIndex
CREATE UNIQUE INDEX "SendLog_placeId_messageNumber_key" ON "SendLog"("placeId", "messageNumber");

-- CreateIndex
CREATE UNIQUE INDEX "WebhookEvent_eventKey_key" ON "WebhookEvent"("eventKey");

-- AddForeignKey
ALTER TABLE "SendLog" ADD CONSTRAINT "SendLog_placeId_fkey" FOREIGN KEY ("placeId") REFERENCES "Lead"("placeId") ON DELETE CASCADE ON UPDATE CASCADE;
