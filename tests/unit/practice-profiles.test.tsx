/**
 * Simulation room P2, pure parts (docs/practice-design.md, sections 4, 5 and 7): a session's profile snapshot built
 * from a company profile, the goal limited by the playbook, the objection notes (a note replaces what is behind an
 * entry, a switched-off entry leaves the catalogue, never every entry), smart autopilot over profiles (weights and
 * determinism), the start form's profile choice, "Practise again", the form validation, "Your
 * practice"'s "By customer" rows. No model call, no database.
 */
import { describe, expect, it } from "vitest";
import type { Playbook } from "@/db/schema";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { applyObjectionNotes, COMPANY_BEHIND_FALLBACK, companyKey, NOTE_BEHIND_MAX, objectionCatalogue, OBJECTION_SHEETS, type ObjectionNote } from "@/lib/practice/objections";
import {
  buildRecipe, catalogueKeys, companyProfileSnapshot, GENERIC_PROFILE_ID, parseRecipeChoice, type CompanyProfileInput, type RecipeChoice,
} from "@/lib/practice/recipe";
import { historyOf, profileWeights, type HistoryItem } from "@/lib/practice/autopilot";
import { autopilotPreview, customerRows } from "@/lib/practice/progress";
import { READINESS_LINES, recipePrompt, recipeSheetText } from "@/lib/practice/recipe-prompts";
import { catalogueRows, parseObjectionNote, parseProfileInput, profileFitsLanguage, PROFILE_LIMITS } from "@/lib/practice/profiles";
import { againChoice } from "@/lib/practice/service";
import { sellerMaterial } from "@/lib/practice/personas";

const playbook: Playbook = {
  ...defaultPlaybook("Acme", 500),
  fields: [
    { key: "team_size", label: "Team size", stage: "before_quote", hint: "Whole number" },
    { key: "today", label: "How they do it today", stage: "optional" },
    { key: "company_id", label: "Company ID", stage: "before_order_form" },
  ],
  objections: [
    { objection: "It is too expensive for a team our size.", answer: "Tie the price to the time it saves." },
    { objection: "We are fine as we are", answer: "Ask what would make it better." },
  ],
  opener: { topics: [{ en: "a shared planning board", he: "לוח תכנון משותף" }], defaultTopic: 0 },
  outcomes: { orderForm: false, bankTransfer: false, meeting: true },
};
const catalog = [{ name: "SEAT-M", plainName: "monthly user seat", valueLine: "Everyone sees the same plan on their phone.", description: null, active: true }];
const account = { tradeName: "Acme", tradeNameLocal: { he: "אקמי" } };
const SID = "22222222-2222-4222-8222-222222222222";

const clinic: CompanyProfileInput = {
  id: "aaaaaaaa-0000-4000-8000-000000000001", title: "Small clinic, owner decides",
  who: "You run a two-room physiotherapy clinic.  You decide alone.", situation: "Bookings live in a paper diary.",
  answers: { team_size: "4", gone: "a question the playbook no longer asks" }, readiness: "ready", goodOutcome: "order", origin: "manual",
};
const agency: CompanyProfileInput = {
  id: "aaaaaaaa-0000-4000-8000-000000000002", title: "Agency, partners decide", who: "You are one of three partners of a design agency.",
  situation: "", answers: {}, readiness: "cold", goodOutcome: "follow_up", origin: "manual",
};
const recipe = (choice: RecipeChoice, o: { sessionId?: string; profiles?: CompanyProfileInput[]; notes?: Map<string, ObjectionNote>; history?: HistoryItem[]; pb?: Playbook } = {}) =>
  buildRecipe({
    account, playbook: o.pb ?? playbook, catalog, language: "en", sessionId: o.sessionId ?? SID, choice, history: o.history ?? [],
    profiles: o.profiles ?? [clinic, agency], notes: o.notes ?? null,
  });
const h = (over: Partial<HistoryItem>): HistoryItem => ({ version: 2, character: null, profile: "generic", objections: [], must: null, overall: 70, ...over });
const notes = (...n: ObjectionNote[]) => new Map(n.map((x) => [x.key, x]));

