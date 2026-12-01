/**
 * Setup assistant conversations and turns (design note section 6). The assistant is an agent with its own prompt
 * and tools (lib/assistant/tools.ts), separate from the buyer agent. It runs on the "assistant" model role; the
 * platform pays (D2): usage is stored on assistant_messages, counted in the platform budget only (lib/ai/usage.ts),
 * and every call goes through budgetGuarded (the platform's monthly AI budget). The account's spend cap is not
 * checked or charged. Tests pass a ScriptedLlm: no paid call.
 */
import { and, asc, desc, eq, gte, inArray } from "drizzle-orm";
import type Anthropic from "@anthropic-ai/sdk";
import type { Db } from "@/db/types";
import {
  assistantChanges, assistantConversations, assistantMessages, sellerAccounts,
  type AssistantChange, type AssistantMessage, type AssistantScope, type AssistantUsage,
} from "@/db/schema";
import type { AccountAccess } from "@/lib/accounts/service";
import { AiBudgetError, budgetGuarded } from "@/lib/ai/usage";
import { modelFor } from "@/lib/ai/models";
import type { Block, LlmClient } from "@/lib/agent/llm";
import { rateLimit } from "@/lib/security/rate-limit";
import { isUuid } from "@/lib/security/ids";
import { AREAS } from "./areas";
import { canConfirm, changesOf } from "./changes";
import { ASSISTANT_TOOLS, runAssistantTool } from "./tools";
import { ASSISTANT_PROMPT, RESULT_TEXT, turnContext } from "./wording";
import type { AssistantView, ChangeCardView, TurnEvent } from "./types";
import { spokenText, turnLanguage } from "./spoken";

/** Model rounds per owner message (each tool round is one call). */
export const MAX_ROUNDS = 8;
/** Owner messages per account per hour (the platform pays: a guard against runaway use). */
export const MESSAGES_PER_HOUR = 60;
/** An open conversation from the same page is continued for this long; after it, the panel starts a new one. */
export const CONTINUE_WITHIN_MS = 12 * 60 * 60 * 1000;
const MAX_TEXT = 4000;
const HISTORY_ROWS = 80;

export async function getConversation(db: Db, accountId: string, conversationId: string) {
  if (!isUuid(conversationId)) return null;
  const [c] = await db.select().from(assistantConversations).where(and(eq(assistantConversations.id, conversationId), eq(assistantConversations.accountId, accountId)));
  return c ?? null;
}

/**
 * The person's conversation for a page: the latest open one from the same scope (used in the last 12 hours), else
 * a new one. `fresh` always starts a new one ("New conversation").
 */
export async function openConversation(db: Db, accountId: string, userId: string, scope: AssistantScope, opts: { fresh?: boolean; now?: Date } = {}) {
  const now = opts.now ?? new Date();
  if (!opts.fresh) {
    const [recent] = await db.select().from(assistantConversations)
      .where(and(
        eq(assistantConversations.accountId, accountId), eq(assistantConversations.userId, userId), eq(assistantConversations.scope, scope),
        eq(assistantConversations.status, "open"), gte(assistantConversations.updatedAt, new Date(now.getTime() - CONTINUE_WITHIN_MS)),
      ))
      .orderBy(desc(assistantConversations.updatedAt)).limit(1);
    if (recent) return recent;
  }
  const [row] = await db.insert(assistantConversations).values({ accountId, userId, scope, createdAt: now, updatedAt: now }).returning();
  return row;
}

/** One change as the panel's card, with its form and Publish links under /app/<slug>. */
export function changeCard(c: AssistantChange, slug: string): ChangeCardView {
  const a = AREAS[c.area];
  const publish = a.publishPath(c.change);
  return {
    id: c.id, area: c.area, summary: c.summary, risk: c.risk, status: c.status, before: c.before, after: c.after, evidence: c.evidence, error: c.error,
    formHref: `/app/${slug}${a.formPath(c.change)}`, publishHref: publish ? `/app/${slug}${publish}` : null, appliedAt: c.appliedAt?.toISOString() ?? null,
  };
}

