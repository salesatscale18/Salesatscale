/**
 * One assistant turn, streamed (lib/assistant/README.md): POST {conversationId, text, language?, page?} →
 * newline-delimited JSON TurnEvents (turn, text_delta…, change…, then done or error). Closing the request
 * (the owner interrupts) cancels the turn: no further model round or tool call starts.
 * Sign-in: proxy.ts; account access and the role: here, on the server. Platform staff (acting as) may read the
 * conversation but not send: the assistant only makes changes for the account's own members to confirm.
 */
import { after } from "next/server";
import { revalidatePath } from "next/cache";
import { appDb, requireAccount } from "@/lib/auth/account";
import { canConfirm } from "@/lib/assistant/changes";
import { getConversation, runAssistantTurn, changeCard } from "@/lib/assistant/service";
import { assistantLlm } from "@/lib/assistant/llm";
import { turnLanguage } from "@/lib/assistant/spoken";
import { RESULT_TEXT } from "@/lib/assistant/wording";
import type { TurnEvent } from "@/lib/assistant/types";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const line = (e: TurnEvent) => `${JSON.stringify(e)}\n`;
const single = (e: TurnEvent, status = 200) => new Response(line(e), { status, headers: { "content-type": "application/x-ndjson; charset=utf-8" } });

export async function POST(req: Request, { params }: { params: Promise<{ account: string }> }) {
  const { account: slug } = await params;
  const a = await requireAccount(slug);
  if (!canConfirm(a)) return single({ type: "error", error: RESULT_TEXT.viewOnly }, 403);
  const body = (await req.json().catch(() => null)) as { conversationId?: unknown; text?: unknown; language?: unknown; page?: unknown } | null;
  const conversationId = typeof body?.conversationId === "string" ? body.conversationId : "";
  const text = typeof body?.text === "string" ? body.text : "";
  const language = typeof body?.language === "string" ? body.language.slice(0, 10) : undefined;
  if (!(await getConversation(appDb, a.account.id, conversationId))) return single({ type: "error", error: RESULT_TEXT.notFound }, 404);
  const llm = assistantLlm();
  if (!llm) return single({ type: "error", error: RESULT_TEXT.notConfigured }, 503);

  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let open = true;
      const send = (e: TurnEvent) => { if (open) { try { controller.enqueue(enc.encode(line(e))); } catch { open = false; } } };
      send({ type: "turn", conversationId, language: turnLanguage(language, text) });
      const r = await runAssistantTurn(appDb, {
        accountId: a.account.id, conversationId, text, language, llm, signal: req.signal, onEvent: send, card: (c) => changeCard(c, a.account.slug),
        page: typeof body?.page === "string" ? body.page : undefined,
        // Typed approval ("approve"): confirmed for this member, as the card's Confirm action does.
        approver: a,
      });
      // A typed approval saved a card: the pages show it (the panel also refreshes), and a confirmed website is read
      // after the response, as on the Sources page. Inside a stream these may be refused: then the website is read now.
      if (r.ok && r.applied) { try { revalidatePath(`/app/${a.account.slug}`, "layout"); } catch { /* the panel refreshes the page */ } }
      if (r.ok && r.later) {
        const later = r.later;
        try { after(later); } catch { await later().catch((e) => console.error("[assistant] follow-up failed", e)); }
      }
      open = false;
      try { controller.close(); } catch { /* already closed by the client */ }
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" } });
}