describe("a session's profile from a company profile", () => {
  it("who, situation, the answers as labelled facts (a missing answer keeps null), readiness and good outcome", () => {
    const facts = sellerMaterial({ account, playbook, catalog, language: "en" }).facts;
    const snap = companyProfileSnapshot(clinic, facts);
    expect(snap).toEqual({
      id: clinic.id, title: "Small clinic, owner decides", who: "You run a two-room physiotherapy clinic. You decide alone.", situation: "Bookings live in a paper diary.",
      facts: [
        { key: "team_size", label: "Team size", value: "4", hint: "Whole number" },
        { key: "today", label: "How they do it today", value: null },
      ],
      readiness: "ready", goodOutcome: "order", origin: "manual",
    });
    // An empty situation: the prompt's default line.
    expect(companyProfileSnapshot(agency, facts).situation).toBeNull();
  });

  it("the prompt: the profile's who and situation, its answer, the fallback line, its readiness and the goal limited by the playbook", () => {
    const r = recipe({ profile: clinic.id, character: "daniel", difficulty: "medium" });
    expect(r.profile.id).toBe(clinic.id);
    // order, but the playbook has no order form: a meeting.
    expect(r.goal).toBe("meeting");
    const p = recipePrompt(r);
    expect(p).toContain("Your name is Daniel. You are a man. You run a two-room physiotherapy clinic. You decide alone. Bookings live in a paper diary.");
    expect(p).toContain("- Team size: 4\n");
    expect(p).toContain("- How they do it today: not written down; decide on a plausible answer for your business the first time it comes up, and keep to it");
    expect(p).not.toContain("a question the playbook no longer asks");
    expect(p).toContain(`Where you stand on buying\n${READINESS_LINES.ready}\nThe best realistic result of this conversation: you agree to a meeting with their team.`);
    const cold = recipePrompt(recipe({ profile: agency.id, character: "daniel" }));
    expect(cold).toContain("You are one of three partners of a design agency. You left your details with Acme about a shared planning board, and they are now contacting you.");
    expect(cold).toContain(READINESS_LINES.cold);
    expect(cold).toContain("you agree to a specific time to talk again; you will not buy in this conversation");
    // The judge's sheet has the customer.
    expect(recipeSheetText(r)).toContain("Customer: Small clinic, owner decides. You run a two-room physiotherapy clinic. You decide alone. Bookings live in a paper diary.");
  });

  it("the gender comes from the character, whatever the customer: the same lines as with the generic profile, chat and call, English and Hebrew", () => {
    for (const language of ["en", "he"] as const) {
      for (const character of ["maya", "omar"] as const) {
        const withProfile = buildRecipe({ account, playbook, catalog, language, sessionId: SID, choice: { character, profile: clinic.id }, history: [], profiles: [clinic] });
        const generic = buildRecipe({ account, playbook, catalog, language, sessionId: SID, choice: { character, profile: GENERIC_PROFILE_ID }, history: [], profiles: [clinic] });
        expect(withProfile.profile.id).toBe(clinic.id);
        expect(withProfile.character).toEqual(generic.character);
        const gender = character === "maya" ? "woman" : "man";
        expect(withProfile.character.gender).toBe(gender);
        for (const ch of ["chat", "call"] as const) {
          const p = recipePrompt(withProfile, ch);
          expect(p).toContain(`Your name is ${character === "maya" ? "Maya" : "Omar"}. You are a ${gender}. You run a two-room physiotherapy clinic.`);
          const bullet = `- Refer to yourself in the ${gender === "woman" ? "feminine" : "masculine"} form.\n`;
          if (language === "he") expect(p).toContain(bullet);
          else expect(p).not.toContain("Refer to yourself");
          // The gender lines are those of the generic profile's prompt.
          expect(p.includes(bullet)).toBe(recipePrompt(generic, ch).includes(bullet));
        }
        expect(recipeSheetText(withProfile)).toContain(`Buyer: ${character === "maya" ? "Maya" : "Omar"}, a ${gender} (`);
      }
    }
  });

  it("easy with a ready company profile on Autopilot: no objection (now reachable)", () => {
    expect(recipe({ profile: clinic.id, difficulty: "easy" }).objections).toEqual({ mode: "none", max: 0, pool: [] });
    expect(recipe({ profile: clinic.id, difficulty: "easy", objections: { mode: "pick", keys: ["play:proof"] } }).objections.mode).toBe("focus");
  });

  it("a profile the session cannot use (not among the ones passed: archived, another language, unknown) is Autopilot; the generic one always works", () => {
    const unknown = recipe({ profile: "aaaaaaaa-0000-4000-8000-00000000ffff" });
    expect([clinic.id, agency.id, GENERIC_PROFILE_ID]).toContain(unknown.profile.id);
    expect(recipe({ profile: GENERIC_PROFILE_ID }).profile.origin).toBe("generic");
    expect(recipe({ profile: clinic.id }, { profiles: [] }).profile.id).toBe(GENERIC_PROFILE_ID);
  });

  it("language: a profile for one language is offered only for that language", () => {
    expect(profileFitsLanguage({ status: "active", language: null }, "he")).toBe(true);
    expect(profileFitsLanguage({ status: "active", language: "he" }, "he")).toBe(true);
    expect(profileFitsLanguage({ status: "active", language: "he" }, "en")).toBe(false);
    expect(profileFitsLanguage({ status: "archived", language: null }, "en")).toBe(false);
  });
});

