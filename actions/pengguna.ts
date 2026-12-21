"use server";

import { revalidatePath } from "next/cache";
import { supabaseAdmin } from "@/lib/supabase";
import { requireAdminOnly, requirePermission } from "@/lib/auth";
import { hash } from "bcryptjs";
import { z } from "zod";
import type { ActionResponse } from "@/types";

function isCallerSuperAdmin(session: any): boolean {
  const roleId = String(session?.user?.roleId || "").trim().toLowerCase();
  const roleName = String(session?.user?.role || "").trim().toLowerCase();
  return roleId === "role_superadmin" || roleName === "super admin";
}

function isSuperAdminRole(roleId?: string | null, roleName?: string | null): boolean {
  const id = String(roleId || "").trim().toLowerCase();
  const name = String(roleName || "").trim().toLowerCase();
  return id === "role_superadmin" || name === "super admin";
}

function isAdminOrSuperAdminRole(roleId?: string | null, roleName?: string | null): boolean {
  const id = String(roleId || "").trim().toLowerCase();
  const name = String(roleName || "").trim().toLowerCase();
  return id === "role_superadmin" || id === "role_admin" || name === "super admin" || name === "admin";
}

const createUserSchema = z.object({
  name: z.string().min(1, "Nama wajib diisi").max(255),
  email: z.string().trim().email("Email tidak valid"),
  password: z.string().min(6, "Password minimal 6 karakter").max(72, "Password maksimal 72 karakter"),
  roleId: z.string().min(1, "Role wajib dipilih"),
});

const updateUserSchema = z.object({
  name: z.string().min(1, "Nama wajib diisi").max(255),
  email: z.string().trim().email("Email tidak valid"),
  password: z.string().optional(),
  roleId: z.string().min(1, "Role wajib dipilih"),
  avatar: z.string().optional().nullable(),
});

export async function getUsers(
  page: number = 1,
  perPage: number = 10,
  search?: string
) {
  await requirePermission("user.read");

  let query = supabaseAdmin
    .from("User")
    .select(`
      id,
      name,
      email,
      avatar,
      roleId,
      createdAt,
      updatedAt,
      role:Role(name)
    `, { count: "exact" });

  if (search) {
    const sanitized = search.replace(/[,()"\\%*]/g, "").trim();
    if (sanitized) {
      query = query.or(`name.ilike.%${sanitized}%,email.ilike.%${sanitized}%`);
    }
  }

  const from = (page - 1) * perPage;
  const to = from + perPage - 1;

  const { data: users, count, error } = await query
    .order("createdAt", { ascending: false })
    .range(from, to);

  if (error) {
    console.error("Error getUsers:", error);
    return { data: [], meta: { page, perPage, total: 0, totalPages: 0 } };
  }

  const total = count || 0;
  return {
    data: (users || []).map((u: any) => {
      const roleObj = Array.isArray(u.role) ? u.role[0] : u.role;
      return {
        ...u,
        role: roleObj || { name: "Peserta (Student)" },
      };
    }),
    meta: {
      page,
      perPage,
      total,
      totalPages: Math.ceil(total / perPage),
    },
  };
}

export async function createUser(formData: FormData): Promise<ActionResponse> {
  const session = await requireAdminOnly();
  await requirePermission("user.create");

  const raw = {
    name: formData.get("name") as string,
    email: formData.get("email") as string,
    password: formData.get("password") as string,
    roleId: formData.get("roleId") as string,
  };

  const parsed = createUserSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      success: false,
      message: "Validasi gagal",
      errors: parsed.error.flatten().fieldErrors,
    };
  }

  if (!isCallerSuperAdmin(session)) {
    if (isSuperAdminRole(parsed.data.roleId)) {
      return { success: false, message: "Hanya Super Admin yang dapat menetapkan role Super Admin" };
    }
    const { data: targetRole } = await supabaseAdmin
      .from("Role")
      .select("id, name")
      .eq("id", parsed.data.roleId)
      .maybeSingle();
    if (isSuperAdminRole(targetRole?.id, targetRole?.name)) {
      return { success: false, message: "Hanya Super Admin yang dapat menetapkan role Super Admin" };
    }
  }

  const email = parsed.data.email.trim().toLowerCase();

  const { data: existing } = await supabaseAdmin
    .from("User")
    .select("id")
    .eq("email", email)
    .maybeSingle();

  if (existing) {
    return { success: false, message: "Email sudah terdaftar" };
  }

  const hashedPassword = await hash(parsed.data.password, 12);
  const id = `user_${Date.now()}`;

  const { error } = await supabaseAdmin.from("User").insert({
    id,
    name: parsed.data.name,
    email,
    password: hashedPassword,
    roleId: parsed.data.roleId,
  });

  if (error) return { success: false, message: error.message };

  revalidatePath("/dashboard/pengguna");
  return { success: true, message: "Pengguna berhasil dibuat" };
}

