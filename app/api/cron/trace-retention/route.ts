/**
 * The daily clean-up of agent traces (monitoring design §4, WP4): what the model read for each reply
 * (`turn_records.heavy`, which holds buyer data) is set to null once its keep period has passed
 * (lib/trace/retention.ts). The reply's record stays. Vercel Cron calls this once a day (vercel.json) with
 * `Authorization: Bearer ${CRON_SECRET}`; anything else gets 401, and with no CRON_SECRET set the route refuses every
 * call (the same guard as /api/cron/follow-ups). Bounded work per run (sweepTraceHeavy); what is left goes on the next
 * run. No model call. The log and the answer hold counts only.
 */
import { NextResponse } from "next/server";
import { appDb } from "@/lib/auth/account";
import { cronAuthorized } from "@/lib/follow-ups/cron-auth";
import { sweepTraceHeavy } from "@/lib/trace/retention";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  if (!cronAuthorized(req.headers.get("authorization"), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const traces = await sweepTraceHeavy(appDb);
  // Counts only: never ids, names or text in the log.
  console.info("[trace-retention] run", JSON.stringify(traces));
  return NextResponse.json({ ok: true, ...traces });
}
