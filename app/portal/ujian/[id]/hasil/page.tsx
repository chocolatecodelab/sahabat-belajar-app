import { getExamById, getExamSessionResult } from "@/actions/ujian";
import { getStudentPortalData } from "@/actions/portal";
import ExamResultClient from "@/components/portal/ExamResultClient";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/lib/auth";

export const metadata = {
  title: "Hasil & Pembahasan Evaluasi",
};

export default async function ExamResultPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ sessionId?: string; studentId?: string }>;
}) {
  const session = await auth();

  if (!session?.user) {
    redirect("/login");
  }

  const [{ id }, resolvedSearchParams] = await Promise.all([params, searchParams]);
  const sessionId = resolvedSearchParams.sessionId;
  const requestedStudentId = resolvedSearchParams.studentId;

  const [sessionData, portalRes] = await Promise.all([
    sessionId ? getExamSessionResult(sessionId) : Promise.resolve(null),
    getStudentPortalData(requestedStudentId),
  ]);

  if (!sessionData || sessionData.examId !== id) {
    notFound();
  }

  const exam = await getExamById(id, { includeAnswers: true });

  if (!exam) {
    notFound();
  }

  const resolvedStudentId =
    portalRes?.data?.student?.id ||
    sessionData.studentId ||
    session.user.id;
  const resolvedStudentName =
    sessionData.studentName ||
    portalRes?.data?.student?.name ||
    session.user.name ||
    undefined;

  return (
    <ExamResultClient
      exam={exam}
      sessionId={sessionData.id}
      initialSession={sessionData}
      studentId={resolvedStudentId}
      studentName={resolvedStudentName}
    />
  );
}
