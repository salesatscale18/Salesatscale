/**
 * The analysis stage that proposes practice buyers (lib/practice/buyers-stage.ts), pure: the owner-approved
 * instruction, the stage data's fixed key order (no prices), the strict tool (no union-typed parameter), the checks on
 * the model's output (counts, keys, enums, lengths, evidence against the corpus, the privacy check) and the mapping
 * to a company buyer. No model is called.
 */
import { describe, expect, it } from "vitest";
import type { Playbook } from "@/db/schema";
import { PLAY_KEYS } from "@/db/schema";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { unionTypedParams } from "@/lib/agent/schema-limits";
import { corpusIndex } from "@/lib/pipeline/service";
import { buildPipelineParams } from "@/lib/pipeline/llm";
import { PIPELINE_TOOLS } from "@/lib/pipeline/prompts/system";
import {
  BUYERS_INSTRUCTION, BUYERS_PROMPT_VERSION, BUYERS_TOOL, BUYERS_TOOL_DEF, buyersInstruction, buyersStageData, namesIn, parseProposedBuyers, PROPOSED_LIMITS,
  speakerNames, toPracticeBuyer, toPracticeBuyers,
} from "@/lib/practice/buyers-stage";
import { COMPANY_LOOK_KEYS } from "@/lib/practice/buyer-look";
import { buildCompanyPersona } from "@/lib/practice/personas";
import { buyerSystemPrompt } from "@/lib/practice/prompts";

const CALL = "11111111-1111-4111-8111-111111111111";
const DOC = "22222222-2222-4222-8222-222222222222";
const index = corpusIndex([
  {
    id: CALL, kind: "call", title: "Call", language: "en", sections: [
      { position: 0, locator: "00:00", heading: "Rep", text: "Hi Marta, this is Ben." },
      { position: 1, locator: "00:50", heading: "Buyer", text: "About one in nine appointments was a no-show, more on Monday mornings." },
      { position: 2, locator: "00:59", heading: "Jordan", text: "It is too expensive for a salon my size." },
    ],
  },
  { id: DOC, kind: "file", title: "Sheet", language: "en", sections: [{ position: 0, locator: "Text reminders", heading: "Text reminders", text: "No-shows fall by about half within two months." }] },
]);

const playbook: Playbook = {
  ...defaultPlaybook("Clearline", 1000),
  fields: [
    { key: "locations", label: "Number of locations", stage: "before_quote", hint: "Whole number" },
    { key: "booking_today", label: "How they book today", stage: "optional" },
    { key: "company_name", label: "Company name", stage: "before_order_form" },
  ],
  objections: [{ objection: "Too expensive.", answer: "Ask why." }, { objection: " ", answer: "dropped" }],
};

const ev = (quote = "one in nine appointments was a no-show", locator = "00:50", source = CALL) => [{ source_id: source, locator, quote }];
const buyer = (over: Record<string, unknown> = {}) => ({
  who: "You run a physiotherapy practice with two clinics. You decide with the owner.",
  situation: "Patients book by phone; you looked because of no-shows.",
  answers: [{ key: "locations", answer: "2" }, { key: "company_name", answer: "x" }, { key: "nope", answer: "y" }],
  attitude: "Open and quick; answers fully.",
  concern: { says: "You worry about moving existing bookings.", behind: "Fear of chaos at the desk.", settles: "We import them for you.", when: "" },
  good_outcome: "order", difficulty: "easy", plays: ["need", "value", "need", "dance"], heard_in: 1.4,
  title: "Worried about the switch", description: "Explain the import; close.",
  evidence: ev(),
  ...over,
});
const ctx = { fieldKeys: ["locations", "booking_today"], playKeys: [...PLAY_KEYS], sources: index, names: ["Marta", "Studio Nine"] };

