"use server";

import { supabaseAdmin } from "@/lib/supabase";
import { ActionResponse } from "@/types";
import { revalidatePath } from "next/cache";
import { SessionStatus, AttendanceStatus } from "@prisma/client";
import { requireStaffOrAdmin, requireOperationalOrTutor } from "@/lib/auth";
import { notifySessionScheduled, notifyLowQuotaAlert } from "@/lib/notifications";
import { logActivity } from "@/lib/audit";

export type CreateSessionInput = {
  tutorId: string;
  programId: string;
  classType: "PRIVAT" | "SEMI_PRIVAT";
  mode: "ONLINE" | "HOME_VISIT";
  startAt: string | Date; // ISO string or Date
  endAt: string | Date;
  studentIds: string[]; // 1 for PRIVAT, 2-5 for SEMI_PRIVAT
  meetingLink?: string;
  address?: string;
  recurrenceWeeks?: number; // C3: Sesi berulang mingguan
};

async function resolveTutorIfNotStaffOrAdmin(authSession: any): Promise<{
  isTutorOnly: boolean;
  tutorId: string | null;
}> {
  const userRole = ((authSession?.user as any)?.role || "").toLowerCase();
  const isAdminOrStaff =
    userRole.includes("super") ||
    userRole.includes("admin") ||
    userRole.includes("staf") ||
    userRole.includes("staff") ||
    userRole.includes("operasional");

  if (isAdminOrStaff) {
    return { isTutorOnly: false, tutorId: null };
  }

  const userId = (authSession?.user as any)?.id;
  if (!userId) {
    return { isTutorOnly: true, tutorId: null };
  }

  const { data: myTutor } = await supabaseAdmin
    .from("Tutor")
    .select("id")
    .eq("userId", userId)
    .maybeSingle();

  return { isTutorOnly: true, tutorId: myTutor?.id || null };
}

