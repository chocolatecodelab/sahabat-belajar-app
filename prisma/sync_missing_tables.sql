-- ==============================================================================
-- SINKRONISASI TABEL TAMBAHAN SUPABASE (SAHABAT BELAJAR)
-- Jalankan di Supabase SQL Editor (atau via Supabase MCP execute_sql)
-- ==============================================================================

-- 1. PaymentAccount (Metode Pembayaran Bank & QRIS)
CREATE TABLE IF NOT EXISTS "PaymentAccount" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "type" TEXT NOT NULL DEFAULT 'BANK',
  "bankName" TEXT NOT NULL,
  "accountNumber" TEXT,
  "accountHolder" TEXT,
  "qrisImage" TEXT,
  "instructions" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO "PaymentAccount" ("id", "type", "bankName", "accountNumber", "accountHolder", "qrisImage", "instructions", "isActive", "sortOrder", "updatedAt")
VALUES
  ('acc_bca', 'BANK', 'Bank Central Asia (BCA)', '123-456-7890', 'Sahabat Belajar', NULL, 'Transfer tepat sesuai nominal tagihan hingga 3 digit terakhir untuk verifikasi otomatis.', true, 1, NOW()),
  ('acc_mandiri', 'BANK', 'Bank Mandiri', '137-00-1234567-8', 'Sahabat Belajar', NULL, 'Transfer ke rekening operasional resmi a.n. Sahabat Belajar.', true, 2, NOW()),
  ('acc_bsi', 'BANK', 'Bank Syariah Indonesia (BSI)', '712-3456-789', 'Sahabat Belajar', NULL, 'Transfer melalui ATM, BSI Mobile, atau transfer antarbank berstandar syariah.', true, 3, NOW()),
  ('acc_qris', 'QRIS', 'QRIS Sahabat Belajar', NULL, 'Sahabat Belajar', '/images/qris-placeholder.png', 'Scan barcode QRIS resmi dengan GoPay, OVO, Dana, ShopeePay, BCA Mobile, Livin, atau m-Banking apa pun.', true, 4, NOW())
ON CONFLICT ("id") DO NOTHING;

-- 2. NotificationSettings (Konfigurasi & Template Notifikasi WA/Email)
CREATE TABLE IF NOT EXISTS "NotificationSettings" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "whatsappProvider" TEXT NOT NULL DEFAULT 'SIMULATED',
  "whatsappApiToken" TEXT NOT NULL DEFAULT '',
  "whatsappEndpointUrl" TEXT NOT NULL DEFAULT '',
  "whatsappSenderNumber" TEXT NOT NULL DEFAULT '',
  "whatsappAdminNumber" TEXT NOT NULL DEFAULT '',
  "emailProvider" TEXT NOT NULL DEFAULT 'SIMULATED',
  "emailSmtpHost" TEXT NOT NULL DEFAULT 'smtp.gmail.com',
  "emailSmtpPort" INTEGER NOT NULL DEFAULT 587,
  "emailSmtpSecure" BOOLEAN NOT NULL DEFAULT false,
  "emailSmtpUser" TEXT NOT NULL DEFAULT '',
  "emailSmtpPass" TEXT NOT NULL DEFAULT '',
  "emailResendApiKey" TEXT NOT NULL DEFAULT '',
  "emailSenderName" TEXT NOT NULL DEFAULT 'Sahabat Belajar Akademik',
  "emailSenderAddress" TEXT NOT NULL DEFAULT 'halo@sahabatbelajar.id',
  "waEnabled_invoiceCreated" BOOLEAN NOT NULL DEFAULT true,
  "waEnabled_paymentVerified" BOOLEAN NOT NULL DEFAULT true,
  "waEnabled_submissionReviewed" BOOLEAN NOT NULL DEFAULT true,
  "waEnabled_certificateIssued" BOOLEAN NOT NULL DEFAULT true,
  "emailEnabled_invoiceCreated" BOOLEAN NOT NULL DEFAULT true,
  "emailEnabled_paymentVerified" BOOLEAN NOT NULL DEFAULT true,
  "emailEnabled_submissionReviewed" BOOLEAN NOT NULL DEFAULT true,
  "emailEnabled_certificateIssued" BOOLEAN NOT NULL DEFAULT true,
  "template_wa_invoiceCreated" TEXT NOT NULL DEFAULT '',
  "template_wa_paymentVerified" TEXT NOT NULL DEFAULT '',
  "template_wa_submissionReviewed" TEXT NOT NULL DEFAULT '',
  "template_wa_certificateIssued" TEXT NOT NULL DEFAULT '',
  "template_email_invoiceCreated" TEXT NOT NULL DEFAULT '',
  "template_email_paymentVerified" TEXT NOT NULL DEFAULT '',
  "template_email_submissionReviewed" TEXT NOT NULL DEFAULT '',
  "template_email_certificateIssued" TEXT NOT NULL DEFAULT '',
  "testOverridePhone" TEXT DEFAULT '',
  "testOverrideEmail" TEXT DEFAULT '',
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 3. NotificationLog (Riwayat Pengiriman Notifikasi)
CREATE TABLE IF NOT EXISTS "NotificationLog" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "channel" TEXT NOT NULL,
  "recipient" TEXT NOT NULL,
  "recipientName" TEXT,
  "event" TEXT NOT NULL,
  "subject" TEXT,
  "message" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'SIMULATED',
  "errorMessage" TEXT,
  "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "NotificationLog_channel_idx" ON "NotificationLog"("channel");