/** The panel's view of a conversation. */
export async function conversationView(db: Db, access: Pick<AccountAccess, "role" | "actingAs"> & { account: { id: string; slug: string } }, conversationId: string): Promise<AssistantView | null> {
  const conv = await getConversation(db, access.account.id, conversationId);
  if (!conv) return null;
  const [rows, changes] = await Promise.all([
    db.select().from(assistantMessages)
      .where(and(eq(assistantMessages.accountId, access.account.id), eq(assistantMessages.conversationId, conv.id), inArray(assistantMessages.role, ["user", "assistant"])))
      .orderBy(asc(assistantMessages.createdAt), asc(assistantMessages.id)),
    changesOf(db, access.account.id, conv.id),
  ]);
  return {
    conversationId: conv.id,
    scope: conv.scope,
    messages: rows.filter((m) => m.content.trim()).map((m) => ({ id: m.id, role: m.role as "user" | "assistant", text: m.content, at: m.createdAt.toISOString() })),
    changes: changes.map((c) => changeCard(c, access.account.slug)),
    canConfirm: canConfirm(access),
  };
}

type Msg = Anthropic.Beta.BetaMessageParam;
/** A message from loosely typed stored blocks (they were the API's own blocks when stored). */
const msg = (role: "user" | "assistant", content: unknown): Msg => ({ role, content } as unknown as Msg);

/**
 * The model's messages from the stored rows: owner text, the assistant's content blocks (tool calls included) and
 * the tool results. A tool call without stored results (an interrupted turn) is dropped; consecutive user turns
 * are merged.
 */
export function historyMessages(rows: Pick<AssistantMessage, "role" | "content" | "toolCalls" | "toolResults">[]): Msg[] {
  const out: Msg[] = [];
  const push = (m: Msg) => {
    const last = out[out.length - 1];
    if (last && last.role === m.role && m.role === "user") {
      const blocks = (x: Msg): unknown[] => (typeof x.content === "string" ? [{ type: "text", text: x.content }] : [...((x.content ?? []) as unknown[])]);
      out[out.length - 1] = msg("user", [...blocks(last), ...blocks(m)]);
    } else out.push(m);
  };
  rows.forEach((r, i) => {
    if (r.role === "user") push({ role: "user", content: r.content });
    else if (r.role === "assistant") {
      const blocks = (r.toolCalls ?? [{ type: "text", text: r.content }]) as Block[];
      const answered = rows[i + 1]?.role === "tool";
      const kept = answered ? blocks : blocks.filter((b) => b.type !== "tool_use");
      if (kept.some((b) => b.type === "text" ? !!(b as { text: string }).text : true)) push(msg("assistant", kept));
    } else if (r.role === "tool" && r.toolResults?.length) push(msg("user", r.toolResults));
  });
  // The conversation must start with the owner.
  while (out.length && out[0].role !== "user") out.shift();
  return out;
}

export type TurnResult =
  | { ok: true; reply: string; spoken: string; language: string; changeIds: string[]; cancelled?: true }
  | { ok: false; error: string };

export type TurnOptions = {
  accountId: string; conversationId: string; text: string; llm: LlmClient; now?: () => Date;
  /** The language of the turn ("en", "he", …): the owner's, typed or spoken. Unset: read from the text. */
  language?: string;
  /** Cancels the turn (the owner interrupts): no further model round or tool call starts. */
  signal?: AbortSignal;
  /** Streamed events: text deltas, change cards (separate from the text), then one final event. */
  onEvent?: (e: TurnEvent) => void;
  /** Turns a stored change into its card (with the account's paths) for the "change" event. */
  card?: (c: AssistantChange) => ChangeCardView;
};

/**
 * One owner message and the assistant's reply: model rounds with tool calls until it answers in text (at most
 * MAX_ROUNDS). Every model call is budget-guarded (platform budget). Stored as it goes.
 */
export async function runAssistantTurn(db: Db, args: TurnOptions): Promise<TurnResult> {
  const emit = (e: TurnEvent) => { try { args.onEvent?.(e); } catch { /* a closed stream must not stop the turn */ } };
  const r = await turn(db, args, emit);
  emit(r.ok ? { type: "done", reply: r.reply, spoken: r.spoken, language: r.language, changeIds: r.changeIds, ...(r.cancelled ? { cancelled: true } : {}) } : { type: "error", error: r.error });
  return r;
}

