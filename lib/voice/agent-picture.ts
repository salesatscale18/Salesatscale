/**
 * Voice settings › Conversation › Agent picture (owner-approved, 4 Dec 2026): what fills the big circle of the live
 * call stage (components/sas/voice/live-call-stage.tsx) on the buyer chat and in the test lab. Cosmetic only. Stored in
 * the version's voice settings JSON (`agentPicture`, no column, no migration); no key is "sparkle" (only another choice
 * is stored). Pure: safe in client and server code.
 */
/** "avatar4" is a photo (public/agents/avatar-4.webp); "avatar1"–"avatar3" are drawn faces. */
export const AGENT_PICTURES = ["sparkle", "logo", "avatar1", "avatar2", "avatar3", "avatar4"] as const;
export type AgentPicture = (typeof AGENT_PICTURES)[number];
export const DEFAULT_AGENT_PICTURE: AgentPicture = "sparkle";

export function isAgentPicture(x: unknown): x is AgentPicture {
  return typeof x === "string" && (AGENT_PICTURES as readonly string[]).includes(x);
}

/** A version's agent picture from its stored voice settings JSON (anything missing or unknown: the sparkle). */
export function agentPictureOf(settings: unknown): AgentPicture {
  const v = settings && typeof settings === "object" ? (settings as { agentPicture?: unknown }).agentPicture : undefined;
  return isAgentPicture(v) ? v : DEFAULT_AGENT_PICTURE;
}

/** The seller's initials for the logo tile ("Acme Solar" → "AS"), as the chat header shows them. */
export function initialsOf(name: string): string {
  return name.split(/\s+/).filter(Boolean).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
}
