/**
 * Conversation stage DEFINITIONS (plan step 6, owner, Dec 2026): the six stages of a sales conversation are the
 * platform default, and a company may rename a stage, edit its goal and add discovery questions to it, per agent
 * version (switching a step on or off comes with the conversation flow, lib/sales-core/flow.ts, in progress). Only the static definition is data here; WHICH stage a conversation is in, what is
 * missing for the quote, the ask counts, the question budget, the price rules and the objection pause stay where they
 * are (lib/agent/core/stage.ts deriveStage) and are not changed by anything in this file.
 *
 * Shared definition vs channel wording: the title, the one-line goal and the extra questions are shared (both channels
 * read them). The "Do:" and "Moves on when:" lines of a stage block are channel wording and stay in each channel
 * (chat: lib/agent/v2/stage.ts; voice: lib/agent/core/stage.ts stageLines worded for a call by the voice swaps): today
 * they differ between chat and voice, and nothing here forces them to become the same.
 *
 * A company's overrides live in the agent version's playbook under an optional `stages` object, keyed by stage id:
 * `{ [id]: { title?, goal?, questions? } }`; only what is overridden is stored; absent means the default.
 * `validateStageOverrides` checks it before a save (a `skip` is an unknown field); `resolveStages` turns it into the six
 * resolved definitions once per conversation (pure and total: never throws; a stored `skip` is ignored). With no
 * overrides every channel's text is byte for byte as before: the default goal and the (empty) default questions are
 * not printed (the channel's own "Do:" lines word the default goal); an overridden goal or added questions are printed
 * by the lines below (`stageGoalLine`, `stageQuestionsLine`).
 *
 * Pure: no database, no I/O, no channel code.
 */

/** The six stage ids, in order (lib/agent/core/stage.ts `Stage`; a test pins that they are the same). */
export const SALES_STAGE_IDS = ["open", "understand", "recommend", "quote_close", "order_form", "after"] as const;
export type SalesStageId = (typeof SALES_STAGE_IDS)[number];

/** A stage's platform default definition. */
export type SalesStageDef = {
  readonly id: SalesStageId;
  /** Its place in the conversation, 1..6: fixed (a renamed stage keeps its number). */
  readonly number: number;
  /** Plain words, without the number ("Quote and close"); the label the conversation shows is `${number} ${title}`. */
  readonly title: string;
  /** One line: what the stage is for, channel-neutral. */
  readonly goal: string;
  /** Extra discovery questions the agent may ask in this stage (never the quote's needed fields): none by default. */
  readonly questions: readonly string[];
};

/** The six default stages (titles as lib/agent/core/stage.ts STAGE_TITLE has them, a test pins it). */
export const SALES_STAGES: readonly SalesStageDef[] = [
  {
    id: "open", number: 1, title: "Open", questions: [],
    goal: "Greet the buyer, react to what they said, and ask one easy question about how they handle it today.",
  },
  {
    id: "understand", number: 2, title: "Understand", questions: [],
    goal: "Find out what decides which products and how many, the facts the quote needs first.",
  },
  {
    id: "recommend", number: 3, title: "Recommend", questions: [],
    goal: "Recommend one set that fits what the buyer told you, and check that it sounds right to them.",
  },
  {
    id: "quote_close", number: 4, title: "Quote and close", questions: [],
    goal: "Make the quote and, with it, offer to send the order form.",
  },
  {
    id: "order_form", number: 5, title: "Order form", questions: [],
    goal: "When the buyer agrees, send the order form, where they fill in their details, sign and pay.",
  },
  {
    id: "after", number: 6, title: "After", questions: [],
    goal: "Answer the buyer's questions until the order is paid; no new selling.",
  },
];

/** One stage's stored override; only what differs from the default. */
export type StageOverride = { title?: string; goal?: string; questions?: string[] };
/** The playbook's `stages` object. */
export type StageOverrides = Partial<Record<SalesStageId, StageOverride>>;

/** A stage as a conversation uses it: the default with the company's overrides, and which parts were overridden. */
export type ResolvedStage = {
  readonly id: SalesStageId;
  readonly number: number;
  readonly title: string;
  /** `${number} ${title}` ("4 Quote and close"): what a stage block's "## Stage now:" header shows. */
  readonly label: string;
  /** The default label: what lib/agent/core/stage.ts writes before a channel applies the definition. */
  readonly defaultLabel: string;
  readonly goal: string;
  readonly questions: readonly string[];
  /** Which parts differ from the default (a goal or questions are printed only when they do). */
  readonly overridden: { readonly title: boolean; readonly goal: boolean; readonly questions: boolean };
};

/**
 * What the block's lines read of a stage: a `ResolvedStage`, or a flow's `ResolvedStep` (lib/sales-core/flow.ts
 * `resolveSteps`, numbered by its place among the steps that are on).
 */
export type StageTexts = Pick<ResolvedStage, "number" | "title" | "label" | "defaultLabel" | "goal" | "questions" | "overridden">;