export async function createSession(
  input: CreateSessionInput
): Promise<ActionResponse<{ sessionIds: string[] }>> {
  try {
    await requireStaffOrAdmin();

    const tutorId = (input.tutorId || "").trim();
    const programId = (input.programId || "").trim();
    if (!tutorId || !programId) {
      return {
        success: false,
        message: "Tutor dan program bimbingan wajib dipilih.",
      };
    }

    const startDate = new Date(input.startAt);
    const endDate = new Date(input.endAt);

    if (isNaN(startDate.getTime()) || isNaN(endDate.getTime()) || startDate >= endDate) {
      return {
        success: false,
        message: "Waktu mulai dan selesai sesi tidak valid.",
      };
    }

    // Deduplicate studentIds before BR-3 validation
    const uniqueStudentIds = Array.from(
      new Set((input.studentIds || []).map((id) => String(id).trim()).filter(Boolean))
    );

    // BR-3: Batasan semi-privat maksimal 5 peserta
    if (uniqueStudentIds.length === 0) {
      return { success: false, message: "Pilih minimal 1 siswa untuk sesi bimbingan." };
    }
    if (input.classType === "PRIVAT" && uniqueStudentIds.length > 1) {
      return { success: false, message: "Kelas privat hanya untuk 1 siswa." };
    }
    if (uniqueStudentIds.length > 5) {
      return {
        success: false,
        message: "Kelas semi-privat maksimal 5 peserta. Peserta ke-6 ditolak.",
      };
    }

    const rawWeeks = Number(input.recurrenceWeeks);
    const weeks = Number.isFinite(rawWeeks)
      ? Math.min(52, Math.max(1, Math.floor(rawWeeks)))
      : 1;
    const recurrenceId = weeks > 1 ? `rec_${Date.now()}` : null;
    const createdSessionIds: string[] = [];

    // Precompute all weekly time slots
    const weekSlots = Array.from({ length: weeks }, (_, w) => ({
      weekNumber: w + 1,
      currentStart: new Date(startDate.getTime() + w * 7 * 24 * 60 * 60 * 1000),
      currentEnd: new Date(endDate.getTime() + w * 7 * 24 * 60 * 60 * 1000),
    }));

    // BR-2: Validasi bentrok jadwal Tutor & Siswa untuk SEMUA minggu SEBELUM insert apa pun
    for (const slot of weekSlots) {
      const [{ data: tutorConflicts }, { data: studentConflicts }] = await Promise.all([
        supabaseAdmin
          .from("Session")
          .select("id, tutor:Tutor(name)")
          .eq("tutorId", tutorId)
          .neq("status", "DIBATALKAN")
          .lt("startAt", slot.currentEnd.toISOString())
          .gt("endAt", slot.currentStart.toISOString())
          .limit(1),
        supabaseAdmin
          .from("SessionParticipant")
          .select("id, studentId, student:Student(name), session:Session!inner(id, startAt, endAt, status)")
          .in("studentId", uniqueStudentIds)
          .neq("session.status", "DIBATALKAN")
          .lt("session.startAt", slot.currentEnd.toISOString())
          .gt("session.endAt", slot.currentStart.toISOString())
          .limit(1),
      ]);

      if (tutorConflicts && tutorConflicts.length > 0) {
        const tutorName = (tutorConflicts[0] as any).tutor?.name || "Tutor";
        return {
          success: false,
          message: `Bentrok jadwal${weeks > 1 ? ` pada minggu ke-${slot.weekNumber}` : ""}! Tutor ${tutorName} sudah memiliki sesi lain pada rentang waktu tersebut.`,
        };
      }

      if (studentConflicts && studentConflicts.length > 0) {
        const studentName = (studentConflicts[0] as any).student?.name || "Salah satu siswa";
        return {
          success: false,
          message: `Bentrok jadwal${weeks > 1 ? ` pada minggu ke-${slot.weekNumber}` : ""}! ${studentName} sudah memiliki sesi lain pada jam tersebut.`,
        };
      }
    }

    // QA-PERF-001: Ambil paket aktif untuk masing-masing siswa sekali saja di luar loop mingguan
    const { data: allActivePkgs } = await supabaseAdmin
      .from("StudentPackage")
      .select("id, studentId, createdAt")
      .in("studentId", uniqueStudentIds)
      .in("status", ["AKTIF", "HAMPIR_HABIS"])
      .order("createdAt", { ascending: false });

    const participantData = uniqueStudentIds.map((studentId) => {
      const matchedPkg = (allActivePkgs || []).find((pkg: any) => pkg.studentId === studentId);
      return {
        studentId,
        studentPackageId: matchedPkg?.id || null,
        attendance: "HADIR",
        quotaDeducted: false,
      };
    });

    for (const slot of weekSlots) {
      const now = new Date().toISOString();
      const sessionId = 'sess_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
      const { data: session, error: sessionError } = await supabaseAdmin
        .from("Session")
        .insert({
          id: sessionId,
          tutorId,
          programId,
          classType: input.classType,
          mode: input.mode,
          startAt: slot.currentStart.toISOString(),
          endAt: slot.currentEnd.toISOString(),
          meetingLink: input.meetingLink || null,
          address: input.address || null,
          status: "TERJADWAL",
          recurrenceId,
          updatedAt: now,
        })
        .select("id")
        .single();

      if (sessionError) throw sessionError;

      // Insert participants
      const participantsWithSession = participantData.map((p, pIdx) => ({
        id: 'spart_' + Date.now() + '_' + pIdx + '_' + Math.random().toString(36).substring(2, 7),
        ...p,
        sessionId: session.id,
      }));

      const { error: partErr } = await supabaseAdmin
        .from("SessionParticipant")
        .insert(participantsWithSession);

      if (partErr) throw partErr;

      createdSessionIds.push(session.id);
    }

    // Trigger otomatis notifikasi WA & Email jadwal sesi baru ke Siswa/Ortu & Tutor
    try {
      const [{ data: tutorInfo }, { data: programInfo }, { data: studentsInfo }] = await Promise.all([
        supabaseAdmin.from("Tutor").select("name, phone").eq("id", tutorId).maybeSingle(),
        supabaseAdmin.from("Program").select("name").eq("id", programId).maybeSingle(),
        supabaseAdmin.from("Student").select("name, parentPhone").in("id", uniqueStudentIds),
      ]);

      await notifySessionScheduled({
        sessionId: createdSessionIds[0] || "sess_new",
        programName: programInfo?.name || "Program Bimbingan Belajar",
        classType: input.classType,
        mode: input.mode,
        startAt: startDate,
        endAt: endDate,
        meetingLink: input.meetingLink || null,
        address: input.address || null,
        tutorName: tutorInfo?.name || "Tutor Sahabat Belajar",
        tutorPhone: tutorInfo?.phone || null,
        students: (studentsInfo || []).map((s: any) => ({
          name: s.name,
          parentPhone: s.parentPhone,
          email: null,
        })),
      });
    } catch (notifErr) {
      console.error("createSession notification trigger error:", notifErr);
    }

    revalidatePath("/dashboard/jadwal");
    revalidatePath("/dashboard/pengaturan/notifikasi");
    revalidatePath("/dashboard");

    return {
      success: true,
      message:
        weeks > 1
          ? `Berhasil membuat ${weeks} sesi berulang mingguan tanpa bentrok.`
          : "Sesi bimbingan berhasil dijadwalkan.",
      data: { sessionIds: createdSessionIds },
    };
  } catch (error: any) {
    console.error("createSession error:", error);
    return {
      success: false,
      message: "Gagal membuat sesi jadwal.",
    };
  }
}

