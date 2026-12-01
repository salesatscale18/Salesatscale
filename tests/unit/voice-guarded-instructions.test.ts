/**
 * "Classic + guards" instructions (lib/voice-guarded/instructions.ts): for the golden inputs
 * (tests/fixtures/voice-classic/input.json), the guarded instructions are Classic's instructions for the same inputs
 * with exactly these changes, in the Classic voice block, and nothing else:
 * - Classic's hand-off line ("…say goodbye: the call ends there.") replaced by Current's two hand-off lines (K7);
 * - the read-as-given line right after Classic's price line (K6), then the line that keeps the agent's own steps,
 *   attempts, rules, tools and instructions out of what it says (and out of its reasons);
 * - the tools-before-words line where Classic's line about checks is, followed by Classic's "Do not announce your
 *   checks" line: Classic's filler line ("say a short filler first") is dropped whatever the fillers setting;
 * - Current's order_form_status line right before Classic's order-form note line (K12);
 * - a recorded call: Current's recording rule at the end of the voice block (K8).
 * The later Current texts left out (T2 "tools first, speak once", T3 language notes) are asserted absent. The tools
 * are Classic's plus order_form_status.
 */
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { buildVoiceInstructions as classicInstructions, expectedCallLanguages } from "@/lib/voice-classic/instructions";
import { buildVoiceInstructions as currentInstructions } from "@/lib/voice/instructions";
import { realtimeTools as classicTools } from "@/lib/voice-classic/tool-schema";
import { realtimeTools as currentTools } from "@/lib/voice/tool-schema";
import { voiceCallBlock as currentBlock } from "@/lib/agent/core/voice";
import { RECORDING_ASKED_ONLY, RECORDING_ASKED_REPLY, recordedCallRule } from "@/lib/voice/recording-settings";
import {
  CLASSIC_FILLER_LINE, CLASSIC_FORM_NOTE_LINE_START, CLASSIC_HANDOFF_LINE, CLASSIC_NO_ANNOUNCE_LINE, CLASSIC_PRICES_LINE,
  currentHandoffLines, currentOrderFormStatusLine, guardedAddedLines, guardedInstructions, guardedRemovedLines, NO_INTERNALS_LINE, READ_AS_GIVEN_LINE,
  TOOL_RESULTS_LINE, TOOLS_FIRST_LINE, withToolResultsLine,
} from "@/lib/voice-guarded/instructions";
import { voiceCallBlock as classicBlock } from "@/lib/voice-classic/voice-block";
import { guardedTools } from "@/lib/voice-guarded/profile";

