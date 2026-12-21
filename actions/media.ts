"use server";

import { revalidatePath } from "next/cache";
import { supabaseAdmin } from "@/lib/supabase";
import { requirePermission } from "@/lib/auth";
import type { ActionResponse } from "@/types";
import { writeFile, unlink, readdir, stat, mkdir } from "fs/promises";
import path from "path";
import { UPLOAD_MAX_SIZE, UPLOAD_ALLOWED_TYPES } from "@/lib/constants";

function safeRevalidatePath(p: string) {
  try {
    revalidatePath(p);
  } catch {
    // Non-HTTP execution fallback
  }
}

export type MediaItem = {
  id: string;
  filename: string;
  originalName: string;
  url: string;
  mimeType: string;
  size: number;
  folder: string;
  uploadedById?: string | null;
  uploadedBy?: { name: string } | null;
  createdAt: string;
  updatedAt: string;
};

const ALLOWED_UPLOAD_FOLDERS = new Set([
  "general",
  "articles",
  "courses",
  "avatars",
  "payments",
  "modules",
  "submissions",
  "exams",
  "reviews",
  "covers",
  "pages",
]);

const MIME_TO_EXTENSIONS: Record<string, string[]> = {
  "image/jpeg": [".jpg", ".jpeg"],
  "image/png": [".png"],
  "image/gif": [".gif"],
  "image/webp": [".webp"],
  "application/pdf": [".pdf"],
  "application/msword": [".doc"],
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": [".docx"],
};

function getBaseUploadsDir(): string {
  return path.resolve(process.cwd(), "public", "uploads");
}

function isInsideUploadsDir(targetPath: string): boolean {
  const baseDir = getBaseUploadsDir();
  const resolved = path.resolve(targetPath);
  return resolved.startsWith(baseDir + path.sep);
}

/**
 * Scan public/uploads directory and index any existing files into MediaFile table
 */
