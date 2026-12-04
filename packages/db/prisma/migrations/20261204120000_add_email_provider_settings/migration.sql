-- Fork: per-project email sending provider (SES stays the default when no row exists).
-- New, empty table, so creating it takes no meaningful lock.

-- CreateEnum
CREATE TYPE "EmailProviderType" AS ENUM ('SES', 'RESEND');

-- CreateTable
CREATE TABLE "email_provider_settings" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "activeProvider" "EmailProviderType" NOT NULL DEFAULT 'SES',
    "sesEnabled" BOOLEAN NOT NULL DEFAULT true,
    "resendEnabled" BOOLEAN NOT NULL DEFAULT false,
    "resendApiKey" TEXT,
    "resendWebhookSecret" TEXT,
    "resendRateLimit" INTEGER NOT NULL DEFAULT 2,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "email_provider_settings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "email_provider_settings_projectId_key" ON "email_provider_settings"("projectId");

-- AddForeignKey
ALTER TABLE "email_provider_settings" ADD CONSTRAINT "email_provider_settings_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