describe("the instruction and the data", () => {
  it("is the owner's text, exactly, with the data after it in a fixed key order and no prices", () => {
    expect(BUYERS_PROMPT_VERSION).toBe("buyers-v1");
    expect(BUYERS_INSTRUCTION.split("\n")[0]).toBe("Task: propose practice buyers for the seller's sales team from the corpus above. Call propose_buyers once.");
    expect(BUYERS_INSTRUCTION.split("\n").at(-1)).toBe("- Evidence must cite the source the words come from: the quote is copied from the section whose source id and locator you give.");
    expect(BUYERS_INSTRUCTION.split("\n")).toHaveLength(18);
    expect(BUYERS_INSTRUCTION).toContain(BUYERS_TOOL);
    const data = buyersStageData({
      facts: [{ topic: " Setup ", statement: "Live in a week.", status: "approved" }],
      playbook,
      catalog: [
        { name: "CL-BOOK", plainName: "online booking", valueLine: "Book any time.", active: true },
        { name: "Old item", plainName: null, valueLine: null, active: false },
      ],
      existingBuyers: [{ title: "Says it is too expensive", who: "You run a salon." }],
    });
    const text = buyersInstruction(data);
    expect(text.startsWith(`${BUYERS_INSTRUCTION}\n\n<data>\n{"facts":[`)).toBe(true);
    expect(text.endsWith("}\n</data>")).toBe(true);
    const json = JSON.parse(text.slice(text.indexOf("<data>\n") + 7, text.lastIndexOf("\n</data>")));
    expect(Object.keys(json)).toEqual(["facts", "playbook", "catalog", "existing_buyers"]);
    expect(Object.keys(json.playbook)).toEqual(["questions", "objections", "plays"]);
    expect(json.facts).toEqual([{ topic: "Setup", statement: "Live in a week.", status: "approved" }]);
    expect(json.playbook.questions).toEqual([{ key: "locations", label: "Number of locations", hint: "Whole number" }, { key: "booking_today", label: "How they book today", hint: "" }]);
    expect(json.playbook.objections).toEqual([{ objection: "Too expensive.", answer: "Ask why." }]);
    expect(json.playbook.plays.map((p: { key: string }) => p.key)).toEqual([...PLAY_KEYS]);
    expect(Object.keys(json.playbook.plays[0])).toEqual(["key", "title", "when"]);
    expect(json.catalog).toEqual([{ name: "online booking", value_line: "Book any time." }]);
    expect(json.existing_buyers).toEqual([{ title: "Says it is too expensive", who: "You run a salon." }]);
    expect(buyersInstruction(data)).toBe(text);
  });

  it("the tool: strict, every property required, no union-typed parameter; sent beside the pipeline's tools", () => {
    expect(BUYERS_TOOL_DEF).toMatchObject({ name: "propose_buyers", strict: true });
    expect(unionTypedParams([BUYERS_TOOL_DEF as never])).toEqual([]);
    const item = (BUYERS_TOOL_DEF.input_schema as { properties: { buyers: { items: { properties: Record<string, unknown>; required: string[] } } } }).properties.buyers.items;
    expect(Object.keys(item.properties)).toEqual(["who", "situation", "answers", "attitude", "concern", "good_outcome", "difficulty", "plays", "heard_in", "title", "description", "evidence"]);
    expect(item.required).toEqual(Object.keys(item.properties));
    const body = buildPipelineParams({ model: "m", effort: "medium", corpus: "<corpus/>", cacheCorpus: true, instruction: "i", maxTokens: 10, fallbacks: false, tools: [...PIPELINE_TOOLS, BUYERS_TOOL_DEF] });
    expect(body.tools?.map((t) => (t as { name: string }).name)).toEqual(["record_facts", "record_playbook", "propose_buyers"]);
    // Stages 1 and 2 still send exactly the pipeline's tools.
    expect(buildPipelineParams({ model: "m", effort: "medium", corpus: "c", cacheCorpus: false, instruction: "i", maxTokens: 10, fallbacks: false }).tools).toBe(PIPELINE_TOOLS);
  });
});