async function turn(db: Db, args: TurnOptions, emit: (e: TurnEvent) => void): Promise<TurnResult> {
  const clock = args.now ?? (() => new Date());
  const conv = await getConversation(db, args.accountId, args.conversationId);
  if (!conv) return { ok: false, error: RESULT_TEXT.notFound };
  const text = args.text.trim().slice(0, MAX_TEXT);
  if (!text) return { ok: false, error: "Write a message." };
  const language = turnLanguage(args.language, text);
  const done = (reply: string, changeIds: string[], cancelled = false): TurnResult =>
    ({ ok: true, reply, spoken: spokenText(reply), language, changeIds, ...(cancelled ? { cancelled: true as const } : {}) });
  const limit = await rateLimit(db, `assistant:${args.accountId}`, { limit: MESSAGES_PER_HOUR, windowSeconds: 3600 }, clock());
  if (!limit.ok) return { ok: false, error: RESULT_TEXT.rateLimited };
  const [account] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, args.accountId));
  if (!account) return { ok: false, error: RESULT_TEXT.notFound };

  const store = async (row: { role: "user" | "assistant" | "tool"; content?: string; toolCalls?: unknown[]; toolResults?: unknown[]; usage?: AssistantUsage }) => {
    const [m] = await db.insert(assistantMessages).values({ accountId: args.accountId, conversationId: conv.id, content: "", ...row, createdAt: clock() }).returning();
    return m;
  };
  await store({ role: "user", content: text });

  const recent = await db.select().from(assistantMessages)
    .where(and(eq(assistantMessages.accountId, args.accountId), eq(assistantMessages.conversationId, conv.id)))
    .orderBy(desc(assistantMessages.createdAt), desc(assistantMessages.id)).limit(HISTORY_ROWS);
  const messages = historyMessages(recent.reverse());

  const open = await db.select({ id: assistantChanges.id, summary: assistantChanges.summary, risk: assistantChanges.risk }).from(assistantChanges)
    .where(and(eq(assistantChanges.accountId, args.accountId), eq(assistantChanges.conversationId, conv.id), eq(assistantChanges.status, "proposed")));
  const context = turnContext({
    company: account.tradeName, currency: account.currency, languages: account.languages, scope: conv.scope, today: clock().toISOString().slice(0, 10), open, language,
  });

  const llm = budgetGuarded(db, args.llm, clock);
  const changeIds: string[] = [];
  let reply = "";
  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      if (args.signal?.aborted) return done(reply, changeIds, true);
      const res = await llm.create({ model: modelFor("assistant"), effort: "medium", system: [ASSISTANT_PROMPT, context], tools: ASSISTANT_TOOLS, messages, maxTokens: 4000 });
      const said = res.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("\n").trim();
      await store({
        role: "assistant", content: said, toolCalls: res.content,
        usage: { model: res.model, inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens, cacheReadTokens: res.usage.cacheReadTokens, cacheWriteTokens: res.usage.cacheWriteTokens ?? 0 },
      });
      messages.push(msg("assistant", res.content));
      if (said) emit({ type: "text_delta", text: reply ? `\n\n${said}` : said });
      reply = reply ? `${reply}\n\n${said}` : said;
      const calls = res.content.filter((b): b is { type: "tool_use"; id: string; name: string; input: unknown } => b.type === "tool_use");
      if (!calls.length) break;
      const results = [];
      for (const call of calls) {
        // Cancelled mid-round: the remaining calls are answered as not run, so the stored history stays valid.
        if (args.signal?.aborted) {
          results.push({ type: "tool_result" as const, tool_use_id: call.id, content: "Not run: the owner interrupted.", is_error: true });
          continue;
        }
        const r = await runAssistantTool(db, { accountId: args.accountId, conversationId: conv.id }, call.name, call.input);
        if (r.changeId) {
          changeIds.push(r.changeId);
          if (args.card) {
            const [row] = await db.select().from(assistantChanges).where(eq(assistantChanges.id, r.changeId));
            if (row) emit({ type: "change", card: args.card(row) });
          }
        }
        results.push({ type: "tool_result" as const, tool_use_id: call.id, content: r.content, ...(r.isError ? { is_error: true } : {}) });
      }
      await store({ role: "tool", toolResults: results });
      messages.push({ role: "user", content: results });
      if (args.signal?.aborted) return done(reply, changeIds, true);
      if (round === MAX_ROUNDS - 1) {
        const stop = RESULT_TEXT.tooManyRounds;
        await store({ role: "assistant", content: stop });
        emit({ type: "text_delta", text: reply ? `\n\n${stop}` : stop });
        reply = reply ? `${reply}\n\n${stop}` : stop;
      }
    }
  } catch (e) {
    if (e instanceof AiBudgetError) {
      await store({ role: "assistant", content: RESULT_TEXT.budget });
      emit({ type: "text_delta", text: RESULT_TEXT.budget });
      return done(RESULT_TEXT.budget, changeIds);
    }
    console.error("[assistant] turn failed", e);
    return { ok: false, error: RESULT_TEXT.failed };
  } finally {
    await db.update(assistantConversations).set({ updatedAt: clock() }).where(eq(assistantConversations.id, conv.id));
  }
  return done(reply, changeIds);
}