export async function getSessions(params?: {
  startDate?: Date | string;
  endDate?: Date | string;
  tutorId?: string;
  studentId?: string;
  status?: SessionStatus;
}) {
  try {
    const authSession = await requireOperationalOrTutor();
    const { isTutorOnly, tutorId: myTutorId } = await resolveTutorIfNotStaffOrAdmin(authSession);

    if (isTutorOnly && !myTutorId) {
      return [];
    }

    let studentSessionIds: string[] | null = null;
    if (params?.studentId) {
      const { data: participantRows, error: partFilterErr } = await supabaseAdmin
        .from("SessionParticipant")
        .select("sessionId")
        .eq("studentId", params.studentId);

      if (partFilterErr) throw partFilterErr;
      studentSessionIds = Array.from(
        new Set((participantRows || []).map((r: any) => r.sessionId).filter(Boolean))
      );
      if (studentSessionIds.length === 0) {
        return [];
      }
    }

    let query = supabaseAdmin
      .from("Session")
      .select(`
        *,
        tutor:Tutor(id, name, phone),
        program:Program(id, name, category),
        participants:SessionParticipant(
          *,
          student:Student(id, name, parentPhone),
          studentPackage:StudentPackage(*)
        ),
        journal:SessionJournal(*)
      `)
      .order("startAt", { ascending: true })
      .limit(250);

    if (params?.status) {
      query = query.eq("status", params.status);
    }
    if (isTutorOnly && myTutorId) {
      query = query.eq("tutorId", myTutorId);
    } else if (params?.tutorId) {
      query = query.eq("tutorId", params.tutorId);
    }
    if (studentSessionIds) {
      query = query.in("id", studentSessionIds);
    }
    if (params?.startDate) {
      query = query.gte("startAt", new Date(params.startDate).toISOString());
    }
    if (params?.endDate) {
      query = query.lte("startAt", new Date(params.endDate).toISOString());
    }

    const { data: sessions, error } = await query;
    if (error) throw error;

    // QA-REGR-001: Hanya kembalikan sesi demo jika tidak ada filter spesifik yang sedang aktif dan bukan Tutor
    const hasActiveFilter = Boolean(params?.status || params?.tutorId || params?.studentId || isTutorOnly);
    if ((!sessions || sessions.length === 0) && !hasActiveFilter) {
      const today14 = new Date(new Date().setHours(14, 0, 0, 0)).toISOString();
      const today1530 = new Date(new Date().setHours(15, 30, 0, 0)).toISOString();
      const today16 = new Date(new Date().setHours(16, 0, 0, 0)).toISOString();
      const today1730 = new Date(new Date().setHours(17, 30, 0, 0)).toISOString();
      const tomorrow10 = new Date(new Date(Date.now() + 86400000).setHours(10, 0, 0, 0)).toISOString();
      const tomorrow1130 = new Date(new Date(Date.now() + 86400000).setHours(11, 30, 0, 0)).toISOString();

      return [
        {
          id: "sess_demo_01",
          startAt: today14,
          endAt: today1530,
          status: "TERJADWAL",
          classType: "PRIVAT",
          mode: "ONLINE",
          meetingLink: "https://meet.google.com/sb-cpns-hendra",
          address: null,
          program: { id: "prog_01", name: "Persiapan CPNS & BUMN", category: "CPNS_BUMN" },
          tutor: { id: "tut_demo_01", name: "Hendra Wijaya, M.Pd.", phone: "081234567891" },
          participants: [
            { id: "part_01", studentId: "std_demo_01", attendance: "HADIR", quotaDeducted: false, student: { id: "std_demo_01", name: "Rian Hendro", parentPhone: "081298765432" } }
          ],
          journal: null,
        },
        {
          id: "sess_demo_02",
          startAt: today16,
          endAt: today1730,
          status: "TERJADWAL",
          classType: "SEMI_PRIVAT",
          mode: "HOME_VISIT",
          meetingLink: null,
          address: "Jl. Boulevard Barat Raya No. 45, Kelapa Gading, Jakarta Utara",
          program: { id: "prog_03", name: "UTBK-SNBT Masuk PTN", category: "K12" },
          tutor: { id: "tut_demo_03", name: "Dr. Rahmat Hidayat, M.Si.", phone: "081234567893" },
          participants: [
            { id: "part_02", studentId: "std_demo_02", attendance: "HADIR", quotaDeducted: false, student: { id: "std_demo_02", name: "Budi Santoso", parentPhone: "081345678901" } },
            { id: "part_03", studentId: "std_demo_03", attendance: "HADIR", quotaDeducted: false, student: { id: "std_demo_03", name: "Citra Kirana", parentPhone: "081398761234" } },
          ],
          journal: null,
        },
        {
          id: "sess_demo_03",
          startAt: tomorrow10,
          endAt: tomorrow1130,
          status: "TERJADWAL",
          classType: "PRIVAT",
          mode: "ONLINE",
          meetingLink: "https://meet.google.com/sb-toefl-sarah",
          address: null,
          program: { id: "prog_04", name: "TOEFL / IELTS Preparation", category: "TOEFL_IELTS" },
          tutor: { id: "tut_demo_02", name: "Sarah Amalia, S.Pd.", phone: "081234567892" },
          participants: [
            { id: "part_04", studentId: "std_demo_04", attendance: "HADIR", quotaDeducted: false, student: { id: "std_demo_04", name: "Dina Permata", parentPhone: "081512345678" } }
          ],
          journal: null,
        },
      ];
    }

    return sessions || [];
  } catch (error) {
    console.error("getSessions error:", error);
    return [];
  }
}