describe("smart autopilot over profiles", () => {
  it("weights: company profiles 3 / 2 / 1 and ×0.3 when recent; the generic one weight 1 beside company profiles, else the usual weights", () => {
    const profiles = [{ id: clinic.id, generic: false }, { id: agency.id, generic: false }, { id: GENERIC_PROFILE_ID, generic: true }];
    expect(profileWeights(profiles, [])).toEqual([{ value: clinic.id, weight: 3 }, { value: agency.id, weight: 3 }, { value: GENERIC_PROFILE_ID, weight: 1 }]);
    const history = [h({ profile: clinic.id, overall: 40 }), h({ profile: "generic" }), h({ profile: agency.id, overall: 90 })];
    const w = profileWeights(profiles, history);
    expect(w[0].weight).toBeCloseTo(0.6); // weak (2) and recent
    expect(w[1].weight).toBe(1); // practised, fine, not recent
    expect(w[2].weight).toBe(1);
    // No company profiles: the generic one alone, with the usual weights (P1).
    expect(profileWeights([{ id: GENERIC_PROFILE_ID, generic: true }], [])).toEqual([{ value: GENERIC_PROFILE_ID, weight: 3 }]);
  });

  it("deterministic by the session id, and the pick never shifts the later picks (the draw happens even when chosen)", () => {
    const a = recipe({}, { sessionId: "seed-1" });
    expect(recipe({}, { sessionId: "seed-1" })).toEqual(a);
    const seen = new Set(Array.from({ length: 40 }, (_, i) => recipe({}, { sessionId: `seed-${i}` }).profile.id));
    expect(seen).toEqual(new Set([clinic.id, agency.id, GENERIC_PROFILE_ID]));
    // Choosing the profile keeps the character and the must-raise objection of the same seed.
    const chosen = recipe({ profile: agency.id }, { sessionId: "seed-1" });
    expect(chosen.character).toEqual(a.character);
    expect(chosen.objections.pool[0].key).toBe(a.objections.pool[0].key);
  });

  it("without company profiles a recipe is exactly P1's", () => {
    const p1 = buildRecipe({ account, playbook, catalog, language: "en", sessionId: SID, choice: {}, history: [] });
    expect(recipe({}, { profiles: [] })).toEqual(p1);
    expect(p1.profile.id).toBe(GENERIC_PROFILE_ID);
  });

  it("history counts sessions per profile; By customer lists the practised company profiles, then the generic one, only when there are company profiles", () => {
    const rows = [
      { status: "scored", persona: { ...recipe({ profile: clinic.id }), v: 2 }, scorecard: { overall: 80, objections: [], v: 2 } },
      { status: "scored", persona: recipe({ profile: GENERIC_PROFILE_ID }), scorecard: { overall: 40, objections: [], v: 2 } },
    ] as unknown as Parameters<typeof historyOf>[0];
    const history = historyOf(rows);
    expect(history.map((x) => x.profile)).toEqual([clinic.id, GENERIC_PROFILE_ID]);
    expect(customerRows(history, [])).toEqual([]);
    // The agency has no scored session: left out; the generic one always closes the list.
    expect(customerRows(history, [{ id: clinic.id, title: clinic.title }, { id: agency.id, title: agency.title }])).toEqual([
      { id: clinic.id, title: clinic.title, generic: false, sessions: 1, average: 80 },
      { id: GENERIC_PROFILE_ID, title: "A small business, the owner decides", generic: true, sessions: 1, average: 40 },
    ]);
    expect(customerRows([], [{ id: agency.id, title: agency.title }])).toEqual([
      { id: GENERIC_PROFILE_ID, title: "A small business, the owner decides", generic: true, sessions: 0, average: null },
    ]);
  });
});

