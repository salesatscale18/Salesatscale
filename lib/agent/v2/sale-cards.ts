/**
 * A seller's own card and facts for a play, as the V2 prompts print them (pure). Moved here unchanged from
 * lib/agent/v2/prompt.ts so the stage block (lib/agent/v2/stage.ts) can print a sale play's lines too: owner, 12 Dec
 * 2026 (cards on demand, D first step), "Finding the real need" and "Fitting the solution" are printed in the "Stage
 * now" block of the step they belong to instead of the stable prompt's "## Sales plays" section, with the same lines.
 */
import type { Playbook, PlayKey } from "@/db/schema";
import { DEFAULT_PLAYS, effectivePlay } from "../core/plays";
import { callRoleOf, withCallRole } from "../core/call-role";
import { resolveFlow } from "@/lib/sales-core/flow";
import { flowShowsCard } from "../step-content";

/** What the lines read of a playbook: the plays and the call role. */
type CardSource = Pick<Playbook, "plays" | "callRole">;

/** A seller's own card, as written (a default card is never shown here: its content is in the stage or the safety text). */
export function ownCard(p: CardSource, key: PlayKey): string {
  const { card, own } = effectivePlay(p, key);
  if (!own) return "";
  const role = callRoleOf(p);
  return [
    `This seller's own card: When: ${withCallRole(card.when, role)}`,
    `Do: ${card.do.map((s, i) => `${i + 1}) ${withCallRole(s, role)}`).join(" ")}`,
    `Example: "${withCallRole(card.example, role)}"`,
    `Not this: ${card.notThis.startsWith('"') ? card.notThis : `"${card.notThis}"`}`,
  ].join("\n");
}

export const factsLine = (p: CardSource, key: PlayKey) => {
  const { content } = effectivePlay(p, key);
  return content ? `This seller's facts: ${content}` : "";
};

/** The seller's own card and facts lines for a play, indented under its head line (none: empty). */
export const sellerPlayLines = (p: CardSource, key: PlayKey): string[] =>
  [ownCard(p, key), factsLine(p, key)].filter(Boolean).map((t) => t.replace(/^/gm, "  "));

/**
 * A sale play's lines as the "## Sales plays" section printed them: "- <title>: <when>" and the seller's own card and
 * facts indented under it; empty when the seller wrote neither (a company that edited nothing gets no line).
 */
export function salePlayLines(p: CardSource, key: PlayKey): string {
  const extra = sellerPlayLines(p, key);
  return extra.length ? [`- ${DEFAULT_PLAYS[key].title}: ${DEFAULT_PLAYS[key].when}`, ...extra].join("\n") : "";
}

/**
 * Whether the company's flow has a step that is on whose stage block prints this sale play's lines (lib/agent/v2/stage.ts):
 * the step's cards come from the platform table (lib/sales-core/step-cards.ts, read through lib/agent/step-content.ts):
 * "Finding the real need" at Understand; "Fitting the solution" at Understand or Recommend. When it has none (e.g.
 * Understand off), the lines stay in the stable prompt's "## Sales plays" section as before, so no company loses its
 * text (coordinator, 12 Dec 2026). Other plays: false (no step carries them).
 */
export function stageShowsPlay(p: { flow?: unknown }, key: PlayKey): boolean {
  return flowShowsCard(resolveFlow(p.flow), key);
}