// BR-1: Eksekusi pengurangan kuota saat sesi Terlaksana
export async function updateSessionStatus(
  sessionId: string,
  newStatus: SessionStatus,
  cancelReason?: string
): Promise<ActionResponse> {
  try {
    const authSession = await requireOperationalOrTutor();

    if (!Object.values(SessionStatus).includes(newStatus)) {
      return { success: false, message: "Status sesi tidak valid." };
    }

    const { isTutorOnly, tutorId: myTutorId } = await resolveTutorIfNotStaffOrAdmin(authSession);

    const { data: session, error: sessErr } = await supabaseAdmin
      .from("Session")
      .select("*, participants:SessionParticipant(*)")
      .eq("id", sessionId)
      .single();

    if (sessErr || !session) {
      if (sessionId.startsWith("sess_demo_") && !isTutorOnly) {
        return {
          success: true,
          message: `Status sesi demo berhasil diperbarui menjadi ${newStatus}.`,
        };
      }
      return { success: false, message: "Sesi tidak ditemukan." };
    }

    if (isTutorOnly && (!myTutorId || session.tutorId !== myTutorId)) {
      return {
        success: false,
        message: "Akses ditolak: Anda hanya dapat memperbarui status sesi mengajar milik Anda sendiri.",
      };
    }

    const now = new Date().toISOString();

    // 1. Update status sesi
    const { error: updateSessErr } = await supabaseAdmin
      .from("Session")
      .update({
        status: newStatus,
        cancelReason: cancelReason || null,
        updatedAt: now,
      })
      .eq("id", sessionId);

    if (updateSessErr) {
      console.error("updateSessionStatus Session.update error:", updateSessErr);
      return { success: false, message: "Gagal memperbarui status sesi di database." };
    }

    // 2. BR-1 & QA-PERF-001: Jika status diubah menjadi TERLAKSANA, klaim pengurangan kuota secara atomik
    if (newStatus === SessionStatus.TERLAKSANA) {
      await Promise.all(
        (session.participants || []).map(async (p: any) => {
          if (!p.quotaDeducted && p.studentPackageId && p.attendance === "HADIR") {
            const { data: claimed, error: claimErr } = await supabaseAdmin
              .from("SessionParticipant")
              .update({ quotaDeducted: true })
              .eq("id", p.id)
              .eq("quotaDeducted", false)
              .select("id");

            if (claimErr || !claimed || claimed.length === 0) {
              return;
            }

            const { data: currentPkg } = await supabaseAdmin
              .from("StudentPackage")
              .select("*")
              .eq("id", p.studentPackageId)
              .single();

            if (currentPkg) {
              const newQuotaUsed = (currentPkg.quotaUsed || 0) + 1;
              let newPkgStatus = currentPkg.status;

              if (newQuotaUsed >= currentPkg.quotaTotal) {
                newPkgStatus = "HABIS";
              } else if (currentPkg.quotaTotal - newQuotaUsed <= 2) {
                newPkgStatus = "HAMPIR_HABIS";
              }

              await supabaseAdmin
                .from("StudentPackage")
                .update({
                  quotaUsed: newQuotaUsed,
                  status: newPkgStatus,
                  updatedAt: now,
                })
                .eq("id", p.studentPackageId);

              // Trigger otomatis peringatan kuota kritis jika sisa kuota <= 2 sesi atau habis
              const quotaRemaining = Math.max(0, currentPkg.quotaTotal - newQuotaUsed);
              if (quotaRemaining <= 2) {
                try {
                  const [{ data: stInfo }, { data: pkgInfo }] = await Promise.all([
                    supabaseAdmin.from("Student").select("name, parentPhone").eq("id", p.studentId).maybeSingle(),
                    supabaseAdmin.from("Package").select("name").eq("id", currentPkg.packageId).maybeSingle(),
                  ]);
                  await notifyLowQuotaAlert({
                    studentName: stInfo?.name || "Siswa Sahabat Belajar",
                    parentPhone: stInfo?.parentPhone || null,
                    packageName: pkgInfo?.name || "Paket Bimbingan Belajar",
                    quotaTotal: currentPkg.quotaTotal,
                    quotaUsed: newQuotaUsed,
                    quotaRemaining,
                  });
                } catch (lowQuotaErr) {
                  console.error("lowQuotaAlert trigger error:", lowQuotaErr);
                }
              }
            }
          }
        })
      );
    } else if (session.status === SessionStatus.TERLAKSANA) {
      // 2b. BR-1 Quota Rollback (SB-QA-FUN-005 & QA-PERF-001): Klaim pelepasan kuota secara atomik
      await Promise.all(
        (session.participants || []).map(async (p: any) => {
          if (p.quotaDeducted && p.studentPackageId) {
            const { data: released, error: releaseErr } = await supabaseAdmin
              .from("SessionParticipant")
              .update({ quotaDeducted: false })
              .eq("id", p.id)
              .eq("quotaDeducted", true)
              .select("id");

            if (releaseErr || !released || released.length === 0) {
              return;
            }

            const { data: currentPkg } = await supabaseAdmin
              .from("StudentPackage")
              .select("*")
              .eq("id", p.studentPackageId)
              .single();

            if (currentPkg) {
              const newQuotaUsed = Math.max(0, (currentPkg.quotaUsed || 0) - 1);
              const isExpired =
                Boolean(currentPkg.endDate) && new Date(currentPkg.endDate).getTime() < Date.now();
              let newPkgStatus = "AKTIF";
              if (isExpired) {
                newPkgStatus = "KEDALUWARSA";
              } else if (newQuotaUsed >= currentPkg.quotaTotal) {
                newPkgStatus = "HABIS";
              } else if (currentPkg.quotaTotal - newQuotaUsed <= 2) {
                newPkgStatus = "HAMPIR_HABIS";
              }

              await supabaseAdmin
                .from("StudentPackage")
                .update({
                  quotaUsed: newQuotaUsed,
                  status: newPkgStatus,
                  updatedAt: now,
                })
                .eq("id", p.studentPackageId);
            }
          }
        })
      );
    }

    revalidatePath("/dashboard/jadwal");
    revalidatePath("/dashboard/paket");
    revalidatePath("/dashboard");
    revalidatePath("/tutor");
    revalidatePath("/portal");

    return {
      success: true,
      message: `Status sesi berhasil diubah menjadi ${newStatus}.`,
    };
  } catch (error: any) {
    console.error("updateSessionStatus error:", error);
    return {
      success: false,
      message: "Gagal memperbarui status sesi.",
    };
  }
}