export async function updateUser(
  id: string,
  formData: FormData
): Promise<ActionResponse> {
  const session = await requireAdminOnly();
  await requirePermission("user.update");

  const raw = {
    name: formData.get("name") as string,
    email: formData.get("email") as string,
    password: (formData.get("password") as string) || undefined,
    roleId: formData.get("roleId") as string,
    avatar: (formData.get("avatar") as string) || null,
  };

  const parsed = updateUserSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      success: false,
      message: "Validasi gagal",
      errors: parsed.error.flatten().fieldErrors,
    };
  }

  const { data: existingUser } = await supabaseAdmin
    .from("User")
    .select("id, roleId, role:Role(id, name)")
    .eq("id", id)
    .maybeSingle();

  if (!existingUser) {
    return { success: false, message: "Pengguna tidak ditemukan" };
  }

  const existingRoleObj = Array.isArray(existingUser.role)
    ? existingUser.role[0]
    : existingUser.role;

  if (!isCallerSuperAdmin(session)) {
    if (isSuperAdminRole(existingUser.roleId, existingRoleObj?.name)) {
      return { success: false, message: "Hanya Super Admin yang dapat mengubah akun Super Admin" };
    }
    if (isSuperAdminRole(parsed.data.roleId)) {
      return { success: false, message: "Hanya Super Admin yang dapat menetapkan role Super Admin" };
    }
    const { data: targetRole } = await supabaseAdmin
      .from("Role")
      .select("id, name")
      .eq("id", parsed.data.roleId)
      .maybeSingle();
    if (isSuperAdminRole(targetRole?.id, targetRole?.name)) {
      return { success: false, message: "Hanya Super Admin yang dapat menetapkan role Super Admin" };
    }
  }

  const email = parsed.data.email.trim().toLowerCase();

  const { data: duplicateEmail } = await supabaseAdmin
    .from("User")
    .select("id")
    .eq("email", email)
    .neq("id", id)
    .maybeSingle();

  if (duplicateEmail) {
    return { success: false, message: "Email sudah digunakan oleh pengguna lain" };
  }

  const updateData: Record<string, any> = {
    name: parsed.data.name,
    email,
    roleId: parsed.data.roleId,
    updatedAt: new Date().toISOString(),
  };

  if (parsed.data.avatar !== undefined) {
    updateData.avatar = parsed.data.avatar;
  }

  const rawPassword = parsed.data.password;
  if (rawPassword !== undefined && rawPassword.trim().length > 0) {
    if (rawPassword.length < 6) {
      return { success: false, message: "Password minimal 6 karakter" };
    }
    if (rawPassword.length > 72) {
      return { success: false, message: "Password maksimal 72 karakter" };
    }
    updateData.password = await hash(rawPassword, 12);
  }

  const { error } = await supabaseAdmin
    .from("User")
    .update(updateData)
    .eq("id", id);

  if (error) return { success: false, message: error.message };

  revalidatePath("/dashboard/pengguna");
  return { success: true, message: "Pengguna berhasil diperbarui" };
}

