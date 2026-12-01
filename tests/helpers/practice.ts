/** Simulation room test helpers (lib/practice): valid judge tool inputs for the scripted model. */
import { CRITERION_IDS, CRITERION_IDS_V2 } from "@/lib/practice/types";

/** A valid version 1 tool input; `over` changes parts of it. */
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

/**
 * A valid version 2 tool input (a recipe session): the criteria with "adapting", two raised concerns (the pool's [1]
 * and [2]) and the stance; `over` changes parts of it.
 */
export function scorecardInputV2(over: Record<string, unknown> = {}, scores: Partial<Record<string, number>> = {}) {
  return {
    ...scorecardInput(),
    criteria: Object.fromEntries(CRITERION_IDS_V2.map((id) => [id, { score: scores[id] ?? 4, evidence: id === "opening" ? "Hi, Dana here" : "", advice: `Advice for ${id}.` }])),
    objections: [
      { concern: 1, score: 2, found_behind: "no", evidence: "", advice: "Ask what is behind it." },
      { concern: 2, score: 5, found_behind: "yes", evidence: "What would you need to see?", advice: "Keep asking." },
    ],
    stance: { start: "guarded", end: "open", turns: [{ message: 2, direction: "up", note: "Asked what they need." }] },
    ...over,
  };
}