describe("parseProposedBuyers", () => {
  it("keeps valid buyers: answers to playbook keys only, plays known and deduplicated, a full concern, counted evidence", () => {
    const r = parseProposedBuyers({ buyers: [buyer(), buyer({ title: "Second", difficulty: "hard", concern: { says: "", behind: "", settles: "", when: "" }, evidence: ev("too expensive for a salon my size", "00:59") })] }, ctx);
    expect(r.ok).toBe(true);
    expect(r.buyers).toHaveLength(2);
    expect(r.buyers[0]).toEqual({
      who: "You run a physiotherapy practice with two clinics. You decide with the owner.", situation: "Patients book by phone; you looked because of no-shows.",
      answers: { locations: "2" }, attitude: "Open and quick; answers fully.",
      concern: { surface: "You worry about moving existing bookings", when: "Raise it when it comes up naturally", hidden: "Fear of chaos at the desk", settles: "We import them for you" },
      goodOutcome: "order", difficulty: "easy", plays: ["need", "value"], heardIn: 1, title: "Worried about the switch", description: "Explain the import; close.",
      evidence: [{ sourceId: CALL, locator: "00:50", quote: "one in nine appointments was a no-show" }],
    });
    expect(r.buyers[1].concern).toBeNull();
    expect(r.notes).toEqual(expect.arrayContaining(["4 answer(s) to keys that are not playbook questions were left out.", "2 unknown play key(s) were left out.", "Only 2 buyers passed the checks (4 to 6 asked for)."]));
  });

  it("drops what fails a check, with the reason", () => {
    const r = parseProposedBuyers({
      buyers: [
        buyer({ title: "A" }),
        buyer({ title: "B", who: "" }),
        buyer({ title: "C", difficulty: "extreme" }),
        buyer({ title: "D", good_outcome: "win" }),
        buyer({ title: "E", concern: { says: "Too dear", behind: "", settles: "", when: "" } }),
        buyer({ title: "F", evidence: ev("words that are nowhere") }),
        buyer({ title: "G", evidence: [{ source_id: "33333333-3333-4333-8333-333333333333", locator: "x", quote: "one in nine" }] }),
        buyer({ title: "H", situation: "Marta's practice books by phone." }),
        buyer({ title: "I", who: "You own STUDIO NINE, a salon." }),
        buyer({ title: "a" }),
        buyer({ title: "K" }),
      ],
    }, ctx);
    expect(r.ok).toBe(true);
    expect(r.buyers.map((b) => b.title)).toEqual(["A", "K"]);
    expect(r.dropped).toEqual([
      { index: 1, title: "B", reason: "missing who" },
      { index: 2, title: "C", reason: "difficulty is not easy, medium or hard" },
      { index: 3, title: "D", reason: "good_outcome is not order, meeting or follow_up" },
      { index: 4, title: "E", reason: "concern without what is behind it or what settles it" },
      { index: 5, title: "F", reason: "no evidence found in the corpus" },
      { index: 6, title: "G", reason: "no evidence found in the corpus" },
      { index: 7, title: "H", reason: "names someone from the corpus (Marta)" },
      { index: 8, title: "I", reason: "names someone from the corpus (Studio Nine)" },
      { index: 9, title: "a", reason: "same title as an earlier buyer" },
    ]);
    expect(r.evidenceCheck.notFound).toBe(1);
  });

  it("cuts above 6, fails below 2, bounds every text", () => {
    const many = parseProposedBuyers({ buyers: Array.from({ length: 8 }, (_, i) => buyer({ title: `T${i}` })) }, ctx);
    expect(many.ok).toBe(true);
    expect(many.buyers.map((b) => b.title)).toEqual(["T0", "T1", "T2", "T3", "T4", "T5"]);
    expect(many.notes).toContain("8 buyers passed the checks; the first 6 are kept.");
    const one = parseProposedBuyers({ buyers: [buyer(), buyer({ title: "x", who: "" })] }, ctx);
    expect(one).toMatchObject({ ok: false, error: "Only 1 of 2 proposed buyers passed the checks (at least 2 needed)." });
    expect(parseProposedBuyers(null, ctx)).toMatchObject({ ok: false, buyers: [] });
    expect(parseProposedBuyers({ buyers: "nope" }, ctx).ok).toBe(false);
    const long = parseProposedBuyers({ buyers: [buyer({ who: `${"word ".repeat(300)}end`, title: "t".repeat(200), answers: [{ key: "locations", answer: "z".repeat(400) }] }), buyer({ title: "two" })] }, ctx);
    const b = long.buyers[0];
    expect(b.who.length).toBeLessThanOrEqual(PROPOSED_LIMITS.who);
    expect(b.who.endsWith("…")).toBe(true);
    expect(b.title.length).toBeLessThanOrEqual(PROPOSED_LIMITS.title);
    expect(b.answers.locations.length).toBeLessThanOrEqual(PROPOSED_LIMITS.answer);
  });
});