export async function deleteUser(id: string): Promise<ActionResponse> {
  const session = await requireAdminOnly();
  await requirePermission("user.delete");

  if (session.user.id === id) {
    return { success: false, message: "Tidak dapat menghapus akun sendiri" };
  }

  const { data: targetUser } = await supabaseAdmin
    .from("User")
    .select("id, roleId, role:Role(id, name)")
    .eq("id", id)
    .maybeSingle();

  if (!targetUser) {
    return { success: false, message: "Pengguna tidak ditemukan" };
  }

  const targetRoleObj = Array.isArray(targetUser.role)
    ? targetUser.role[0]
    : targetUser.role;

  if (!isCallerSuperAdmin(session) && isSuperAdminRole(targetUser.roleId, targetRoleObj?.name)) {
    return { success: false, message: "Hanya Super Admin yang dapat menghapus akun Super Admin" };
  }

  const { error } = await supabaseAdmin.from("User").delete().eq("id", id);
  if (error) return { success: false, message: error.message };

  revalidatePath("/dashboard/pengguna");
  return { success: true, message: "Pengguna berhasil dihapus" };
}

import { syncDatabasePermissions, ALL_SYSTEM_PERMISSIONS, SYSTEM_MODULES } from "@/lib/rbac_registry";

function safeRevalidatePath(path: string) {
  try {
    revalidatePath(path);
  } catch {
    // Non-HTTP context fallback
  }
}

export async function getRoles() {
  await requirePermission("role.read");

  try {
    // Ensure permissions are in sync
    await syncDatabasePermissions();

    // 1. Fetch all roles
    const { data: roles, error: rErr } = await supabaseAdmin
      .from("Role")
      .select("id, name, description, createdAt, updatedAt")
      .order("name", { ascending: true });

    if (rErr || !roles) {
      console.error("getRoles error:", rErr);
      return [];
    }

    // 2. Fetch all permission pivot links
    const { data: pivots } = await supabaseAdmin
      .from("_PermissionToRole")
      .select("A, B");

    // 3. Fetch all permissions catalog
    const { data: perms } = await supabaseAdmin
      .from("Permission")
      .select("id, name, module, action");

    const permMap = new Map((perms || []).map((p: any) => [p.id, p]));

    // 4. Count users per role
    const { data: users } = await supabaseAdmin
      .from("User")
      .select("roleId");

    const userCountMap = new Map<string, number>();
    (users || []).forEach((u: any) => {
      if (u.roleId) {
        userCountMap.set(u.roleId, (userCountMap.get(u.roleId) || 0) + 1);
      }
    });

    return roles.map((role: any) => {
      const rolePermIds = (pivots || []).filter((p: any) => p.B === role.id).map((p: any) => p.A);
      const rolePerms = rolePermIds.map((pId: string) => permMap.get(pId)).filter(Boolean);

      return {
        id: role.id,
        name: role.name,
        description: role.description,
        createdAt: role.createdAt,
        updatedAt: role.updatedAt,
        permissions: rolePerms,
        _count: { users: userCountMap.get(role.id) || 0 },
      };
    });
  } catch (err) {
    console.error("getRoles fatal error:", err);
    return [];
  }
}

export async function getAllPermissions() {
  await requirePermission("role.read");

  try {
    await syncDatabasePermissions();

    const { data: perms } = await supabaseAdmin
      .from("Permission")
      .select("*")
      .order("module", { ascending: true })
      .order("action", { ascending: true });

    const descMap = new Map(ALL_SYSTEM_PERMISSIONS.map((p) => [p.name, { label: p.label, description: p.description }]));

    return (perms || []).map((p: any) => ({
      ...p,
      label: descMap.get(p.name)?.label || p.name,
      description: descMap.get(p.name)?.description || `Izin untuk ${p.action} pada modul ${p.module}`,
    }));
  } catch (err) {
    console.error("getAllPermissions error:", err);
    return ALL_SYSTEM_PERMISSIONS;
  }
}

