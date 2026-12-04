/**
 * V2 chat (lib/agent/v2/switch.ts): an objection is saved once per turn (Voice's test chats, 4 Dec 2026: two
 * update_deal_state calls in one turn saved the same objection twice). Server-side, pure: the turn keeps one of these
 * and passes every update_deal_state input through it before the handler runs.
 * - A second save of the same play with the same status in this turn is a no-op on the objection: the objection is
 *   taken off the input (the rest of the save still runs) and the result says `objection_already_saved`.
 * - Still allowed: a save with a step after this turn's save without one (a new objection saved before its card was
 *   there, then again with the step it takes: STEP_DESCRIPTION), and a change of status (settled, dropped).
 */

/** What the result of a skipped save says (data). */
export const OBJECTION_ALREADY_SAVED = "already saved in this turn: nothing changed";

type Saved = { status: string; step: number | null };

export class TurnObjectionSaves {
  private readonly saved = new Map<string, Saved>();

  /** The input to run (the objection taken off when it repeats this turn's save) and whether it was a repeat. */
  check(input: unknown): { input: unknown; repeat: boolean } {
    if (!input || typeof input !== "object") return { input, repeat: false };
    const o = (input as { objection?: unknown }).objection;
    if (!o || typeof o !== "object") return { input, repeat: false };
    const { play, status, step } = o as { play?: unknown; status?: unknown; step?: unknown };
    if (typeof play !== "string" || typeof status !== "string") return { input, repeat: false };
    const now: Saved = { status, step: Number.isInteger(step) ? (step as number) : null };
    const before = this.saved.get(play);
    if (before && before.status === now.status && !(before.step === null && now.step !== null)) {
      return { input: { ...(input as Record<string, unknown>), objection: null }, repeat: true };
    }
    this.saved.set(play, { status, step: now.step ?? before?.step ?? null });
    return { input, repeat: false };
  }
}
