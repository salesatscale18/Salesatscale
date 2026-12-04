/**
 * Sales profiles, step 1 (voice TEST calls only): a preset of how the agent SOUNDS on a call. Pure and import-safe
 * from server and client code (the Voice settings panel reads the same list).
 *
 * A profile changes delivery only. It is stored as `salesProfile` in the version's voice settings JSON (no column, no
 * migration; no key = "Default (no profile)"). It reaches a call in two ways:
 * - The panel: picking a profile sets the existing Speaking pace and Voice controls to the profile's suggestions (the
 *   seller sees them change and can change them back). They are the version's ordinary settings, so the pace goes
 *   through the existing pace line ("## This call") and the voice through the existing voice field: no second path.
 * - The instructions: on a test call (SALES_PROFILE_FOR_BUYER_CALLS off), ONE "## How you sound" block right after the
 *   voice block (lib/voice-guarded/lean.ts loadCallInstructions). It says it changes only how things are said, never
 *   the selling steps, the tool rules, the safety lines or the facts, and that the rules above win.
 * Default (no profile) and every buyer call: the instructions are today's, byte for byte.
 */

export const SALES_PROFILE_IDS = ["consultative", "closer", "energetic", "calm_expert"] as const;
export type SalesProfileId = (typeof SALES_PROFILE_IDS)[number];

/**
 * Sales profiles on BUYER calls. Off: a version's stored profile adds nothing to a buyer call's instructions (its pace
 * and voice are the version's ordinary settings, as any seller's choice of them).
 */
export const SALES_PROFILE_FOR_BUYER_CALLS: boolean = false;

/** The delivery settings a profile is made of. */
export type SalesProfileDelivery = {
  tone: "warm" | "neutral" | "direct";
  energy: "calm" | "steady" | "lively";
  formality: "casual" | "professional";
  length: "short" | "medium";
  smallTalk: "none" | "a little";
  humour: "none" | "light";
  acknowledgements: "brief" | "none";
  /** "specifics": concrete facts and numbers first (Calm expert). */
  focus?: "specifics";
  /** The Speaking pace the panel sets (the existing pace line carries it to the call). */
  pace: "slower" | "normal" | "faster";
  /** The voice the panel suggests per model family (only names the panel offers: lib/voice/lab.ts voiceOptions). */
  voice: { gemini: string; openai: string };
};

export type SalesProfile = { id: SalesProfileId; label: string; delivery: SalesProfileDelivery };

/** The four presets, in the panel's order (after "Default (no profile)"). */
export const SALES_PROFILES: readonly SalesProfile[] = [
  {
    id: "consultative", label: "Consultative advisor",
    delivery: { tone: "warm", energy: "calm", formality: "professional", length: "medium", smallTalk: "a little", humour: "none", acknowledgements: "brief", pace: "normal", voice: { gemini: "Zephyr", openai: "coral" } },
  },
  {
    id: "closer", label: "Confident closer",
    delivery: { tone: "direct", energy: "steady", formality: "professional", length: "short", smallTalk: "none", humour: "none", acknowledgements: "none", pace: "normal", voice: { gemini: "Kore", openai: "ash" } },
  },
  {
    id: "energetic", label: "Energetic seller",
    delivery: { tone: "warm", energy: "lively", formality: "casual", length: "short", smallTalk: "a little", humour: "light", acknowledgements: "brief", pace: "faster", voice: { gemini: "Puck", openai: "shimmer" } },
  },
  {
    id: "calm_expert", label: "Calm expert",
    delivery: { tone: "neutral", energy: "calm", formality: "professional", length: "medium", smallTalk: "none", humour: "none", acknowledgements: "brief", focus: "specifics", pace: "slower", voice: { gemini: "Charon", openai: "sage" } },
  },
];

export function isSalesProfile(x: unknown): x is SalesProfileId {
  return typeof x === "string" && (SALES_PROFILE_IDS as readonly string[]).includes(x);
}

export function salesProfileOf(id: SalesProfileId): SalesProfile {
  return SALES_PROFILES.find((p) => p.id === id)!;
}

/** "Confident closer"; null for no profile (or an unknown stored value). */
export function salesProfileLabel(id: unknown): string | null {
  return isSalesProfile(id) ? salesProfileOf(id).label : null;
}

