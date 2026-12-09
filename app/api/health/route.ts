import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase";

export const dynamic = "force-dynamic";

export async function GET() {
  const startedAt = Date.now();
  try {
    const { data, error } = await supabaseAdmin
      .from("SiteSettings")
      .select("id, siteName")
      .limit(1);

    if (error) {
      return NextResponse.json(
        {
          ok: false,
          supabase: "error",
          message: error.message,
          latencyMs: Date.now() - startedAt,
          timestamp: new Date().toISOString(),
        },
        { status: 500 }
      );
    }

    return NextResponse.json({
      ok: true,
      supabase: "active",
      siteName: data?.[0]?.siteName ?? "Sahabat Belajar",
      latencyMs: Date.now() - startedAt,
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    return NextResponse.json(
      {
        ok: false,
        supabase: "unreachable",
        message: err?.message || "Unknown error",
        latencyMs: Date.now() - startedAt,
        timestamp: new Date().toISOString(),
      },
      { status: 500 }
    );
  }
}
