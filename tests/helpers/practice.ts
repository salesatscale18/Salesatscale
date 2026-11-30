/** Simulation room test helpers (lib/practice): a valid judge tool input for the scripted model. */
import { CRITERION_IDS } from "@/lib/practice/types";

/** A valid tool input; `over` changes parts of it. */
export function scorecardInput(over: Record<string, unknown> = {}, scores: Partial<Record<string, number>> = {}) {
  return {
    criteria: Object.fromEntries(CRITERION_IDS.map((id) => [id, { score: scores[id] ?? 4, evidence: id === "opening" ? "Hi, Dana here" : "", advice: `Advice for ${id}.` }])),
    questions_covered: ["team size", "Unknown question"],
    outcome: "next_step",
    summary: "Good start. The concern was answered too soon.",
    strengths: ["Clear opening."],
    improvements: ["Ask what is behind the concern.", "Offer one step.", "Check it landed.", "A fourth is cut."],
    moments: [{ message: 1, kind: "good", note: "Clear opening." }, { message: 2, kind: "missed", note: "Asked two things at once." }],
    ...over,
  };
}
