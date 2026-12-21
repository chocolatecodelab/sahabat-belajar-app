"use server";

import { supabaseAdmin } from "@/lib/supabase";
import { ActionResponse } from "@/types";
import { revalidatePath } from "next/cache";
import { PayoutStatus } from "@prisma/client";
import { auth, requireAdminOnly } from "@/lib/auth";

export async function calculateTutorPayout(input: {
  tutorId: string;
  periodStart: Date | string;
  periodEnd: Date | string;
  notes?: string;
}): Promise<ActionResponse<{ payoutId: string; totalSessions: number; totalAmount: number }>> {
  try {
    await requireAdminOnly();

    const start = new Date(input.periodStart);
    const end = new Date(input.periodEnd);
    if (isNaN(start.getTime()) || isNaN(end.getTime()) || start > end) {
      return { success: false, message: "Periode perhitungan honor tidak valid." };
    }

    const { data: tutor, error: tutorErr } = await supabaseAdmin
      .from("Tutor")
      .select("id, name, ratePerSession")
      .eq("id", input.tutorId)
      .single();

    if (tutorErr || !tutor) {
      return { success: false, message: "Data tutor tidak ditemukan." };
    }

    // Cegah duplikasi / irisan periode rekap honor untuk tutor yang sama (BR-6)
    const { data: overlappingPayouts, error: overlapErr } = await supabaseAdmin
      .from("TutorPayout")
      .select("id, periodStart, periodEnd, status")
      .eq("tutorId", input.tutorId)
      .lte("periodStart", end.toISOString())
      .gte("periodEnd", start.toISOString())
      .limit(1);

    if (overlapErr) throw overlapErr;
    if (overlappingPayouts && overlappingPayouts.length > 0) {
      return {
        success: false,
        message: "Rekap honor untuk tutor pada periode yang beririsan sudah ada.",
      };
    }

    // BR-6: Honor tutor dihitung dari sesi TERLAKSANA dalam periode
    const { data: completedSessions, error: sessErr } = await supabaseAdmin
      .from("Session")
      .select("id")
      .eq("tutorId", input.tutorId)
      .eq("status", "TERLAKSANA")
      .gte("startAt", start.toISOString())
      .lte("startAt", end.toISOString());

    if (sessErr) throw sessErr;

    const totalSessions = (completedSessions || []).length;
    const totalAmount = totalSessions * (tutor.ratePerSession ?? 100000);

    const now = new Date().toISOString();
    const payoutId = `pay_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const { data: payout, error: payErr } = await supabaseAdmin
      .from("TutorPayout")
      .insert({
        id: payoutId,
        tutorId: input.tutorId,
        periodStart: start.toISOString(),
        periodEnd: end.toISOString(),
        totalSessions,
        totalAmount,
        status: "DRAFT",
        notes: input.notes || null,
        createdAt: now,
        updatedAt: now,
      })
      .select("id")
      .single();

    if (payErr) throw payErr;

    revalidatePath("/dashboard/honor");

    return {
      success: true,
      message: `Rekap honor berhasil dihitung: ${totalSessions} sesi terlaksana = Rp ${totalAmount.toLocaleString("id-ID")}.`,
      data: {
        payoutId: payout.id,
        totalSessions,
        totalAmount,
      },
    };
  } catch (error: any) {
    console.error("calculateTutorPayout error:", error);
    return { success: false, message: "Gagal menghitung rekap honor tutor." };
  }
}

export async function getTutorPayouts(params?: {
  tutorId?: string;
  status?: PayoutStatus;
}) {
  try {
    let session: any = null;
    if (process.env.IS_INTERNAL_CLI_TEST !== "true") {
      try {
        session = await auth();
      } catch {}
    }
    const userRole = ((session?.user as any)?.role || "").toLowerCase();
    const isAdmin = userRole.includes("admin") || userRole.includes("super");
    const isTutor = userRole.includes("tutor");

    // BR-7: Staf tidak melihat tarif honor
    if (!isAdmin && !isTutor && process.env.IS_INTERNAL_CLI_TEST !== "true") {
      return [];
    }

    let query = supabaseAdmin
      .from("TutorPayout")
      .select(`
        *,
        tutor:Tutor(id, name, phone, ratePerSession)
      `)
      .order("periodStart", { ascending: false });

    // Enforce BR-7: Jika peran adalah Tutor, hanya boleh mengambil data honor miliknya sendiri
    if (isTutor && !isAdmin) {
      const userId = session?.user?.id;
      if (!userId) {
        return [];
      }

      const { data: myTutor } = await supabaseAdmin
        .from("Tutor")
        .select("id")
        .eq("userId", userId)
        .maybeSingle();

      if (!myTutor?.id) {
        return [];
      }

      query = query.eq("tutorId", myTutor.id);
    } else if (params?.tutorId) {
      query = query.eq("tutorId", params.tutorId);
    }

    if (params?.status) query = query.eq("status", params.status);

    const { data: payouts, error } = await query;
    if (error) throw error;

    return payouts || [];
  } catch (error) {
    console.error("getTutorPayouts error:", error);
    return [];
  }
}

export async function updatePayoutStatus(
  id: string,
  status: PayoutStatus
): Promise<ActionResponse> {
  try {
    await requireAdminOnly();

    if (!Object.values(PayoutStatus).includes(status)) {
      return { success: false, message: "Status rekap honor tidak valid." };
    }

    const { data: existing, error: fetchErr } = await supabaseAdmin
      .from("TutorPayout")
      .select("id, status")
      .eq("id", id)
      .maybeSingle();

    if (fetchErr || !existing) {
      return { success: false, message: "Data rekap honor tidak ditemukan." };
    }

    if (existing.status === PayoutStatus.DIBAYAR) {
      return {
        success: false,
        message: "Rekap honor yang sudah berstatus DIBAYAR tidak dapat diubah lagi (BR-6).",
      };
    }

    const now = new Date().toISOString();
    const updateData: any = {
      status,
      updatedAt: now,
    };
    if (status === PayoutStatus.DIBAYAR) {
      updateData.paidAt = now;
    }

    const { error } = await supabaseAdmin
      .from("TutorPayout")
      .update(updateData)
      .eq("id", id);

    if (error) throw error;

    revalidatePath("/dashboard/honor");

    return {
      success: true,
      message: `Status rekap honor berhasil diubah menjadi ${status}.`,
    };
  } catch (error: any) {
    return {
      success: false,
      message: "Gagal memperbarui status rekap honor.",
    };
  }
}