CREATE INDEX IF NOT EXISTS "NotificationLog_sentAt_idx" ON "NotificationLog"("sentAt");

-- 4. CMS Tampilan & Artikel (HeroSlide, Service, StatCounter, LearningStep, Advantage, Testimonial, SocialMedia, Category, Navigation)
CREATE TABLE IF NOT EXISTS "Category" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL UNIQUE,
  "slug" TEXT NOT NULL UNIQUE,
  "description" TEXT,
  "color" TEXT NOT NULL DEFAULT '#09408C',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "Navigation" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "label" TEXT NOT NULL,
  "type" TEXT NOT NULL DEFAULT 'CUSTOM',
  "url" TEXT,
  "pageId" TEXT REFERENCES "Page"("id") ON DELETE SET NULL,
  "categoryId" TEXT REFERENCES "Category"("id") ON DELETE SET NULL,
  "parentId" TEXT REFERENCES "Navigation"("id") ON DELETE SET NULL,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "location" TEXT NOT NULL DEFAULT 'HEADER',
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "openInNewTab" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "HeroSlide" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "title" TEXT NOT NULL,
  "subtitle" TEXT,
  "backgroundImage" TEXT NOT NULL,
  "ctaText" TEXT,
  "ctaLink" TEXT,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "Service" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "title" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "icon" TEXT NOT NULL,
  "link" TEXT,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "SocialMedia" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "platform" TEXT NOT NULL,
  "username" TEXT NOT NULL,
  "url" TEXT NOT NULL,
  "embedCode" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "StatCounter" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "value" TEXT NOT NULL,
  "label" TEXT NOT NULL,
  "icon" TEXT,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "LearningStep" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "stepNumber" INTEGER NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "icon" TEXT,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "Advantage" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "title" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "icon" TEXT NOT NULL,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "Testimonial" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL,
  "role" TEXT NOT NULL,
  "institution" TEXT,
  "content" TEXT NOT NULL,
  "avatar" TEXT,
  "rating" INTEGER NOT NULL DEFAULT 5,
  "achievement" TEXT,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 5. Tambahan kolom terbaru pada AcademicDocument & ExamQuestion (jika belum ada)
ALTER TABLE "AcademicDocument" ADD COLUMN IF NOT EXISTS "reviewedFileName" TEXT;
ALTER TABLE "AcademicDocument" ADD COLUMN IF NOT EXISTS "reviewedFileUrl" TEXT;
ALTER TABLE "ExamQuestion" ADD COLUMN IF NOT EXISTS "image" TEXT;