export async function updateSessionScheduleAndLink(input: {
  sessionId: string;
  startAt: string;
  durationMinutes?: number;
  mode: "ONLINE" | "HOME_VISIT";
  meetingLink?: string;
  address?: string;
}): Promise<ActionResponse> {
  try {
    const authSession = await requireOperationalOrTutor();
    const { isTutorOnly, tutorId: myTutorId } = await resolveTutorIfNotStaffOrAdmin(authSession);

    const newStart = new Date(input.startAt);
    const durationMin = Math.max(30, Math.min(240, Number(input.durationMinutes) || 90));
    if (isNaN(newStart.getTime())) {
      return { success: false, message: "Tanggal & jam mulai sesi tidak valid." };
    }
    const newEnd = new Date(newStart.getTime() + durationMin * 60 * 1000);

    const { data: existing, error: fetchErr } = await supabaseAdmin
      .from("Session")
      .select("id, tutorId, status, participants:SessionParticipant(studentId)")
      .eq("id", input.sessionId)
      .maybeSingle();

    if (fetchErr || !existing) {
      if (input.sessionId.startsWith("sess_demo_") && !isTutorOnly) {
        return {
          success: true,
          message: "Jadwal & tautan sesi demo berhasil diperbarui.",
        };
      }
      return { success: false, message: "Sesi tidak ditemukan." };
    }

    if (isTutorOnly && (!myTutorId || existing.tutorId !== myTutorId)) {
      return {
        success: false,
        message: "Akses ditolak: Anda hanya dapat mengubah jadwal sesi mengajar milik Anda sendiri.",
      };
    }

    const participantStudentIds = (existing.participants || [])
      .map((p: any) => p.studentId)
      .filter(Boolean);

    // BR-2: Validasi bentrok jadwal tutor & siswa (mengecualikan sesi yang sedang diubah)
    const [{ data: tutorConflicts }, { data: studentConflicts }] = await Promise.all([
      supabaseAdmin
        .from("Session")
        .select("id, tutor:Tutor(name)")
        .eq("tutorId", existing.tutorId)
        .neq("id", input.sessionId)
        .neq("status", "DIBATALKAN")
        .lt("startAt", newEnd.toISOString())
        .gt("endAt", newStart.toISOString())
        .limit(1),
      participantStudentIds.length > 0
        ? supabaseAdmin
            .from("SessionParticipant")
            .select("id, sessionId, studentId, student:Student(name), session:Session!inner(id, startAt, endAt, status)")
            .in("studentId", participantStudentIds)
            .neq("session.status", "DIBATALKAN")
            .lt("session.startAt", newEnd.toISOString())
            .gt("session.endAt", newStart.toISOString())
            .limit(10)
        : Promise.resolve({ data: [] as any[] }),
    ]);

    if (tutorConflicts && tutorConflicts.length > 0) {
      const tutorName = (tutorConflicts[0] as any).tutor?.name || "Tutor";
      return {
        success: false,
        message: `Bentrok jadwal (BR-2)! Tutor ${tutorName} sudah memiliki sesi lain pada rentang waktu baru.`,
      };
    }

    const realStudentConflict = (studentConflicts || []).find(
      (c: any) => c.sessionId !== input.sessionId && c.session?.id !== input.sessionId
    );
    if (realStudentConflict) {
      const studentName = (realStudentConflict as any).student?.name || "Siswa";
      return {
        success: false,
        message: `Bentrok jadwal (BR-2)! ${studentName} sudah memiliki jadwal bimbingan lain pada jam baru tersebut.`,
      };
    }

    const now = new Date().toISOString();
    const { error: updateErr } = await supabaseAdmin
      .from("Session")
      .update({
        startAt: newStart.toISOString(),
        endAt: newEnd.toISOString(),
        mode: input.mode,
        meetingLink: input.mode === "ONLINE" ? input.meetingLink?.trim() || null : null,
        address: input.mode === "HOME_VISIT" ? input.address?.trim() || null : null,
        updatedAt: now,
      })
      .eq("id", input.sessionId);

    if (updateErr) throw updateErr;

    await logActivity({
      actorName: authSession?.user?.name || "Staf/Admin",
      actorRole: (authSession?.user as any)?.role || "Admin",
      action: "UPDATE",
      entity: "Jadwal",
      targetId: input.sessionId,
      targetName: `Sesi ${input.sessionId.slice(-6)}`,
      details: `Mengubah jadwal ke ${newStart.toLocaleString("id-ID")} WIB (${durationMin} mnt) - Mode ${input.mode}.`,
    });

    revalidatePath("/dashboard/jadwal");
    revalidatePath("/dashboard");
    revalidatePath("/tutor");
    revalidatePath("/portal");

    return {
      success: true,
      message: "Jadwal & tautan pertemuan berhasil diperbarui.",
    };
  } catch (error: any) {
    console.error("updateSessionScheduleAndLink error:", error);
    return {
      success: false,
      message: error?.message || "Gagal memperbarui jadwal & tautan sesi.",
    };
  }
}