export async function createRole(formData: FormData): Promise<ActionResponse<{ id: string }>> {
  await requireAdminOnly();
  await requirePermission("role.create");

  try {
    const name = (formData.get("name") as string)?.trim();
    const description = (formData.get("description") as string)?.trim() || null;
    const permissionIds = formData.getAll("permissions") as string[];
    const uniquePermissionIds = Array.from(new Set(permissionIds.filter(Boolean)));

    if (!name) {
      return { success: false, message: "Nama role wajib diisi" };
    }

    // Check duplicate name
    const { data: existing } = await supabaseAdmin
      .from("Role")
      .select("id")
      .ilike("name", name)
      .maybeSingle();

    if (existing) {
      return { success: false, message: `Role dengan nama "${name}" sudah ada` };
    }

    // Validate permission IDs exist before creating role
    if (uniquePermissionIds.length > 0) {
      const { data: validPerms, error: permCheckErr } = await supabaseAdmin
        .from("Permission")
        .select("id")
        .in("id", uniquePermissionIds);
      if (permCheckErr) {
        return { success: false, message: permCheckErr.message || "Gagal memvalidasi daftar permission" };
      }
      const validIds = new Set((validPerms || []).map((p: any) => p.id));
      const invalidIds = uniquePermissionIds.filter((pId) => !validIds.has(pId));
      if (invalidIds.length > 0) {
        return { success: false, message: `Permission tidak valid: ${invalidIds.join(", ")}` };
      }
    }

    const id = `role_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;

    // 1. Insert Role
    const { error: roleErr } = await supabaseAdmin.from("Role").insert({
      id,
      name,
      description,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    if (roleErr) throw roleErr;

    // 2. Insert Permissions to Pivot Table
    if (uniquePermissionIds.length > 0) {
      const pivots = uniquePermissionIds.map((pId) => ({ A: pId, B: id }));
      const { error: pivotErr } = await supabaseAdmin.from("_PermissionToRole").insert(pivots);
      if (pivotErr) {
        console.error("createRole pivot insert error:", pivotErr);
        await supabaseAdmin.from("Role").delete().eq("id", id);
        return { success: false, message: pivotErr.message || "Gagal menyimpan hak akses role" };
      }
    }

    safeRevalidatePath("/dashboard/pengguna/role");
    safeRevalidatePath("/dashboard/pengguna");
    return { success: true, message: `Role "${name}" berhasil dibuat`, data: { id } };
  } catch (err: any) {
    console.error("createRole error:", err);
    return { success: false, message: err?.message || "Gagal membuat role" };
  }
}

export async function updateRole(
  id: string,
  formData: FormData
): Promise<ActionResponse> {
  const session = await requireAdminOnly();
  await requirePermission("role.update");

  try {
    const name = (formData.get("name") as string)?.trim();
    const description = (formData.get("description") as string)?.trim() || null;
    const permissionIds = formData.getAll("permissions") as string[];
    const uniquePermissionIds = Array.from(new Set(permissionIds.filter(Boolean)));

    if (!name) {
      return { success: false, message: "Nama role wajib diisi" };
    }

    // 1. Update Role info
    const updatePayload: Record<string, any> = {
      description,
      updatedAt: new Date().toISOString(),
    };

    // System roles whose names are locked to preserve RBAC & session logic
    const protectedRoleIds = [
      "role_superadmin",
      "role_admin",
      "role_staf",
      "role_tutor",
      "role_siswa",
      "role_ortu",
      "role_mentor",
      "role_student",
    ];
    const protectedRoleNames = [
      "super admin",
      "admin",
      "staf",
      "tutor",
      "siswa",
      "orang tua",
      "mentor",
      "student",
    ];

    const { data: currentRole } = await supabaseAdmin
      .from("Role")
      .select("name")
      .eq("id", id)
      .maybeSingle();

    if (!currentRole) {
      return { success: false, message: "Role tidak ditemukan" };
    }

    // Prevent non-Super Admin from modifying role_superadmin or role_admin
    if (!isCallerSuperAdmin(session) && isAdminOrSuperAdminRole(id, currentRole.name)) {
      return { success: false, message: "Hanya Super Admin yang dapat mengubah hak akses role Admin atau Super Admin" };
    }

    // Prevent any caller from modifying their own role's permissions
    const callerRoleId = String((session.user as any)?.roleId || "");
    const callerRoleName = String((session.user as any)?.role || "").trim().toLowerCase();
    const targetRoleName = String(currentRole.name || "").trim().toLowerCase();
    if (
      (callerRoleId && callerRoleId === id) ||
      (!callerRoleId && callerRoleName && callerRoleName === targetRoleName)
    ) {
      return { success: false, message: "Tidak dapat mengubah hak akses role yang sedang Anda gunakan sendiri" };
    }

    // Validate permission IDs exist BEFORE deleting old pivots
    if (uniquePermissionIds.length > 0) {
      const { data: validPerms, error: permCheckErr } = await supabaseAdmin
        .from("Permission")
        .select("id")
        .in("id", uniquePermissionIds);
      if (permCheckErr) {
        return { success: false, message: permCheckErr.message || "Gagal memvalidasi daftar permission" };
      }
      const validIds = new Set((validPerms || []).map((p: any) => p.id));
      const invalidIds = uniquePermissionIds.filter((pId) => !validIds.has(pId));
      if (invalidIds.length > 0) {
        return { success: false, message: `Permission tidak valid: ${invalidIds.join(", ")}` };
      }
    }

    const isSystemRole =
      protectedRoleIds.includes(id) ||
      (currentRole?.name && protectedRoleNames.includes(currentRole.name.trim().toLowerCase()));

    // Only allow renaming custom roles
    if (!isSystemRole) {
      updatePayload.name = name;
    }

    const { error: updateErr } = await supabaseAdmin
      .from("Role")
      .update(updatePayload)
      .eq("id", id);

    if (updateErr) throw updateErr;

    // 2. Sync Pivot Permissions (_PermissionToRole)
    // Delete existing links for this role
    const { error: delPivotErr } = await supabaseAdmin
      .from("_PermissionToRole")
      .delete()
      .eq("B", id);

    if (delPivotErr) {
      console.error("updateRole pivot delete error:", delPivotErr);
      return { success: false, message: delPivotErr.message || "Gagal memperbarui hak akses role" };
    }

    // Insert new links
    if (uniquePermissionIds.length > 0) {
      const pivots = uniquePermissionIds.map((pId) => ({ A: pId, B: id }));
      const { error: pivotErr } = await supabaseAdmin.from("_PermissionToRole").insert(pivots);
      if (pivotErr) {
        console.error("updateRole pivot insert error:", pivotErr);
        return { success: false, message: pivotErr.message || "Gagal menyimpan hak akses role" };
      }
    }

    safeRevalidatePath("/dashboard/pengguna/role");
    safeRevalidatePath("/dashboard/pengguna");
    return { success: true, message: `Hak akses role "${name}" berhasil diperbarui` };
  } catch (err: any) {
    console.error("updateRole error:", err);
    return { success: false, message: err?.message || "Gagal memperbarui role" };
  }
}

export async function deleteRole(id: string): Promise<ActionResponse> {
  await requireAdminOnly();
  await requirePermission("role.delete");

  try {
    // 1. Protect system core roles
    const protectedRoleIds = [
      "role_superadmin",
      "role_admin",
      "role_staf",
      "role_tutor",
      "role_siswa",
      "role_ortu",
      "role_mentor",
      "role_student",
    ];
    if (protectedRoleIds.includes(id)) {
      return { success: false, message: "Role sistem utama Sahabat Belajar tidak dapat dihapus" };
    }

    const { data: role } = await supabaseAdmin
      .from("Role")
      .select("name")
      .eq("id", id)
      .maybeSingle();

    const protectedRoleNames = [
      "super admin",
      "admin",
      "staf",
      "tutor",
      "siswa",
      "orang tua",
      "mentor",
      "student",
    ];

    if (role?.name && protectedRoleNames.includes(role.name.trim().toLowerCase())) {
      return { success: false, message: `Role sistem "${role.name}" tidak dapat dihapus` };
    }

    // 2. Check if any user is currently assigned to this role
    const { count } = await supabaseAdmin
      .from("User")
      .select("id", { count: "exact", head: true })
      .eq("roleId", id);

    if (count && count > 0) {
      return {
        success: false,
        message: `Tidak dapat menghapus role ini karena masih digunakan oleh ${count} pengguna`,
      };
    }

    // 3. Clean up pivot table
    await supabaseAdmin.from("_PermissionToRole").delete().eq("B", id);

    // 4. Delete Role record
    const { error: delErr } = await supabaseAdmin.from("Role").delete().eq("id", id);
    if (delErr) throw delErr;

    safeRevalidatePath("/dashboard/pengguna/role");
    safeRevalidatePath("/dashboard/pengguna");
    return { success: true, message: "Role berhasil dihapus permanen" };
  } catch (err: any) {
    console.error("deleteRole error:", err);
    return { success: false, message: err?.message || "Gagal menghapus role" };
  }
}
