/**
 * "Test this agent" (lib/flow-test, T1).
 * - POST {versionId, resume?}: starts a run (or resumes a stopped one), then plays it after the response (`after()`),
 *   inside this function's 800 seconds. Only the account's own admins (canConfirm): platform staff acting as the
 *   account may read the report but not start a run. 404 while FLOW_TEST_ENABLED is off.
 * - GET ?run=<id>: the run's progress for the screen's polling (any member of the account; read only).
 * Sign-in: proxy.ts; account access and the role: here, on the server.
 */
import { after, NextResponse } from "next/server";
import { appDb, requireAccount } from "@/lib/auth/account";
import { canConfirm } from "@/lib/assistant/changes";
import { AnthropicLlm, llmConfigured } from "@/lib/agent/llm";
import { isUuid } from "@/lib/security/ids";
import { flowTestEnabled } from "@/lib/flow-test/config";
import { executeRun, FlowTestRefused, getRun, runStepTitle, startFlowTest } from "@/lib/flow-test/service";
import { progressView } from "@/lib/flow-test/view";

export const dynamic = "force-dynamic";
// The chats run after the response; three at a time, with an 11-minute deadline inside this limit.
export const maxDuration = 800;

const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });

export async function POST(req: Request, { params }: { params: Promise<{ account: string }> }) {
  if (!flowTestEnabled()) return json({ error: "not_found" }, 404);
  const { account: slug } = await params;
  const a = await requireAccount(slug);
  if (!canConfirm(a)) return json({ error: "not_allowed" }, 403);
  const body = (await req.json().catch(() => null)) as { versionId?: unknown; resume?: unknown } | null;
  const versionId = isUuid(body?.versionId) ? body.versionId : "";
  if (!versionId) return json({ error: "not_found" }, 404);
  if (!llmConfigured()) {
    // Sellers cannot set the key: the screen says "We've been told", so the platform is told here.
    console.error("[flow-test] no AI key: a test could not start", { accountId: a.account.id, versionId });
    return json({ error: "no_key" }, 503);
  }
  let started: Awaited<ReturnType<typeof startFlowTest>>;
  try {
    started = await startFlowTest(appDb, { accountId: a.account.id, userId: a.user.id, canRun: canConfirm(a) }, versionId, {
      resumeRunId: isUuid(body?.resume) ? body.resume : undefined,
    });
  } catch (e) {
    if (e instanceof FlowTestRefused) return json({ error: e.reason }, e.reason === "not_allowed" ? 403 : e.reason === "not_found" ? 404 : 409);
    throw e;
  }
  if (started.status === "queued") {
    const accountId = a.account.id;
    after(async () => {
      await executeRun(appDb, { agentLlm: new AnthropicLlm(), buyerLlm: new AnthropicLlm() }, accountId, started.runId);
    });
  }
  return json({ runId: started.runId, status: started.status });
}

export async function GET(req: Request, { params }: { params: Promise<{ account: string }> }) {
  if (!flowTestEnabled()) return json({ error: "not_found" }, 404);
  const { account: slug } = await params;
  const a = await requireAccount(slug);
  const runId = new URL(req.url).searchParams.get("run") ?? "";
  const run = isUuid(runId) ? await getRun(appDb, a.account.id, runId) : null;
  if (!run) return json({ error: "not_found" }, 404);
  const title = await runStepTitle(appDb, a.account.id, run.agentVersionId);
  return json(progressView(run, title));
}