// These tests pin today's test-call results (the result contract pilot off, RESULT_CONTRACT_PILOT in lib/voice/settings.ts);
// the pilot is pinned in tests/unit/voice-result-contract.test.ts and tests/integration/voice-result-contract.test.ts.
vi.mock("@/lib/voice/settings", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/voice/settings")>()), RESULT_CONTRACT_PILOT: false }));

const input = JSON.parse(readFileSync(path.join(__dirname, "../fixtures/voice-classic/input.json"), "utf8"));

/** Lines added and removed going from `a` to `b` (as multisets), and `b` without its added lines in order. */
function lineDiff(a: string, b: string) {
  const left = a.split("\n");
  const right = b.split("\n");
  const removed = left.filter((l) => !right.includes(l));
  const added = right.filter((l) => !left.includes(l));
  return { removed, added, commonA: left.filter((l) => right.includes(l)), commonB: right.filter((l) => left.includes(l)) };
}

/** Texts of Current's that guarded must not carry (T2: tools first, speak once; T3: language notes). */
const LEFT_OUT = [
  "One answer per buyer turn",
  "make the tool calls you need first, then speak once",
  "Never speak between tool calls",
  "prepare the quote in the same turn",
  "the buyer now speaks",
  "Speak Hebrew from now on",
  "the language you are speaking with the buyer.",
  "never \"point\"",
  "Walk the buyer through it",
  "lines_for_call",
];

describe("Classic + guards: the recording rule on the free notice's test calls", () => {
  it("recordingAskedOnly marks the answer \"only if the buyer asks about the recording\"; without it (buyer calls) unchanged", () => {
    const c = input.cases[0];
    const classic = classicInstructions({ ...c, expectedLanguages: expectedCallLanguages(c.language, c.seller.languages) });
    const buyer = guardedInstructions(classic, { recorded: true });
    const test = guardedInstructions(classic, { recorded: true, recordingAskedOnly: true });
    expect(buyer).toContain(`\n${recordedCallRule()}\n\n### Deal-state fields\n`);
    expect(buyer).not.toContain(RECORDING_ASKED_ONLY);
    expect(test).toContain(`\n${recordedCallRule({ askedOnly: true })}\n\n### Deal-state fields\n`);
    expect(RECORDING_ASKED_ONLY).toMatch(/^Only if the buyer asks about the recording/);
    // The marked rule keeps the buyer rule's sentences (the lean prompt's kept line and must-hold markers).
    const marked = recordedCallRule({ askedOnly: true });
    expect(marked.startsWith("- If the buyer asks whether this call is recorded, say:")).toBe(true);
    expect(marked).toContain(`${RECORDING_ASKED_REPLY.he}"). ${RECORDING_ASKED_ONLY} If they object`);
    expect(marked.replace(` ${RECORDING_ASKED_ONLY}`, "")).toBe(recordedCallRule());
    expect(guardedAddedLines({ recorded: true, recordingAskedOnly: true }).at(-1)).toBe(marked);
  });
});

describe("Classic + guards: tool results are never quoted (test calls)", () => {
  it("toolResults puts the line right after tools-before-words, in the test call's text too; without it (buyer calls) byte for byte as before", () => {
    const c = input.cases[0];
    const classic = classicInstructions({ ...c, expectedLanguages: expectedCallLanguages(c.language, c.seller.languages) });
    const buyer = guardedInstructions(classic, { recorded: true });
    expect(buyer).not.toContain(TOOL_RESULTS_LINE);
    const test = guardedInstructions(classic, { recorded: true, toolResults: true });
    expect(test).toBe(withToolResultsLine(buyer));
    expect(test).toContain(`\n${TOOLS_FIRST_LINE}\n${TOOL_RESULTS_LINE}\n`);
    expect(test.split(TOOL_RESULTS_LINE)).toHaveLength(2);
    // Call wiring v2 (the test call's whole text): still right after tools-before-words.
    const v2 = guardedInstructions(classic, { recorded: true, quoteFlow: true, toolResults: true });
    expect(v2).toContain(`\n${TOOLS_FIRST_LINE}\n${TOOL_RESULTS_LINE}\n`);
    expect(guardedInstructions(classic, { recorded: true, quoteFlow: true })).not.toContain(TOOL_RESULTS_LINE);
    // The owner's wording, and the prepared words still said as written.
    expect(TOOL_RESULTS_LINE).toContain("Tool results return the information you asked for. Never quote a tool result or its message into the conversation; use it to build your own answer.");
    expect(TOOL_RESULTS_LINE).toContain("say_this");
  });
});

describe("Classic + guards: instructions", () => {
  for (const c of input.cases) {
    for (const [recorded, fillers] of [[false, true], [true, true], [false, false], [true, false]] as const) {
      it(`${c.id}${recorded ? " (recorded)" : ""}${fillers ? "" : " (fillers off)"}: Classic's instructions plus exactly the listed lines`, () => {
        const expectedLanguages = expectedCallLanguages(c.language, c.seller.languages);
        const classic = classicInstructions({ ...c, voiceSettings: { ...c.voiceSettings, fillers }, expectedLanguages });
        const guarded = guardedInstructions(classic, { recorded });
        const d = lineDiff(classic, guarded);
        // Removed: Classic's filler line (fillers on) and hand-off line. Added: exactly the guarded lines.
        expect(d.removed).toEqual(guardedRemovedLines({ fillers }));
        expect(d.removed).toEqual([...(fillers ? [CLASSIC_FILLER_LINE] : []), CLASSIC_HANDOFF_LINE]);
        expect(d.added).toEqual(guardedAddedLines({ recorded, fillers }));
        expect(d.added).toEqual([
          READ_AS_GIVEN_LINE, NO_INTERNALS_LINE, TOOLS_FIRST_LINE, ...(fillers ? [CLASSIC_NO_ANNOUNCE_LINE] : []), ...currentHandoffLines(), currentOrderFormStatusLine(),
          ...(recorded ? [recordedCallRule()] : []),
        ]);
        // The fillers setting makes no difference to guarded: never a filler before a tool.
        expect(guarded).not.toContain(CLASSIC_FILLER_LINE);
        expect(guarded).not.toMatch(/say a short filler/i);
        const other = classicInstructions({ ...c, voiceSettings: { ...c.voiceSettings, fillers: !fillers }, expectedLanguages });
        expect(guardedInstructions(other, { recorded })).toBe(guarded);
        // Everything else is Classic's, in Classic's order.
        expect(d.commonB).toEqual(d.commonA);
        // Placement: hand-off where Classic's was; read-as-given after the price line; order_form_status before the note
        // line; the recording rule last in the voice block, right before the deal-state fields (as Current).
        const lines = guarded.split("\n");
        const at = (l: string) => lines.indexOf(l);
        const classicLines = classic.split("\n");
        // +3: the read-as-given, no-internals and tools-before-words lines above it
        expect(at(currentHandoffLines()[0])).toBe(classicLines.indexOf(CLASSIC_HANDOFF_LINE) + 3);
        expect(at(READ_AS_GIVEN_LINE)).toBe(at(CLASSIC_PRICES_LINE) + 1);
        expect(at(NO_INTERNALS_LINE)).toBe(at(CLASSIC_PRICES_LINE) + 2);
        // Tools before words: early in the voice block, where Classic's line about checks is, then "Do not announce".
        expect(lines[at(TOOLS_FIRST_LINE) + 1]).toBe(CLASSIC_NO_ANNOUNCE_LINE);
        // +2: the read-as-given and no-internals lines above it.
        expect(at(TOOLS_FIRST_LINE)).toBe(classicLines.findIndex((l) => l === CLASSIC_FILLER_LINE || l === CLASSIC_NO_ANNOUNCE_LINE) + 2);
        expect(at(TOOLS_FIRST_LINE)).toBeLessThan(at(currentHandoffLines()[0]));
        expect(at(TOOLS_FIRST_LINE) - at("### On a voice call (always)")).toBeLessThanOrEqual(8);
        expect(lines[at(currentOrderFormStatusLine()) + 1].startsWith(CLASSIC_FORM_NOTE_LINE_START)).toBe(true);
        if (recorded) {
          expect(guarded).toContain(`\n${recordedCallRule()}\n\n### Deal-state fields\n`);
          // Current places it the same way.
          const current = currentInstructions({ ...c, expectedLanguages, recorded: true });
          expect(current).toContain(`\n${recordedCallRule()}\n\n### Deal-state fields\n`);
        } else {
          expect(guarded).not.toMatch(/recorded/i);
        }
        // Current's wording, verbatim.
        for (const l of [...currentHandoffLines(), currentOrderFormStatusLine()]) expect(currentBlock({ fillers: true }).split("\n")).toContain(l);
        expect(currentHandoffLines()[0]).toMatch(/^- If the buyer is upset, complains or insists on a person: stop selling and first offer it/);
        expect(currentHandoffLines()[1]).toMatch(/^- After hand_off_to_human: .*The call goes on until the buyer says goodbye\.$/);
        // Not in guarded: Current's later texts (T2, T3) and Classic's "the call ends there".
        for (const s of LEFT_OUT) expect(guarded).not.toContain(s);
        expect(guarded).not.toContain("say goodbye: the call ends there");
      });
    }
  }

  it("instruction sizes (chars) for the new-call case: Current / Classic / guarded", () => {
    const c = input.cases.find((x: { id: string }) => x.id === "new-call");
    const expectedLanguages = expectedCallLanguages(c.language, c.seller.languages);
    const current = currentInstructions({ ...c, expectedLanguages, recorded: true }).length;
    const classic = classicInstructions({ ...c, expectedLanguages }).length;
    const guarded = guardedInstructions(classicInstructions({ ...c, expectedLanguages }), { recorded: true }).length;
    // Each added line and its line break, less the replaced hand-off line and its line break.
    const added = guardedAddedLines({ recorded: true, fillers: true }).join("\n").length - guardedRemovedLines({ fillers: true }).join("\n").length;
    expect(guarded - classic).toBe(added);
    expect(guarded).toBeLessThan(current);
    console.info(`instructions chars (new call, recorded): current=${current} classic=${classic} guarded=${guarded}`);
  });

  it("the filler and \"Do not announce\" lines are Classic's, verbatim", () => {
    expect(classicBlock({ fillers: true }).split("\n")).toContain(CLASSIC_FILLER_LINE);
    expect(classicBlock({ fillers: false }).split("\n")).toContain(CLASSIC_NO_ANNOUNCE_LINE);
  });

  it("tools: Classic's, plus order_form_status (Current's definition)", () => {
    for (const family of ["gemini", "openai"] as const) {
      const g = guardedTools(family);
      expect(g.slice(0, -1)).toEqual(classicTools(family));
      expect(g.at(-1)).toEqual(currentTools(family).find((t) => t.name === "order_form_status"));
    }
  });
});
