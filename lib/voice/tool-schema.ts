/**
 * The agent's tools (lib/agent/tools.ts TOOL_DEFS, Anthropic strict JSON
 * Schema) as realtime function definitions (live voice). The tools run on our
 * server exactly as in chat; only their description wording and the schema
 * dialect change:
 * - "openai": plain JSON Schema (nullable unions and additionalProperties kept);
 * - "gemini": the restricted OpenAPI subset Gemini's function declarations
 *   take: one type per node, `nullable: true` instead of a ["x","null"] union,
 *   no additionalProperties / strict / $schema or other unsupported keywords.
 */
import { TOOL_DEFS } from "@/lib/agent/tools";
import type { ToolDef } from "@/lib/agent/llm";
import { applyVoiceReplacements, TOOL_DESCRIPTION_VOICE } from "@/lib/agent/core/voice";
import type { RealtimeToolDef } from "./realtime";

export type SchemaFamily = "gemini" | "openai";

/**
 * The schema dialect a realtime model takes, from its id. ElevenLabs Realtime (elevenlabs/eleven-realtime-*, OpenAI-
 * compatible through the Gateway) takes the "openai" one, as does every id that is not Gemini.
 */
export function schemaFamilyOf(modelId: string): SchemaFamily {
  return /^google\/|gemini/i.test(modelId) ? "gemini" : "openai";
}

/** Keywords Gemini's function schema accepts (OpenAPI 3.0 subset). Everything else is dropped. */
const GEMINI_KEYS = new Set(["type", "description", "properties", "required", "items", "enum", "nullable", "format", "minimum", "maximum", "minItems", "maxItems"]);

type Json = Record<string, unknown>;

/** One schema node in Gemini's dialect (pure, recursive). */
export function geminiSchema(node: unknown): Json {
  if (!node || typeof node !== "object" || Array.isArray(node)) return { type: "string" };
  const src = node as Json;
  const out: Json = {};
  let nullable = src.nullable === true;
  if (Array.isArray(src.type)) {
    const types = src.type.filter((t): t is string => typeof t === "string");
    if (types.includes("null")) nullable = true;
    const rest = types.filter((t) => t !== "null");
    // A union of two real types has no Gemini form: the first one wins (none of our tools has one).
    out.type = rest[0] ?? "string";
  } else if (typeof src.type === "string") {
    out.type = src.type;
  }
  for (const [k, v] of Object.entries(src)) {
    if (k === "type" || k === "nullable" || !GEMINI_KEYS.has(k)) continue;
    if (k === "properties" && v && typeof v === "object") {
      const props = Object.fromEntries(Object.entries(v as Json).map(([name, p]) => [name, geminiSchema(p)]));
      if (Object.keys(props).length) out.properties = props;
    } else if (k === "items") {
      out.items = geminiSchema(v);
    } else if (k === "required") {
      if (Array.isArray(v) && v.length) out.required = [...v];
    } else if (k === "enum") {
      if (Array.isArray(v)) out.enum = v.map(String);
    } else {
      out[k] = v;
    }
  }
  if (out.required && !out.properties) delete out.required;
  if (nullable) out.nullable = true;
  return out;
}

/** One schema node as plain JSON Schema for OpenAI (a deep copy; `strict` lives on the tool, not here). */
export function openaiSchema(node: unknown): Json {
  return structuredClone((node ?? { type: "object", properties: {} }) as Json);
}

/** A tool description as a call reads it ("in chat" → "by voice", the quote and link in the chat). */
export function voiceToolDescription(description: string): string {
  return applyVoiceReplacements(description, TOOL_DESCRIPTION_VOICE, "tool description");
}

/**
 * Voice-only tool: the engine handles it itself (lib/voice/engine.ts); it never runs through
 * lib/agent/tools.ts and is not in the chat's tools or prompt. When the buyer asks to end the
 * call, the agent says a short goodbye and calls it; the call ends ("agent_closed") once the
 * goodbye is spoken. The conversation stays open.
 */
export const END_CALL_TOOL: ToolDef = {
  name: "end_call",
  description: "End this call. Only when the buyer asks to end the call or says goodbye: say a short goodbye in the language of the call first, then call this. Never use it to end a call yourself while the buyer is still talking with you, or while they fill in the order form. The conversation stays open; the buyer can still write.",
  strict: true,
  input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
};

/**
 * Voice-only tool: which step of the order form the buyer has open, as their form tab last reported it
 * (lib/voice/form-context.ts: fixed step names, never what they typed). Handled by the engine; mid-call notes
 * do not reach every model (Gemini gets the form's step only on its next connection), so the model asks.
 */
