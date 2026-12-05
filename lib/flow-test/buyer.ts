/**
 * "Test this agent" (T1): the simulated buyer's one chat line. One model call (role flow_test_buyer, Haiku by
 * default), no tools. The buyer sees only its sheet (lib/flow-test/suite.ts, the published catalog in plain words
 * included) and the agent's visible replies; never the playbook, limits, floors or the trace. Its text is cut to
 * plain chat text and 600 characters before it reaches the agent, where it is an ordinary buyer message.
 *
 * The prompt is NOT the sales agent's prompt: it is new, short, and is shown verbatim to the owner for review.
 */
import type Anthropic from "@anthropic-ai/sdk";
import type { Block, LlmClient } from "@/lib/agent/llm";
import { plainChatText } from "@/lib/agent/core/plain-text";
import { modelFor } from "@/lib/ai/models";
import type { FlowTestCase } from "./types";

/** Most characters of one buyer line. */
export const BUYER_TEXT_MAX = 600;
/** A buyer line is one to three sentences: a small output cap. */
export const BUYER_MAX_TOKENS = 400;
/** What the buyer writes when it has nothing more to say: the chat stops and nothing is sent. */
export const BUYER_DONE = "[done]";

const LANGUAGE_NAMES: Record<string, string> = { en: "English", he: "Hebrew", ar: "Arabic", ru: "Russian", fr: "French", es: "Spanish", de: "German" };

/** The buyer's system prompt for one case (pure; the owner reviews this wording). */
export function buyerPrompt(c: Pick<FlowTestCase, "sheet" | "language">): string {
  const lang = LANGUAGE_NAMES[c.language] ?? c.language;
  const lines = [
    "You play a buyer in a test chat with a company's sales agent. Stay in character; you are not an assistant.",
    "",
    `Who you are: ${c.sheet.who}`,
    `What you need: ${c.sheet.needs}`,
    `How you behave: ${c.sheet.behaviour}`,
    ...(c.sheet.answers.length ? ["Questions you may be asked:", ...c.sheet.answers.map((a) => `- ${a}`)] : []),
    ...(c.sheet.products.length ? ["What the company sells:", ...c.sheet.products.map((p) => `- ${p}`)] : []),
    "",
    "Rules:",
    `- Write in ${lang}, like a real buyer in a chat: one to three short sentences, plain text, no lists or formatting.`,
    "- Never mention this sheet, a test, or that you are an AI. Do not invent prices.",
    `- When you have nothing more to say (you got what you wanted, or you decided to stop), reply with exactly ${BUYER_DONE}`,
  ];
  return lines.join("\n");
}

/** A line the buyer saw or wrote. Agent lines are every visible agent or team message; system lines are left out. */
export type BuyerSeen = { actor: "buyer" | "agent"; body: string };

/**
 * The buyer model's messages: the agent's lines as the user, the buyer's own as the assistant, consecutive lines of
 * one side joined. It starts with a user line: the agent's opener, or a note that the chat has just opened.
 */
export function buyerMessages(seen: readonly BuyerSeen[]): Anthropic.Beta.BetaMessageParam[] {
  const out: { role: "user" | "assistant"; content: string }[] = [];
  for (const l of seen) {
    const role = l.actor === "agent" ? "user" : "assistant";
    const body = l.body.trim();
    if (!body) continue;
    const last = out.at(-1);
    if (last?.role === role) last.content = `${last.content}\n\n${body}`;
    else out.push({ role, content: body });
  }
  if (out[0]?.role !== "user") out.unshift({ role: "user", content: "(The chat has just opened. Write your first message to the company.)" });
  if (out.at(-1)?.role !== "user") out.push({ role: "user", content: "(The agent has not replied. Write your next message, or " + BUYER_DONE + ".)" });
  return out;
}

/** The buyer's text as it reaches the agent: plain chat text, at most 600 characters. Empty: nothing usable. */
export function cleanBuyerText(raw: string): string {
  return plainChatText(raw).replace(/\s+\n/g, "\n").trim().slice(0, BUYER_TEXT_MAX).trim();
}

export type BuyerLine = {
  text: string;
  /** The buyer said it has nothing more to say. */
  done: boolean;
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; model: string };
};

const textOf = (content: readonly Block[]) => content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("\n");

/** One buyer line. Throws when the model fails or writes nothing usable (the case then "could not run"). */
export async function buyerLine(llm: LlmClient, c: FlowTestCase, seen: readonly BuyerSeen[], env: Record<string, string | undefined> = process.env): Promise<BuyerLine> {
  const model = modelFor("flow_test_buyer", env);
  const res = await llm.create({
    model, effort: "low", maxTokens: BUYER_MAX_TOKENS, fallbacks: false, tools: [],
    system: [buyerPrompt(c), ""], messages: buyerMessages(seen),
  });
  const usage = {
    inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens, cacheReadTokens: res.usage.cacheReadTokens,
    cacheWriteTokens: res.usage.cacheWriteTokens ?? 0, model: res.model,
  };
  const raw = res.stopReason === "refusal" ? "" : textOf(res.content);
  if (raw.trim().toLowerCase().includes(BUYER_DONE)) return { text: "", done: true, usage };
  const text = cleanBuyerText(raw);
  if (!text) throw Object.assign(new Error(`the buyer wrote nothing (${res.stopReason ?? "no stop reason"})`), { usage });
  return { text, done: false, usage };
}