/** Limits of what a company may store (characters, after trimming; questions per stage). */
export const STAGE_LIMITS = { title: 40, goal: 240, question: 160, questions: 5 } as const;

const OVERRIDE_KEYS = new Set(["title", "goal", "questions"]);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStageId = (k: string): k is SalesStageId => (SALES_STAGE_IDS as readonly string[]).includes(k);

/** The default definition of a stage id. */
export function salesStageDef(id: SalesStageId): SalesStageDef {
  return SALES_STAGES.find((s) => s.id === id)!;
}

/**
 * Why a stored text is not allowed, or null. One line, within `max`, and never a line the stage block gives a meaning
 * of its own (a header, "Do:", "Moves on when:", "Prices:"): a company words the goal, never when the stage moves on.
 */
function textProblem(v: unknown, max: number): string | null {
  if (typeof v !== "string") return "Must be text.";
  const t = v.trim();
  if (!t) return "Must not be empty (leave it out to keep the default).";
  if (t.length > max) return `At most ${max} characters.`;
  if (/[\r\n\u0085\u2028\u2029]/.test(v)) return "One line only.";
  if (/^(#|do:|prices:|stage now\b|unchanged:)/i.test(t) || /moves on when/i.test(t)) return "Say what the stage is for; when it moves on is set by the platform.";
  return null;
}

/**
 * Checks a playbook's `stages` before a save. Absent (undefined or null) is fine. Errors are keyed by stage id, or
 * `<id>.<field>` ("understand.title", "recommend.questions.2"), `_` for the whole value. Unknown stage ids, unknown
 * fields (a free-text "moves on when" and `skip` among them), empty or too long texts are rejected. The value
 * returned holds the texts trimmed.
 */
export function validateStageOverrides(input: unknown): { ok: true; value: StageOverrides } | { ok: false; errors: Record<string, string> } {
  if (input === undefined || input === null) return { ok: true, value: {} };
  if (!isRecord(input)) return { ok: false, errors: { _: "Stages must be an object keyed by stage id." } };
  const errors: Record<string, string> = {};
  const value: StageOverrides = {};
  for (const [id, raw] of Object.entries(input)) {
    if (!isStageId(id)) {
      errors[id] = `Unknown stage. Stages: ${SALES_STAGE_IDS.join(", ")}.`;
      continue;
    }
    if (!isRecord(raw)) {
      errors[id] = "Must be an object.";
      continue;
    }
    const out: StageOverride = {};
    for (const [k, v] of Object.entries(raw)) {
      if (!OVERRIDE_KEYS.has(k)) {
        errors[`${id}.${k}`] = "Unknown field. A stage takes title, goal and questions.";
        continue;
      }
      if (k === "title" || k === "goal") {
        const p = textProblem(v, STAGE_LIMITS[k]);
        if (p) errors[`${id}.${k}`] = p;
        else out[k] = (v as string).trim();
      } else {
        if (!Array.isArray(v)) {
          errors[`${id}.questions`] = "Must be a list of questions.";
          continue;
        }
        if (v.length > STAGE_LIMITS.questions) {
          errors[`${id}.questions`] = `At most ${STAGE_LIMITS.questions} questions.`;
          continue;
        }
        const qs: string[] = [];
        v.forEach((q, i) => {
          const p = textProblem(q, STAGE_LIMITS.question);
          if (p) errors[`${id}.questions.${i}`] = p;
          else qs.push((q as string).trim());
        });
        if (qs.length === v.length) out.questions = qs;
      }
    }
    if (Object.keys(out).length) value[id] = out;
  }
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value };
}

/**
 * The six stages, in order, with the company's overrides applied (the playbook's `stages`, read defensively). Total:
 * never throws; a part that is not valid (see validateStageOverrides) keeps its default, the rest still applies; a
 * stored `skip` (no longer a field) is ignored.
 */
export function resolveStages(overrides: unknown): ResolvedStage[] {
  const all = isRecord(overrides) ? overrides : {};
  return SALES_STAGES.map((def) => {
    const o = isRecord(all[def.id]) ? (all[def.id] as Record<string, unknown>) : {};
    const title = textProblem(o.title, STAGE_LIMITS.title) === null ? (o.title as string).trim() : def.title;
    const goal = textProblem(o.goal, STAGE_LIMITS.goal) === null ? (o.goal as string).trim() : def.goal;
    const qsOk = Array.isArray(o.questions) && o.questions.length <= STAGE_LIMITS.questions && o.questions.every((q) => textProblem(q, STAGE_LIMITS.question) === null);
    const questions = qsOk ? (o.questions as string[]).map((q) => q.trim()) : def.questions;
    return {
      id: def.id, number: def.number, title, label: `${def.number} ${title}`, defaultLabel: `${def.number} ${def.title}`, goal, questions,
      overridden: { title: title !== def.title, goal: goal !== def.goal, questions: questions.join("\n") !== def.questions.join("\n") },
    };
  });
}

/** The six default stages, resolved (no overrides). */
export const DEFAULT_STAGES: readonly ResolvedStage[] = resolveStages(undefined);

/** The resolved stage of an id (`stages`: resolveStages' result; absent: the defaults). */
export function stageOf(id: SalesStageId, stages: readonly ResolvedStage[] = DEFAULT_STAGES): ResolvedStage {
  return stages.find((s) => s.id === id) ?? DEFAULT_STAGES.find((s) => s.id === id)!;
}

/** Whether anything differs from the platform default (a title, a goal or questions). */
export function stagesOverridden(stages: readonly Pick<ResolvedStage, "overridden">[]): boolean {
  return stages.some((s) => s.overridden.title || s.overridden.goal || s.overridden.questions);
}

/** One short line for a log: "defaults", or per stage what differs ("understand:title,questions recommend:goal"). */
export function stagesSummary(stages: readonly (Pick<ResolvedStage, "overridden"> & { readonly id: string })[]): string {
  const parts = stages.map((s) => {
    const what = [s.overridden.title && "title", s.overridden.goal && "goal", s.overridden.questions && "questions"].filter(Boolean);
    return what.length ? `${s.id}:${what.join(",")}` : "";
  }).filter(Boolean);
  return parts.length ? parts.join(" ") : "defaults";
}

/** The goal line of a stage block: only for a goal the company changed (the default goal is in the channel's own "Do:"). */
export function stageGoalLine(s: Pick<ResolvedStage, "overridden" | "goal">): string | null {
  return s.overridden.goal ? `Goal of this stage: ${s.goal}` : null;
}

/**
 * The extra questions line of a stage block (none: null). They are discovery questions: never needed for the quote,
 * never recorded as asked, and never a reason to hold the quote back.
 */
export function stageQuestionsLine(s: Pick<ResolvedStage, "questions">): string | null {
  if (!s.questions.length) return null;
  return `Also ask, when it fits (each at most once, without insisting; never needed for the quote, so never hold the quote back for them): ${s.questions.map((q) => `"${q}"`).join("; ")}`;
}

const HEADER = /^## Stage now: (\d+) (.+)$/;

/** A stage's default title: its default label without the number ("Quote and close"). */
const defaultTitleOf = (s: StageTexts) => s.defaultLabel.replace(/^\d+ /, "");

/**
 * The stage a "## Stage now: <n> <title>" header is for: the one whose default label it shows ("<n> <default title>"),
 * else (a flow numbers its steps by position, while resolveStages' six keep their fixed numbers) the one whose default
 * TITLE it shows, unless that title is a company's title already shown there (applied before: nothing to do).
 */
function stageOfHeader(stages: readonly StageTexts[], n: string, title: string): StageTexts | undefined {
  const exact = stages.find((x) => x.defaultLabel === `${n} ${title}`);
  if (exact) return exact;
  if (stages.some((x) => x.overridden.title && x.title === title)) return undefined;
  return stages.find((x) => defaultTitleOf(x) === title);
}

/**
 * A text holding stage blocks ("## Stage now: <n> <title>" and the lines after it) with the company's definitions:
 * the header shows the stage's title after the number found in the text (the step's place among the flow's steps that
 * are on, any number of digits: a flow with a step off numbers the later ones down), an overridden goal goes right
 * under the header, and the extra questions go before the block's "Moves on when:" line (no such line: under the header
 * and goal). A block runs to the next "## " heading or blank line. Only a header with a default title is rewritten (the
 * text as lib/agent/core/stage.ts writes it), matched on the default title; `stages` may be resolveStages' six or a
 * flow's steps (resolveSteps). A block that already has its lines is left as it is, so applying it twice changes nothing
 * more. With no overrides it returns `text` itself, byte for byte. Pure.
 */
export function withStageDefinitions(text: string, stages: readonly StageTexts[]): string {
  if (!stagesOverridden(stages) || !text.includes("## Stage now: ")) return text;
  const lines = text.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = HEADER.exec(lines[i]!);
    const s = m ? stageOfHeader(stages, m[1]!, m[2]!) : undefined;
    if (!m || !s) {
      out.push(lines[i]!);
      continue;
    }
    let end = i + 1;
    while (end < lines.length && lines[end] !== "" && !lines[end]!.startsWith("## ")) end++;
    const block = lines.slice(i + 1, end);
    const goal = stageGoalLine(s);
    const questions = stageQuestionsLine(s);
    if ((goal && block[0] === goal) || (questions && block.includes(questions))) {
      out.push(lines[i]!);
      continue;
    }
    // The number found in the text (the step's place), the title from the stage: its label for the default flow.
    out.push(`## Stage now: ${m[1]} ${s.title}`);
    if (goal) out.push(goal);
    if (!questions) continue;
    const moves = block.findIndex((l) => l.startsWith("Moves on when:"));
    if (moves < 0) {
      out.push(questions);
      continue;
    }
    out.push(...block.slice(0, moves), questions);
    i += moves;
  }
  return out.join("\n");
}