describe("What Autopilot picks next names the customer (Your practice)", () => {
  const input = { account, playbook, catalog: null, language: "en", profiles: [clinic, agency] };
  const seeds = Array.from({ length: 40 }, (_, i) => `preview:u:${i}`);

  it("the customer is the real picker's, with its reason; the generic one beside company profiles says so", () => {
    const picked = new Set<string>();
    for (const seed of seeds) {
      const p = autopilotPreview([], input, seed);
      const real = buildRecipe({ ...input, sessionId: seed, choice: {}, history: [] });
      expect(p.profile.id, seed).toBe(real.profile.id);
      expect(p.profile.title).toBe(real.profile.title);
      expect(p.profile.why.key).toBe(p.profile.generic ? "generic" : "never");
      picked.add(p.profile.id);
    }
    // Over these fixed seeds both company profiles and the generic one come up (weights 3, 3 and 1).
    expect([...picked].sort()).toEqual([clinic.id, agency.id, GENERIC_PROFILE_ID].sort());
    // Practised (not in the last two sessions) with an average under 60: weak; else again.
    for (const [overall, why] of [[40, "weak"], [80, "again"]] as const) {
      const history = [h({}), h({}), h({ profile: clinic.id, overall })];
      const seed = seeds.find((x) => autopilotPreview(history, input, x).profile.id === clinic.id);
      expect(seed, why).toBeDefined();
      expect(autopilotPreview(history, input, seed!).profile.why).toEqual({ key: why, vars: { avg: overall, n: 1 } });
    }
  });

  it("an account without company profiles: the generic profile, with the usual reasons", () => {
    const p = autopilotPreview([], { ...input, profiles: [] }, seeds[0]);
    expect(p.profile).toMatchObject({ id: GENERIC_PROFILE_ID, generic: true, why: { key: "never" } });
  });
});

describe("objection notes", () => {
  const expensive = companyKey("It is too expensive for a team our size.");
  const fine = companyKey("We are fine as we are");

  it("a note replaces the platform or fallback reason; the pool stores it", () => {
    const cat = objectionCatalogue(playbook);
    expect(cat.find((e) => e.key === fine)!.behind).toEqual([COMPANY_BEHIND_FALLBACK]);
    const noted = applyObjectionNotes(cat, notes(
      { key: fine, behind: "you are worried your staff will not use it", enabled: true },
      { key: "play:proof", behind: "  you saw a competitor's system fail at a friend's clinic ", enabled: true },
    ));
    expect(noted.find((e) => e.key === fine)!.behind).toEqual(["you are worried your staff will not use it"]);
    expect(noted.find((e) => e.key === "play:proof")!.behind).toEqual(["you saw a competitor's system fail at a friend's clinic"]);
    expect(noted.find((e) => e.key === expensive)!.behind).toEqual(OBJECTION_SHEETS.too_expensive.behind);
    const r = recipe({ objections: { mode: "pick", keys: [fine] } }, { notes: notes({ key: fine, behind: "you are worried your staff will not use it", enabled: true }) });
    expect(r.objections.pool).toEqual([expect.objectContaining({ key: fine, behind: "you are worried your staff will not use it", must: true })]);
    expect(recipePrompt(r)).toContain("What is really behind it: you are worried your staff will not use it. What would settle it:");
  });

  it("an empty note keeps today's reasons; a note keeps the draws in step (one per entry)", () => {
    const base = recipe({ character: "omar" });
    const withEmpty = recipe({ character: "omar" }, { notes: notes({ key: "play:proof", behind: null, enabled: true }) });
    expect(withEmpty).toEqual(base);
    const withNote = recipe({ character: "omar" }, { notes: notes({ key: "play:too_expensive", behind: "your partner holds the budget", enabled: true }) });
    expect(withNote.objections.pool.filter((e) => e.key !== "play:too_expensive")).toEqual(base.objections.pool.filter((e) => e.key !== "play:too_expensive"));
  });

  it("a switched-off entry leaves the catalogue (Autopilot, ticks, the keys the start view offers); a stored snapshot is not touched", () => {
    const off = notes({ key: "play:proof", behind: null, enabled: false }, { key: expensive, behind: null, enabled: false });
    const keys = catalogueKeys(playbook, off);
    expect(keys).not.toContain("play:proof");
    expect(keys).not.toContain(expensive);
    expect(keys).toHaveLength(11);
    const auto = recipe({}, { notes: off });
    expect(auto.objections.pool.map((e) => e.key)).not.toContain("play:proof");
    // A tick on a switched-off entry is dropped (none left: Autopilot).
    expect(recipe({ objections: { mode: "pick", keys: ["play:proof"] } }, { notes: off }).objections.mode).toBe("autopilot");
    // A snapshot built before the switch keeps its pool (the notes only feed new recipes).
    const before = recipe({ objections: { mode: "pick", keys: ["play:proof"] } });
    const copy = structuredClone(before);
    recipe({}, { notes: off });
    expect(before).toEqual(copy);
    expect(before.objections.pool[0].key).toBe("play:proof");
  });

  it("never an empty catalogue: when every entry is off the switches are ignored", () => {
    const allOff = new Map(objectionCatalogue(playbook).map((e) => [e.key, { key: e.key, behind: e.key === fine ? "kept note" : null, enabled: false }]));
    const cat = applyObjectionNotes(objectionCatalogue(playbook), allOff);
    expect(cat).toHaveLength(13);
    expect(cat.find((e) => e.key === fine)!.behind).toEqual(["kept note"]);
  });

  it("the page's rows: the playbook's own objections first, then the eleven common ones, with note and switch", () => {
    const rows = catalogueRows(playbook, notes({ key: "play:proof", behind: "x", enabled: false }));
    expect(rows.map((r) => r.entry.key).slice(0, 3)).toEqual([expensive, fine, "play:too_expensive"]);
    expect(rows).toHaveLength(13);
    expect(rows.find((r) => r.entry.key === "play:proof")).toMatchObject({ behind: "x", enabled: false });
    expect(rows.find((r) => r.entry.key === fine)).toMatchObject({ behind: null, enabled: true });
  });

  it("a note is one line, at most 200 characters; empty is no note", () => {
    expect(parseObjectionNote("  you  were burned before \n")).toEqual({ ok: true, behind: "you were burned before" });
    expect(parseObjectionNote("")).toEqual({ ok: true, behind: null });
    expect(parseObjectionNote(null)).toEqual({ ok: true, behind: null });
    expect(parseObjectionNote("x".repeat(NOTE_BEHIND_MAX))).toMatchObject({ ok: true });
    expect(parseObjectionNote("x".repeat(NOTE_BEHIND_MAX + 1))).toEqual({ ok: false, error: "too_long" });
  });
});

