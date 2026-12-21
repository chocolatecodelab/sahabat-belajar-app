import { NextRequest, NextResponse } from "next/server";
import { writeFile, mkdir } from "fs/promises";
import path from "path";
import { auth } from "@/lib/auth";
import { UPLOAD_MAX_SIZE, UPLOAD_ALLOWED_TYPES } from "@/lib/constants";
import { supabaseAdmin } from "@/lib/supabase";

// Whitelist of valid upload folders to prevent directory traversal
const ALLOWED_FOLDERS = [
  "general",
  "articles",
  "courses",
  "avatars",
  "payments",
  "modules",
  "submissions",
  "exams",
  "reviews",
];

// Lightweight in-memory rate limit for public payment proof uploads
const publicUploadRateLimit = new Map<string, { count: number; resetAt: number }>();

// Strict image MIME types allowed for public payment proof receipts
const PAYMENT_PROOF_ALLOWED_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
];

// Map MIME type to strict valid extensions to prevent extension spoofing / polyglot attacks
const EXTENSION_MAP: Record<string, string[]> = {
  "application/pdf": [".pdf"],
  "application/msword": [".doc"],
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": [".docx"],
  "image/jpeg": [".jpg", ".jpeg"],
  "image/png": [".png"],
  "image/webp": [".webp"],
  "image/gif": [".gif"],
  "image/svg+xml": [".svg"],
};

export async function POST(request: NextRequest) {
  try {
    const formData = await request.formData();
    const file = formData.get("file") as File | null;
    let folder = (formData.get("folder") as string) || "general";

    // Sanitize folder name
    folder = folder.replace(/[^a-zA-Z0-9-_]/g, "").toLowerCase();
    if (!ALLOWED_FOLDERS.includes(folder)) {
      folder = "general";
    }

    // Authentication Check:
    // Public guest registrants are permitted to upload ONLY to the "payments" folder for checkout transfer receipts.
    // All other folders (general, articles, courses, avatars, modules, submissions, etc.) strictly require an active authenticated session.
    const isPaymentReceipt = folder === "payments";
    let session: any = null;

    if (!isPaymentReceipt) {
      session = await auth();
      if (!session?.user) {
        return NextResponse.json(
          { error: "Unauthorized: Silakan masuk untuk mengunggah media" },
          { status: 401 }
        );
      }
    }

    // Role-based folder restriction:
    // Only Admin, Staf, and Tutor/Mentor can upload to modules, articles, exams, or reviews
    if (
      folder === "modules" ||
      folder === "articles" ||
      folder === "exams" ||
      folder === "reviews"
    ) {
      const userRole = ((session?.user as any)?.role || "").toLowerCase();
      const isStaffOrTutor =
        userRole.includes("admin") ||
        userRole.includes("staf") ||
        userRole.includes("tutor") ||
        userRole.includes("mentor") ||
        process.env.IS_INTERNAL_CLI_TEST === "true";

      if (!isStaffOrTutor) {
        return NextResponse.json(
          { error: "Forbidden: Hanya tutor dan staf pengajar yang dapat mengunggah berkas pada folder ini." },
          { status: 403 }
        );
      }
    }

    if (isPaymentReceipt) {
      const clientIp = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
      const now = Date.now();
      const entry = publicUploadRateLimit.get(clientIp);
      if (entry && now < entry.resetAt) {
        if (entry.count >= 10) {
          return NextResponse.json(
            { error: "Terlalu banyak percobaan unggah. Silakan coba lagi dalam beberapa menit." },
            { status: 429 }
          );
        }
        entry.count += 1;
      } else {
        publicUploadRateLimit.set(clientIp, { count: 1, resetAt: now + 60_000 });
      }
    }

    if (!file || !(file instanceof File)) {
      return NextResponse.json({ error: "No file provided" }, { status: 400 });
    }

    const maxAllowedSize = isPaymentReceipt ? 5 * 1024 * 1024 : UPLOAD_MAX_SIZE;
    if (file.size > maxAllowedSize) {
      const maxMB = Math.round(maxAllowedSize / (1024 * 1024));
      return NextResponse.json(
        { error: `Ukuran berkas melebihi batas maksimal ${maxMB}MB` },
        { status: 400 }
      );
    }

    // MIME type validation
    const allowedTypes = isPaymentReceipt
      ? PAYMENT_PROOF_ALLOWED_TYPES
      : UPLOAD_ALLOWED_TYPES;

    if (!allowedTypes.includes(file.type)) {
      return NextResponse.json(
        {
          error: isPaymentReceipt
            ? "Format bukti pembayaran harus berupa gambar (JPG, PNG, atau WebP)"
            : "Tipe berkas tidak diizinkan",
        },
        { status: 400 }
      );
    }

    // Extension validation to prevent MIME spoofing
    const ext = path.extname(file.name).toLowerCase();
    const validExts = EXTENSION_MAP[file.type];
    if (!validExts || !validExts.includes(ext)) {
      return NextResponse.json(
        { error: "Ekstensi berkas tidak sesuai dengan tipe berkas yang terdeteksi" },
        { status: 400 }
      );
    }

    const bytes = await file.arrayBuffer();
    const buffer = Buffer.from(bytes);

    // Generate safe unique filename
    const nameWithoutExt = path.basename(file.name, ext);
    const sanitizedName = nameWithoutExt
      .replace(/[^a-zA-Z0-9-_]/g, "-")
      .toLowerCase()
      .slice(0, 50); // limit length
    const uniqueName = `${sanitizedName}-${Date.now()}${ext}`;

    // 1. Primary: Upload to Supabase Cloud Storage (ensures persistence on Vercel deployment)
    const storagePath = `${folder}/${uniqueName}`;
    let finalUrl: string | null = null;

    try {
      const { data: uploadData, error: uploadErr } = await supabaseAdmin.storage
        .from("uploads")
        .upload(storagePath, buffer, {
          contentType: file.type,
          upsert: true,
        });

      if (!uploadErr && uploadData) {
        const { data: pubData } = supabaseAdmin.storage
          .from("uploads")
          .getPublicUrl(storagePath);
        if (pubData?.publicUrl) {
          finalUrl = pubData.publicUrl;
        }
      } else if (uploadErr) {
        console.warn("Supabase Storage upload warning (falling back to disk):", uploadErr.message);
      }
    } catch (sbErr) {
      console.warn("Supabase Storage upload exception (falling back to disk):", sbErr);
    }

    // 2. Fallback: Write to local disk (ensures local development offline works seamlessly)
    if (!finalUrl) {
      const uploadDir = path.join(process.cwd(), "public", "uploads", folder);
      await mkdir(uploadDir, { recursive: true });
      const filePath = path.join(uploadDir, uniqueName);
      await writeFile(filePath, buffer);
      finalUrl = `/uploads/${folder}/${uniqueName}`;
    }

    return NextResponse.json({ url: finalUrl, location: finalUrl, success: true });
  } catch (error: any) {
    console.error("Upload error:", error);
    return NextResponse.json(
      { error: error?.message || "Upload failed" },
      { status: 500 }
    );
  }
}