describe("the privacy check", () => {
  it("whole words, any case, any script; role words and short names are not checked", () => {
    expect(namesIn("Marta runs it; marta again", ["Marta", "Art", "Rep", "Al"])).toEqual(["Marta"]);
    expect(namesIn("Martha runs it", ["Marta"])).toEqual([]);
    expect(namesIn("The buyer is a rep at Kessler Auto.", ["Kessler Auto", "Buyer", "rep"])).toEqual(["Kessler Auto"]);
    expect(namesIn("דנה מנהלת", ["דנה"])).toEqual(["דנה"]);
    // Regex characters in a name are plain text.
    expect(namesIn("I met Dr. Lee", ["Dr. Lee"])).toEqual(["Dr. Lee"]);
    expect(namesIn("I met Drx Lee", ["Dr. Lee"])).toEqual([]);
  });

  it("the calls' speaker names come from their section headings", () => {
    expect(speakerNames(index)).toEqual(["Jordan"]);
  });
});

describe("to a company buyer", () => {
  const parsed = parseProposedBuyers({ buyers: [buyer(), buyer({ title: "Second" })] }, ctx);

  it("maps a checked proposal to a practice_buyers row (origin analysis, evidence without flags)", () => {
    const row = toPracticeBuyer(parsed.buyers[0], { name: "Lena", look: "sky_short" });
    expect(row).toEqual({
      name: "Lena", look: "sky_short", title: "Worried about the switch", description: "Explain the import; close.", difficulty: "easy",
      sheet: {
        who: parsed.buyers[0].who, situation: parsed.buyers[0].situation, answers: { locations: "2" }, attitude: parsed.buyers[0].attitude,
        concern: parsed.buyers[0].concern, practicalQuestion: null, goodOutcome: "order", plays: ["need", "value"],
      },
      origin: "analysis", evidence: [{ sourceId: CALL, locator: "00:50", quote: "one in nine appointments was a no-show" }], status: "active", language: null,
    });
  });

  it("names and faces from the pool, deterministic by seed; the row builds a buyer prompt with the answers", () => {
    const a = toPracticeBuyers(parsed.buyers, { seed: "s" });
    expect(toPracticeBuyers(parsed.buyers, { seed: "s" })).toEqual(a);
    expect(a[0].name).not.toBe(a[1].name);
    for (const r of a) expect(COMPANY_LOOK_KEYS).toContain(r.look);
    const persona = buildCompanyPersona({ id: "p1", ...a[0], description: a[0].description ?? "" }, { account: { tradeName: "Clearline" }, playbook, catalog: [], language: "en" });
    const prompt = buyerSystemPrompt(persona);
    expect(prompt).toContain(`Your name is ${a[0].name}. You run a physiotherapy practice`);
    expect(prompt).toContain("- Number of locations: 2\n");
    expect(prompt).toContain("- How they book today: not written down;");
  });
});