describe("the start form and Practise again", () => {
  it("parseRecipeChoice reads a company profile's id, the generic one, and nothing else", () => {
    expect(parseRecipeChoice({ profile: clinic.id }).profile).toBe(clinic.id);
    expect(parseRecipeChoice({ profile: clinic.id.toUpperCase() }).profile).toBe(clinic.id);
    expect(parseRecipeChoice({ profile: "generic" }).profile).toBe("generic");
    expect(parseRecipeChoice({ profile: "auto" }).profile).toBeNull();
    expect(parseRecipeChoice({ profile: "buyer:x" }).profile).toBeNull();
  });

  it("Practise again repeats a company profile; with the generic one Autopilot picks again (as in P1)", () => {
    expect(againChoice(recipe({ profile: clinic.id, character: "noa" }))).toMatchObject({ profile: clinic.id, character: "noa" });
    expect(againChoice(recipe({ profile: GENERIC_PROFILE_ID })).profile).toBeUndefined();
  });
});

describe("the profile form's validation", () => {
  const ctx = { fieldKeys: ["team_size", "today"], languages: ["en", "he"] };
  const ok = { title: " Small clinic ", who: "You run a clinic.", situation: "", readiness: "ready", goodOutcome: "meeting", language: "", answers: { team_size: " 4 ", today: "", other: "ignored" } };

  it("a valid profile: trimmed, empty answers and unknown questions left out, any language", () => {
    expect(parseProfileInput(ok, ctx)).toEqual({
      ok: true, value: { title: "Small clinic", who: "You run a clinic.", situation: "", answers: { team_size: "4" }, readiness: "ready", goodOutcome: "meeting", language: null },
    });
    expect(parseProfileInput({ ...ok, language: "he" }, ctx)).toMatchObject({ ok: true, value: { language: "he" } });
  });

  it("required, too long and invalid, field by field (never cut)", () => {
    expect(parseProfileInput({ ...ok, title: "", who: " ", readiness: "", goodOutcome: "" }, ctx)).toEqual({
      ok: false, errors: { title: "required", who: "required", readiness: "required", goodOutcome: "required" },
    });
    expect(parseProfileInput({
      ...ok, title: "t".repeat(PROFILE_LIMITS.title + 1), who: "w".repeat(PROFILE_LIMITS.who + 1), situation: "s".repeat(PROFILE_LIMITS.situation + 1),
      answers: { team_size: "a".repeat(PROFILE_LIMITS.answer + 1) }, readiness: "eager", goodOutcome: "sale", language: "fr",
    }, ctx)).toEqual({
      ok: false, errors: { title: "too_long", who: "too_long", situation: "too_long", "answer.team_size": "too_long", readiness: "invalid", goodOutcome: "invalid", language: "invalid" },
    });
  });
});