export async function saveSessionJournal(
  sessionId: string,
  data: {
    topic: string;
    notes?: string;
    homework?: string;
    attendances?: Array<{ participantId: string; attendance: AttendanceStatus }>;
  }
): Promise<ActionResponse> {
  try {
    const authSession = await requireOperationalOrTutor();
    const trimmedTopic = (data.topic || "").trim();
    if (!trimmedTopic) {
      return { success: false, message: "Topik materi sesi wajib diisi." };
    }

    const { isTutorOnly, tutorId: myTutorId } = await resolveTutorIfNotStaffOrAdmin(authSession);

    const { data: existingSession, error: sessFetchErr } = await supabaseAdmin
      .from("Session")
      .select("id, tutorId")
      .eq("id", sessionId)
      .maybeSingle();

    if (sessFetchErr || !existingSession) {
      return { success: false, message: "Sesi tidak ditemukan." };
    }

    if (isTutorOnly && (!myTutorId || existingSession.tutorId !== myTutorId)) {
      return {
        success: false,
        message: "Akses ditolak: Anda hanya dapat mengisi jurnal untuk sesi mengajar milik Anda sendiri.",
      };
    }

    const now = new Date().toISOString();
    const journalId = 'jnl_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);

    // Upsert journal
    const { error: journalErr } = await supabaseAdmin
      .from("SessionJournal")
      .upsert({
        id: journalId,
        sessionId,
        topic: trimmedTopic,
        notes: data.notes?.trim() || null,
        homework: data.homework?.trim() || null,
        updatedAt: now,
      }, { onConflict: "sessionId" });

    if (journalErr) {
      console.error("saveSessionJournal upsert error:", journalErr);
      return { success: false, message: "Gagal menyimpan jurnal sesi di database." };
    }

    // QA-PERF-001: Update attendances in parallel if provided (scoped strictly to sessionId)
    if (data.attendances && data.attendances.length > 0) {
      const attResults = await Promise.all(
        data.attendances.map((att) =>
          supabaseAdmin
            .from("SessionParticipant")
            .update({ attendance: att.attendance })
            .eq("id", att.participantId)
            .eq("sessionId", sessionId)
        )
      );

      const attError = attResults.find((r) => r.error)?.error;
      if (attError) {
        console.error("saveSessionJournal attendance update error:", attError);
        return { success: false, message: "Gagal menyimpan absensi peserta sesi." };
      }
    }

    revalidatePath("/dashboard/jadwal");
    revalidatePath("/tutor");
    revalidatePath("/portal");

    return {
      success: true,
      message: "Jurnal pertemuan dan absensi berhasil disimpan.",
    };
  } catch (error: any) {
    console.error("saveSessionJournal error:", error);
    return {
      success: false,
      message: "Gagal menyimpan jurnal sesi.",
    };
  }
}
