/**
 * Company buyers (lib/practice/company-buyers.ts): the persona snapshot built from a company buyer (answers become
 * facts with values, a missing answer keeps the "decide a plausible answer" line), its prompt (the same structure as
 * a platform buyer's), the form's validation, the looks (twelve more faces, each colour pair in the CSS with a dark
 * pair and readable text) and the name pool. Pure: no database, no model.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Playbook } from "@/db/schema";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { buildBuyerPersona, buildCompanyPersona, buildPersona, PERSONA_TEMPLATES, personaName, type CompanyBuyerLike } from "@/lib/practice/personas";
import { buyerSystemPrompt, personaSheetText } from "@/lib/practice/prompts";
import { BUYER_LOOKS, COMPANY_LOOK_KEYS, COMPANY_LOOKS, LOOK_KEYS, LOOKS, buyerLook, isLookKey, lookId, personaLook, personaLookKey } from "@/lib/practice/buyer-look";
import { assignNamesAndLooks, BUYER_NAME_POOL, seedHash } from "@/lib/practice/buyer-pool";
import { BUYER_LIMITS, companyBuyerIdOf, companyPersonaId, parseBuyerInput, type BuyerFormInput } from "@/lib/practice/company-buyers";
import { BuyerAvatar } from "@/components/sas/practice/buyer-avatar";

const playbook: Playbook = {
  ...defaultPlaybook("Acme", 500),
  fields: [
    { key: "team_size", label: "Team size", stage: "before_quote", hint: "Whole number" },
    { key: "current_tool", label: "What they use today", stage: "optional" },
    { key: "company_name", label: "Company name", stage: "before_order_form" },
  ],
  opener: { topics: [{ en: "a shared planning board" }], defaultTopic: 0 },
};
const catalog = [{ name: "SEAT-M", plainName: "monthly user seat", valueLine: "Everyone sees the same plan.", description: null, active: true }];
const account = { tradeName: "Acme" };

const BUYER: CompanyBuyerLike = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Lena",
  look: "violet_crop",
  title: "Already uses spreadsheets",
  description: "Show what the spreadsheet costs them before you talk price.",
  difficulty: "medium",
  sheet: {
    who: "You manage a team of twelve at a small agency. You decide on tools up to a modest budget.",
    situation: "You asked about planning because two people booked the same slot last week. Today you plan in a shared spreadsheet.",
    answers: { team_size: "12 people", unknown_key: "ignored", company_name: "Not a question here" },
    attitude: "You are friendly but busy. You answer what is asked and want a decision this month.",
    concern: { surface: "You say the spreadsheet works well enough", when: "Raise it when a price comes up", hidden: "you fear the team will not switch", settles: "the salesperson shows a simple start for one team" },
    practicalQuestion: null,
    goodOutcome: "meeting",
    plays: ["existing_solution", "value"],
  },
};

describe("a company buyer's persona snapshot", () => {
  const p = buildCompanyPersona(BUYER, { account, playbook, catalog, language: "en" });

  it("answers become facts with values (labelled by the playbook); a question without an answer keeps the fallback", () => {
    expect(p.facts).toEqual([
      { label: "Team size", value: "12 people", hint: "Whole number" },
      { label: "What they use today", value: null },
    ]);
    expect(p).toMatchObject({
      templateId: "company", buyerId: BUYER.id, look: "violet_crop", name: "Lena", title: "Already uses spreadsheets", difficulty: "medium",
      description: BUYER.description, goodOutcome: "meeting", company: "Acme", topic: "a shared planning board",
      who: `${BUYER.sheet.who} ${BUYER.sheet.situation}`, attitude: BUYER.sheet.attitude, concern: BUYER.sheet.concern, practicalQuestion: null,
      plays: ["existing_solution", "value"], products: [{ name: "monthly user seat", value: "Everyone sees the same plan." }], language: "en",
    });
    expect(buildBuyerPersona({ kind: "company", buyer: BUYER }, { account, playbook, catalog, language: "en" })).toEqual(p);
    expect(personaName(p)).toBe("Lena");
  });

  it("the prompt has the answers as facts and is otherwise the same structure as a platform buyer's", () => {
    const prompt = buyerSystemPrompt(p);
    expect(prompt).toContain("Who you are\nYour name is Lena. You manage a team of twelve at a small agency.");
    expect(prompt).toContain("- Team size: 12 people\n");
    expect(prompt).toContain("- What they use today: not written down; decide on a plausible answer for your business the first time it comes up, and keep to it");
    expect(prompt).not.toContain("ignored");
    expect(prompt).toContain("You say the spreadsheet works well enough. Raise it when a price comes up.");
    const headings = (s: string) => s.split("\n").filter((l) => /^[A-Z][A-Za-z ]+$/.test(l) && !l.includes(".")).map((l) => l.replace(/Acme$/, ""));
    const platform = buyerSystemPrompt(buildPersona(PERSONA_TEMPLATES.price, { account, playbook, catalog, language: "en" }));
    expect(headings(prompt)).toEqual(["Who you are", "What is true for you", "What you know about ", "How you feel about buying", "Your concern", "How the conversation can end", "How you write"]);
    expect(headings(prompt)).toEqual(headings(platform));
    expect(headings(buyerSystemPrompt(p, "call"))).toEqual(headings(buyerSystemPrompt(buildPersona(PERSONA_TEMPLATES.price, { account, playbook, catalog, language: "en" }), "call")));
    expect(personaSheetText(p).split("\n")[0]).toBe("Buyer: Lena, Already uses spreadsheets (medium).");
  });

  it("a ready buyer (no concern) asks its practical question; a platform buyer's snapshot is unchanged by the refactor", () => {
    const ready = buildCompanyPersona({ ...BUYER, sheet: { ...BUYER.sheet, concern: null, practicalQuestion: "Ask how long the set-up takes." } }, { account, playbook, catalog, language: "he" });
    expect(buyerSystemPrompt(ready)).toContain("Your practical question\nAsk how long the set-up takes.");
    const plat = buildPersona(PERSONA_TEMPLATES.ready, { account, playbook, catalog, language: "en" });
    expect(plat.facts).toEqual([{ label: "Team size", value: null, hint: "Whole number" }, { label: "What they use today", value: null }]);
    expect(plat).not.toHaveProperty("look");
    expect(plat).not.toHaveProperty("buyerId");
  });

  it("the face: the company buyer's own look; platform snapshots by template id; old rows by persona id", () => {
    expect(personaLookKey(p, companyPersonaId(BUYER.id))).toBe("violet_crop");
    expect(personaLook(p)).toBe(COMPANY_LOOKS.violet_crop);
    expect(personaLookKey({ templateId: "price" }, "price")).toBe("price");
    expect(personaLookKey({ templateId: "company", look: "nope" }, "buyer:x")).toBe("ready");
  });
});

describe("persona ids", () => {
  it("buyer:<uuid> both ways", () => {
    expect(companyPersonaId(BUYER.id)).toBe(`buyer:${BUYER.id}`);
    expect(companyBuyerIdOf(`buyer:${BUYER.id}`)).toBe(BUYER.id);
    expect(companyBuyerIdOf("buyer:nope")).toBeNull();
    expect(companyBuyerIdOf("price")).toBeNull();
  });
});

describe("the Buyers form's validation", () => {
  const ctx = { fieldKeys: ["team_size", "current_tool"], languages: ["en", "he"] };
  const good: BuyerFormInput = {
    name: " Lena ", look: "violet_crop", title: "Already uses spreadsheets", description: "", difficulty: "medium", goodOutcome: "meeting", language: "",
    who: "You manage a team.", situation: "", attitude: "Friendly but busy.",
    concernSurface: "You say it works well enough.", concernWhen: "When price comes up.", concernHidden: "Fear of change.", concernSettles: "A simple start.",
    practicalQuestion: "Ignored while there is a concern", answers: { team_size: " 12 people ", current_tool: "", other: "x" }, plays: ["value", "value", "existing_solution"],
  };

  it("a valid buyer: trimmed, full stops left to the prompt, answers only for the questions, plays deduplicated", () => {
    const r = parseBuyerInput(good, ctx);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual({
      name: "Lena", look: "violet_crop", title: "Already uses spreadsheets", description: "", difficulty: "medium", language: null,
      sheet: {
        who: "You manage a team.", situation: "", answers: { team_size: "12 people" }, attitude: "Friendly but busy.",
        concern: { surface: "You say it works well enough", when: "When price comes up", hidden: "Fear of change", settles: "A simple start" },
        practicalQuestion: null, goodOutcome: "meeting", plays: ["value", "existing_solution"],
      },
    });
  });

  it("required fields, enums, a half-filled concern, lengths, unknown plays and languages are errors", () => {
    const r = parseBuyerInput({ ...good, name: "", title: "  ", who: "", attitude: "", look: "nope", difficulty: "extreme", goodOutcome: "", language: "fr", concernHidden: "", plays: ["dance"] }, ctx);
    expect(r).toEqual({
      ok: false,
      errors: { name: "required", title: "required", who: "required", attitude: "required", look: "invalid", difficulty: "invalid", goodOutcome: "required", language: "invalid", concernHidden: "required", plays: "invalid" },
    });
    const long = parseBuyerInput({ ...good, name: "x".repeat(BUYER_LIMITS.name + 1), answers: { team_size: "y".repeat(BUYER_LIMITS.answer + 1) }, plays: ["need", "fit", "value", "proof", "competitor", "not_now", "complicated"] }, ctx);
    expect(long).toEqual({ ok: false, errors: { name: "too_long", "answer.team_size": "too_long", plays: "invalid" } });
  });

  it("no concern at all: a buyer ready to buy, with its practical question", () => {
    const r = parseBuyerInput({ ...good, concernSurface: "", concernWhen: "", concernHidden: "", concernSettles: "", language: "he" }, ctx);
    expect(r.ok && r.value.sheet).toMatchObject({ concern: null, practicalQuestion: "Ignored while there is a concern" });
    expect(r.ok && r.value.language).toBe("he");
  });
});

/** WCAG contrast of two #rrggbb colours. */
function contrast(a: string, b: string): number {
  const lum = (hex: string) => {
    const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

describe("the looks: twelve more faces for company buyers", () => {
  const css = readFileSync("components/sas/practice/practice.css", "utf8");

  it("the five platform looks keep their keys and data; at least twelve company looks, all valid drawings", () => {
    expect(Object.keys(BUYER_LOOKS)).toEqual(["ready", "price", "competitor", "partner", "not_now"]);
    expect(COMPANY_LOOK_KEYS.length).toBeGreaterThanOrEqual(12);
    expect(LOOK_KEYS).toEqual([...Object.keys(BUYER_LOOKS), ...COMPANY_LOOK_KEYS]);
    for (const key of LOOK_KEYS) {
      const l = LOOKS[key];
      for (const path of [l.hair, l.brows, l.mouth]) expect(path, key).toMatch(/^M[\d.\s,a-zA-Z-]+$/);
      for (const c of [l.tint, l.accent, l.skin, l.hairColor]) expect(c, key).toMatch(/^#[0-9a-f]{6}$/);
    }
    // No two company faces look the same.
    expect(new Set(COMPANY_LOOK_KEYS.map((k) => JSON.stringify(COMPANY_LOOKS[k]))).size).toBe(COMPANY_LOOK_KEYS.length);
    expect([isLookKey("sky_short"), isLookKey("nope"), lookId("rose_bun"), lookId("buyer:x"), buyerLook("olive_bob")]).toEqual([true, false, "rose_bun", "ready", COMPANY_LOOKS.olive_bob]);
  });

  it("every look has its light pair in the CSS (the data's), a dark pair in both dark rules, and readable text", () => {
    const vars = (line: string) => {
      const m = /--buyer-tint: (#[0-9a-f]{6}); --buyer-accent: (#[0-9a-f]{6}); --buyer-text: (#[0-9a-f]{6});/.exec(line);
      return m ? { tint: m[1], accent: m[2], text: m[3] } : null;
    };
    for (const key of LOOK_KEYS) {
      const light = css.match(new RegExp(`^\\.sas-buyer--${key} \\{[^}]*\\}`, "m"));
      expect(light, key).not.toBeNull();
      const l = vars(light![0])!;
      expect([l.tint, l.accent], key).toEqual([LOOKS[key].tint, LOOKS[key].accent]);
      // The text colour on the tint and on the raised surface (#ffffff), at least 4.5:1 (the five platform pairs' rule).
      expect(contrast(l.text, l.tint), key).toBeGreaterThanOrEqual(4.5);
      expect(contrast(l.text, "#ffffff"), key).toBeGreaterThanOrEqual(4.5);
      const darkAuto = css.match(new RegExp(`:not\\(\\[data-theme="light"\\]\\) \\.sas-buyer--${key} \\{[^}]*\\}`, "g"));
      const darkSet = css.match(new RegExp(`\\[data-theme="dark"\\] \\.sas-buyer--${key} \\{[^}]*\\}`, "g"));
      expect(darkAuto, key).toHaveLength(1);
      expect(darkSet, key).toHaveLength(1);
      expect(vars(darkAuto![0]), key).toEqual(vars(darkSet![0]));
      const d = vars(darkSet![0])!;
      expect(contrast(d.text, d.tint), key).toBeGreaterThanOrEqual(4.5);
      expect(contrast(d.text, "#151922"), key).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("the avatar draws a company look", () => {
    const html = renderToStaticMarkup(<BuyerAvatar personaId="indigo_wave" size={40} />);
    expect(html).toContain(`fill="${COMPANY_LOOKS.indigo_wave.tint}"`);
    expect(html).toContain(`d="${COMPANY_LOOKS.indigo_wave.hair}"`);
  });
});

describe("the name pool", () => {
  it("at least 24 different neutral first names, none of the platform buyers'", () => {
    expect(BUYER_NAME_POOL.length).toBeGreaterThanOrEqual(24);
    expect(new Set(BUYER_NAME_POOL.map((n) => n.toLowerCase())).size).toBe(BUYER_NAME_POOL.length);
    for (const t of Object.values(PERSONA_TEMPLATES)) expect(BUYER_NAME_POOL).not.toContain(t.name);
  });

  it("names and looks: deterministic by seed, different from each other, skipping the ones taken", () => {
    const a = assignNamesAndLooks(6, "seed-1");
    expect(assignNamesAndLooks(6, "seed-1")).toEqual(a);
    expect(new Set(a.map((x) => x.name)).size).toBe(6);
    expect(new Set(a.map((x) => x.look)).size).toBe(6);
    for (const x of a) expect(COMPANY_LOOK_KEYS).toContain(x.look);
    const next = assignNamesAndLooks(2, "seed-1", { names: a.map((x) => x.name), looks: a.map((x) => x.look) });
    for (const x of next) {
      expect(a.map((y) => y.name)).not.toContain(x.name);
      expect(a.map((y) => y.look)).not.toContain(x.look);
    }
    expect(seedHash("a")).not.toBe(seedHash("b"));
  });
});