export async function syncExistingUploads(): Promise<void> {
  await requirePermission("media.create");

  try {
    const baseUploadsDir = path.join(process.cwd(), "public", "uploads");
    await mkdir(baseUploadsDir, { recursive: true });

    const folders = await readdir(baseUploadsDir, { withFileTypes: true });

    for (const folderDirent of folders) {
      if (!folderDirent.isDirectory()) continue;
      const folderName = folderDirent.name;
      const folderPath = path.join(baseUploadsDir, folderName);
      const files = await readdir(folderPath, { withFileTypes: true });

      for (const fileDirent of files) {
        if (!fileDirent.isFile()) continue;
        const filename = fileDirent.name;
        const filePath = path.join(folderPath, filename);
        const fileStat = await stat(filePath);

        const url = `/uploads/${folderName}/${filename}`;
        const ext = path.extname(filename).toLowerCase();
        
        // Skip non-media configuration/manifest files
        if (ext === ".webmanifest" || ext === ".map" || ext === ".json") continue;

        let mimeType = "image/jpeg";
        if (ext === ".png") mimeType = "image/png";
        else if (ext === ".webp") mimeType = "image/webp";
        else if (ext === ".gif") mimeType = "image/gif";
        else if (ext === ".svg") mimeType = "image/svg+xml";
        else if (ext === ".pdf") mimeType = "application/pdf";
        else if (ext === ".ico") mimeType = "image/x-icon";

        // Check if already indexed
        const { data: existing } = await supabaseAdmin
          .from("MediaFile")
          .select("id")
          .eq("url", url)
          .maybeSingle();

        if (!existing) {
          await supabaseAdmin.from("MediaFile").insert({
            id: `media_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
            filename: filename,
            originalName: filename,
            url: url,
            mimeType: mimeType,
            size: fileStat.size,
            folder: folderName,
            createdAt: fileStat.birthtime.toISOString(),
            updatedAt: fileStat.mtime.toISOString(),
          });
        }
      }
    }
  } catch (err) {
    console.error("Auto sync existing uploads error:", err);
  }
}

/**
 * Get media files with filtering, search, and pagination
 */
export async function getMediaFiles(params?: {
  folder?: string;
  search?: string;
  page?: number;
  limit?: number;
}): Promise<{ data: MediaItem[]; total: number; folders: string[] }> {
  await requirePermission("media.read");

  try {
    // Run sync on load if caller also has media.create permission
    try {
      await syncExistingUploads();
    } catch {
      // Ignore if caller only has media.read
    }

    const folder = params?.folder && params.folder !== "all" ? params.folder : undefined;
    const rawSearch = params?.search?.trim();
    const search = rawSearch ? rawSearch.replace(/[,()"\\%*]/g, "").trim() : "";
    const page = params?.page || 1;
    const limit = params?.limit || 24;
    const offset = (page - 1) * limit;

    let query = supabaseAdmin
      .from("MediaFile")
      .select("*, uploadedBy:User(name)", { count: "exact" });

    if (folder) {
      query = query.eq("folder", folder);
    }

    if (search) {
      query = query.or(`originalName.ilike.%${search}%,filename.ilike.%${search}%`);
    }

    const { data, count, error } = await query
      .order("createdAt", { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) {
      console.error("Error fetching media files:", error);
      return { data: [], total: 0, folders: [] };
    }

    // Get unique folders list
    const { data: folderData } = await supabaseAdmin
      .from("MediaFile")
      .select("folder");
    
    const uniqueFolders = Array.from(
      new Set((folderData || []).map((f: any) => f.folder).filter(Boolean))
    );

    return {
      data: (data || []).map((item: any) => ({
        ...item,
        uploadedBy: Array.isArray(item.uploadedBy) ? item.uploadedBy[0] : item.uploadedBy,
      })),
      total: count || 0,
      folders: uniqueFolders.length > 0 ? uniqueFolders : ["covers", "pages", "general", "avatars"],
    };
  } catch (error) {
    console.error("getMediaFiles error:", error);
    return { data: [], total: 0, folders: [] };
  }
}

/**
 * Upload a media file directly through Server Action
 */
export async function uploadMediaFile(formData: FormData): Promise<ActionResponse<MediaItem>> {
  const session = await requirePermission("media.create");

  try {
    const file = formData.get("file") as File;
    const rawFolder = ((formData.get("folder") as string) || "general").trim().toLowerCase();
    const folder = ALLOWED_UPLOAD_FOLDERS.has(rawFolder) ? rawFolder : "general";

    if (!file) {
      return { success: false, message: "Pilih file yang ingin diunggah" };
    }

    if (file.size > UPLOAD_MAX_SIZE) {
      const maxMb = Math.round(UPLOAD_MAX_SIZE / (1024 * 1024));
      return { success: false, message: `Ukuran file melebihi batas maksimal ${maxMb}MB` };
    }

    const allowedExts = MIME_TO_EXTENSIONS[file.type];
    if (!allowedExts || !UPLOAD_ALLOWED_TYPES.includes(file.type)) {
      return { success: false, message: `Format file ${file.type || "tidak diketahui"} tidak didukung` };
    }

    // Strict extension validation against MIME type (blocks SVG, HTML, JS, etc.)
    const ext = path.extname(file.name).toLowerCase();
    if (!ext || !allowedExts.includes(ext)) {
      return {
        success: false,
        message: `Ekstensi file (${ext || "kosong"}) tidak sesuai dengan tipe file (${file.type})`,
      };
    }

    const bytes = await file.arrayBuffer();
    const buffer = Buffer.from(bytes);

    // Clean & unique filename
    const nameWithoutExt = path.basename(file.name, path.extname(file.name));
    const sanitizedName =
      nameWithoutExt
        .replace(/[^a-zA-Z0-9-_]/g, "-")
        .toLowerCase()
        .replace(/^-+|-+$/g, "") || "file";
    const uniqueName = `${sanitizedName}-${Date.now()}${ext}`;

    const uploadDir = path.resolve(getBaseUploadsDir(), folder);
    const filePath = path.resolve(uploadDir, uniqueName);

    if (!isInsideUploadsDir(filePath)) {
      return { success: false, message: "Path tujuan unggahan tidak valid" };
    }

    await mkdir(uploadDir, { recursive: true });
    await writeFile(filePath, buffer);

    const url = `/uploads/${folder}/${uniqueName}`;
    const id = `media_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    const { data: mediaRecord, error } = await supabaseAdmin
      .from("MediaFile")
      .insert({
        id,
        filename: uniqueName,
        originalName: file.name,
        url,
        mimeType: file.type,
        size: file.size,
        folder,
        uploadedById: session?.user?.id || null,
      })
      .select("*, uploadedBy:User(name)")
      .single();

    if (error || !mediaRecord) {
      console.error("Database insert error for MediaFile:", error);
      try {
        await unlink(filePath);
      } catch {
        // Ignore cleanup failure
      }
      return {
        success: false,
        message: error?.message || "Gagal menyimpan metadata file media ke database",
      };
    }

    safeRevalidatePath("/dashboard/media");
    safeRevalidatePath("/dashboard");

    return {
      success: true,
      message: "File berhasil diunggah ke pustaka media",
      data: {
        ...mediaRecord,
        uploadedBy: Array.isArray(mediaRecord.uploadedBy)
          ? mediaRecord.uploadedBy[0]
          : mediaRecord.uploadedBy,
      },
    };
  } catch (error: any) {
    console.error("uploadMediaFile error:", error);
    return { success: false, message: error?.message || "Gagal mengunggah file" };
  }
}

/**
 * Delete a media file from disk and database
 */
export async function deleteMediaFile(id: string): Promise<ActionResponse> {
  await requirePermission("media.delete");

  try {
    const { data: media, error } = await supabaseAdmin
      .from("MediaFile")
      .select("*")
      .eq("id", id)
      .single();

    if (error || !media) {
      return { success: false, message: "File media tidak ditemukan" };
    }

    // Verify resolved disk path stays inside public/uploads before deleting
    const relativeUrl = String(media.url || "").replace(/^\/+/, "");
    const filePath = path.resolve(process.cwd(), "public", relativeUrl);
    if (!isInsideUploadsDir(filePath)) {
      return { success: false, message: "Path file media tidak valid" };
    }

    // Delete physical file from disk
    try {
      await unlink(filePath);
    } catch (fsErr) {
      console.warn("Could not delete physical file:", fsErr);
    }

    // Delete record from database
    const { error: deleteError } = await supabaseAdmin
      .from("MediaFile")
      .delete()
      .eq("id", id);

    if (deleteError) {
      console.error("Database delete error for MediaFile:", deleteError);
      return {
        success: false,
        message: deleteError.message || "Gagal menghapus data file media dari database",
      };
    }

    safeRevalidatePath("/dashboard/media");
    return { success: true, message: "File media berhasil dihapus" };
  } catch (error: any) {
    console.error("deleteMediaFile error:", error);
    return { success: false, message: "Gagal menghapus file media" };
  }
}