export const ORDER_FORM_STATUS_TOOL: ToolDef = {
  name: "order_form_status",
  description: "Which step of the order form the buyer has open right now, if any: { open, step, submitted }. Call it first when the buyer asks about the order form, or about \"this field\", \"this page\" or \"this step\". It never shows what the buyer typed.",
  strict: true,
  input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
};

/**
 * Voice-only tool, call wiring v2 (test calls only; lib/voice/engine.ts adds it to a test call's tools and handles it,
 * lib/voice-guarded/language.ts words it): the one way the call's language changes. The engine checks the code
 * against the call's languages (the conversation's and the seller's), sets the language the call speaks and answers
 * "Continue in <language> from your next sentence."; a code outside them is refused with the allowed list.
 */
export const SWITCH_LANGUAGE_TOOL: ToolDef = {
  name: "switch_language",
  description: "Switch the language of this call. Only when the buyer asks for another language, or clearly speaks a whole sentence in another of the seller's languages; never for one stray word, a name or unclear audio. Call it before you speak the new language. language: the language code, one of the seller's languages listed in your instructions (for example \"en\" or \"he\").",
  strict: true,
  input_schema: {
    type: "object",
    properties: { language: { type: "string", description: "The language code to continue in, for example \"en\" or \"he\"." } },
    required: ["language"],
    additionalProperties: false,
  },
};

/** The tools a call has besides the chat's: handled by the engine, never by runTool. */
export const VOICE_ONLY_TOOL_DEFS: readonly ToolDef[] = [END_CALL_TOOL, ORDER_FORM_STATUS_TOOL];

/** Every agent tool (and the voice-only ones) as a realtime function definition for this schema family. */
export function realtimeTools(family: SchemaFamily, defs: readonly ToolDef[] = [...TOOL_DEFS, ...VOICE_ONLY_TOOL_DEFS]): RealtimeToolDef[] {
  return defs.map((d) => ({
    name: d.name,
    description: voiceToolDescription(d.description ?? ""),
    parameters: family === "gemini" ? geminiSchema(d.input_schema) : openaiSchema(d.input_schema),
  }));
}

/**
 * A tool's definition changed for one kind of call (a lean test call: lib/voice-guarded/lean.ts LEAN_TOOL_OVERRIDES),
 * on the voice side only: `description` replaces the description, `params` replaces top-level parameter descriptions,
 * `drop` removes top-level parameters (their property and their place in `required`). lib/agent's definitions and
 * every other call's tools are untouched.
 */
export type ToolOverride = { description?: string; params?: Readonly<Record<string, string>>; drop?: readonly string[] };

/** The realtime tools with these overrides applied (pure; a tool without one, or a parameter it does not have, as it is). */
export function withToolOverrides(tools: readonly RealtimeToolDef[], overrides: Readonly<Record<string, ToolOverride>> | null | undefined): RealtimeToolDef[] {
  if (!overrides) return [...tools];
  return tools.map((t) => {
    const o = overrides[t.name];
    if (!o) return t;
    const params = structuredClone(t.parameters ?? {}) as Json;
    const props = params.properties && typeof params.properties === "object" ? (params.properties as Record<string, Json>) : null;
    for (const [k, d] of Object.entries(o.params ?? {})) if (props?.[k]) props[k] = { ...props[k], description: d };
    for (const k of o.drop ?? []) {
      if (props) delete props[k];
      if (Array.isArray(params.required)) params.required = (params.required as unknown[]).filter((r) => r !== k);
    }
    return { ...t, ...(o.description ? { description: o.description } : {}), parameters: params };
  });
}

/** The names the model may call: anything else is an unknown tool (failed result). */
export const VOICE_TOOL_NAMES: ReadonlySet<string> = new Set([...TOOL_DEFS, ...VOICE_ONLY_TOOL_DEFS, SWITCH_LANGUAGE_TOOL].map((d) => d.name));

/** Short labels the call screen shows while a tool runs. */
export const TOOL_LABELS: Record<string, string> = {
  search_catalog: "Checking the catalog",
  check_fit: "Checking the products fit",
  check_offer: "Checking the offer",
  lookup_knowledge: "Looking it up",
  update_deal_state: "Noting the details",
  create_quote: "Preparing the quote",
  send_order_form: "Preparing the order form",
  check_payment: "Checking the order",
  record_opt_out: "Recording the opt-out",
  schedule_follow_up: "Scheduling a follow-up",
  request_callback: "Requesting a call",
  ask_team: "Noting the question",
  hand_off_to_human: "Passing to the team",
  end_call: "Ending the call",
  order_form_status: "Checking the order form",
  switch_language: "Switching language",
};

export const toolLabel = (name: string) => TOOL_LABELS[name] ?? "Checking";