/** The stored profile of a version's voice settings JSON, or null (default, or an unknown value). */
export function storedSalesProfile(settings: unknown): SalesProfileId | null {
  const v = settings && typeof settings === "object" ? (settings as { salesProfile?: unknown }).salesProfile : undefined;
  return isSalesProfile(v) ? v : null;
}

/** The profile a call runs with: the version's, on a test call (buyer calls only once SALES_PROFILE_FOR_BUYER_CALLS is on). */
export function salesProfileFor(settings: unknown, isTest: boolean, forBuyers: boolean = SALES_PROFILE_FOR_BUYER_CALLS): SalesProfileId | null {
  return isTest || forBuyers ? storedSalesProfile(settings) : null;
}

/** The heading of the profile block. */
export const SALES_PROFILE_HEAD = "## How you sound";

const TONE = { warm: "warm", neutral: "neutral, matter-of-fact", direct: "direct, confident" } as const;
const ENERGY = { calm: "calm", steady: "steady", lively: "lively, with energy" } as const;
const FORMALITY = { casual: "casual, everyday words", professional: "plain, professional words" } as const;

function smallTalkLine(d: SalesProfileDelivery): string {
  if (d.smallTalk === "none") return d.humour === "light" ? "- No small talk; light humour now and then is fine." : "- No small talk and no jokes: go straight to what the buyer needs.";
  return d.humour === "light"
    ? "- A little small talk and light humour are fine, never about the buyer; then back to what they need."
    : "- A little small talk is fine when the buyer starts it; then back to what they need.";
}

/** The block a profile adds to a test call's instructions (plain words, a few short lines). */
export function salesProfileBlock(id: SalesProfileId): string {
  const p = salesProfileOf(id);
  const d = p.delivery;
  return [
    SALES_PROFILE_HEAD,
    `Sales profile: ${p.label}. This changes only how you say things, never the selling steps, the tool rules, the safety lines or the facts. Where a line here seems to differ from the rules above, the rules above win.`,
    `- Sound ${TONE[d.tone]} and ${ENERGY[d.energy]}; use ${FORMALITY[d.formality]}.`,
    // A medium length is the call's own rule ("one or two short spoken sentences per turn"): no line of its own here.
    ...(d.length === "short" ? ["- Keep replies short: one sentence when one is enough."] : []),
    smallTalkLine(d),
    d.acknowledgements === "brief"
      ? "- Acknowledge in a word or two only when it helps. Never say \"Great question!\" and do not thank the buyer again and again."
      : "- No filler acknowledgements: answer straight away. Never say \"Great question!\" and do not thank the buyer again and again.",
    ...(d.focus === "specifics" ? ["- Lead with specifics: the concrete facts and numbers the tools gave you, before general words."] : []),
  ].join("\n");
}

/**
 * The instructions with the profile block, right after the lean voice block (before the next section), else before
 * "## Stage now", else at the end. No profile: `text` itself, unchanged.
 */
export function withSalesProfile(text: string, id: SalesProfileId | null, voiceHead = "## On a voice call (always)"): string {
  if (!id) return text;
  const block = `\n\n${salesProfileBlock(id)}`;
  const head = text.indexOf(`\n${voiceHead}\n`);
  const next = head < 0 ? -1 : text.indexOf("\n\n## ", head + 1);
  if (next >= 0) return `${text.slice(0, next)}${block}${text.slice(next)}`;
  const stage = text.indexOf("\n## Stage now: ");
  if (stage >= 0) return `${text.slice(0, stage)}${block}${text.slice(stage)}`;
  return `${text}${block}`;
}

/**
 * What the panel sets when a profile is picked: its Speaking pace, and its voice for this model's family when the
 * panel offers that voice (`offered`: the voice select's values; "" is the model's default voice). Null voice: leave it.
 */
export function salesProfileFormValues(id: SalesProfileId, family: "gemini" | "openai" | "elevenlabs", offered: readonly { value: string; label: string; isDefault: boolean }[], defaultVoice: string | null):
  { pace: SalesProfileDelivery["pace"]; voice: string | null } {
  const d = salesProfileOf(id).delivery;
  const want = family === "gemini" ? d.voice.gemini : family === "openai" ? d.voice.openai : null;
  if (!want) return { pace: d.pace, voice: null };
  // The model's default voice is the select's empty value.
  if (want === defaultVoice) return { pace: d.pace, voice: "" };
  return { pace: d.pace, voice: offered.some((o) => o.value === want) ? want : null };
}
