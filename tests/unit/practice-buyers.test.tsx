/**
 * Simulation room buyers: a name and a face for each of the five version 1 personas, now the faces of the six
 * characters (the five live on, Omar is new). The prompt change is one sentence
 * ("Your name is {name}.") at the start of "Who you are"; everything else stays byte for byte as before (the snapshots
 * below were recorded from the prompts before the change, with the name sentence taken out). The fixed language (owner,
 * 30 Nov 2026) changed exactly two lines per prompt, re-recorded on purpose: the language as the opening paragraph's
 * second sentence, and the language line of "How you write" / "How you speak".
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Playbook } from "@/db/schema";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { buildPersona, PERSONA_TEMPLATES, personaName, personaTemplates } from "@/lib/practice/personas";
import { buyerSystemPrompt, judgeInput, personaSheetText } from "@/lib/practice/prompts";
import { BUYER_LOOKS, buyerLook, lookId, NEUTRAL_FACE, personaLook } from "@/lib/practice/buyer-look";
import { characters, V1_CHARACTER } from "@/lib/practice/characters";
import { CHARACTER_IDS } from "@/lib/practice/types";
import { BuyerAvatar, DifficultyPill } from "@/components/sas/practice/buyer-avatar";

const playbook: Playbook = {
  ...defaultPlaybook("Acme", 500),
  fields: [{ key: "team_size", label: "Team size", stage: "before_quote", hint: "Whole number" }],
  opener: { topics: [{ en: "a shared planning board" }], defaultTopic: 0 },
};
const catalog = [{ name: "SEAT-M", plainName: "monthly user seat", valueLine: "Everyone sees the same plan.", description: null, active: true }];
const account = { tradeName: "Acme" };

describe("the prompts with the buyer's name", () => {
  const price = buildPersona(PERSONA_TEMPLATES.price, { account, playbook, catalog, language: "en" });
  const ready = buildPersona(PERSONA_TEMPLATES.ready, { account, playbook, catalog: [], language: "he" });
  const withoutName = (s: string) => s.replace(/Your name is [A-Z][a-z]+\. /, "");

  it("is otherwise unchanged (chat and call, with and without a concern)", () => {
    expect(withoutName(buyerSystemPrompt(price))).toMatchSnapshot("price chat");
    expect(withoutName(buyerSystemPrompt(price, "call"))).toMatchSnapshot("price call");
    expect(withoutName(buyerSystemPrompt(ready))).toMatchSnapshot("ready chat");
    expect(withoutName(buyerSystemPrompt(ready, "call"))).toMatchSnapshot("ready call");
  });

  it("the judge's buyer sheet, apart from its first line", () => {
    expect(personaSheetText(price).split("\n").slice(1).join("\n")).toMatchSnapshot("price sheet");
  });
});

/** WCAG contrast of two #rrggbb colours. */
const contrast = (a: string, b: string) => {
  const lum = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
};

describe("the six characters: a name, a face and a colour (the five old faces live on)", () => {
  it("every character has its name and avatar data; the version 1 buyers map to their characters' faces", () => {
    expect(personaTemplates().map((p) => [p.id, p.name])).toEqual([["ready", "Maya"], ["price", "Daniel"], ["competitor", "Priya"], ["partner", "Tom"], ["not_now", "Noa"]]);
    expect(characters().map((c) => [c.id, c.name])).toEqual([["maya", "Maya"], ["tom", "Tom"], ["daniel", "Daniel"], ["priya", "Priya"], ["noa", "Noa"], ["omar", "Omar"]]);
    expect(Object.keys(BUYER_LOOKS).sort()).toEqual([...CHARACTER_IDS].sort());
    expect(CHARACTER_IDS.map((id) => [id, BUYER_LOOKS[id].colour, BUYER_LOOKS[id].tint, BUYER_LOOKS[id].accent])).toEqual([
      ["maya", "green", "#d8f0e0", "#1d7a35"], ["tom", "teal", "#d3eeec", "#0f6f6c"], ["daniel", "amber", "#fdecc8", "#a15c07"],
      ["priya", "blue", "#dbe7fb", "#2357d0"], ["noa", "coral", "#fbdfd6", "#b23a22"], ["omar", "slate", "#dde5f0", "#3d5a80"],
    ]);
    for (const id of CHARACTER_IDS) {
      const l = BUYER_LOOKS[id];
      for (const path of [l.hair, l.brows, l.mouth]) expect(path, id).toMatch(/^M[\d.\s,a-zA-Z-]+$/);
      for (const c of [l.tint, l.accent, l.skin, l.hairColor]) expect(c, id).toMatch(/^#[0-9a-f]{6}$/);
    }
    // The old faces: same hair, skin and colour as the version 1 buyers'.
    for (const [old, id] of Object.entries(V1_CHARACTER)) expect(lookId(old), old).toBe(id);
    expect(BUYER_LOOKS.daniel.hair).toBe("M19 25c0-9 6-14 13-14s13 5 13 14c-3-5-7-7-13-7s-10 2-13 7z");
    // Resting expressions differ per character; every one differs from the neutral face.
    const faces = CHARACTER_IDS.map((id) => `${BUYER_LOOKS[id].brows}|${BUYER_LOOKS[id].mouth}`);
    expect(new Set(faces).size).toBe(6);
    for (const f of faces) expect(f).not.toBe(`${NEUTRAL_FACE.brows}|${NEUTRAL_FACE.mouth}`);
    // An unknown id still has a face (the first character's).
    expect([lookId("nope"), lookId(null), buyerLook("price"), personaLook({ templateId: "partner" } as never)]).toEqual(["maya", "maya", BUYER_LOOKS.daniel, BUYER_LOOKS.tom]);
  });

  it("the page's light colour pair per character is the data's; each has a dark pair; Omar's text keeps its contrast", () => {
    const css = readFileSync("components/sas/practice/practice.css", "utf8");
    for (const id of CHARACTER_IDS) {
      const light = new RegExp(`^\\.sas-buyer--${id} \\{ --buyer-tint: ${BUYER_LOOKS[id].tint}; --buyer-accent: ${BUYER_LOOKS[id].accent};`, "m");
      expect(css, id).toMatch(light);
      expect(css.match(new RegExp(`\\[data-theme="dark"\\] \\.sas-buyer--${id} \\{`, "g")), id).toHaveLength(1);
      expect(css.match(new RegExp(`:not\\(\\[data-theme="light"\\]\\) \\.sas-buyer--${id} \\{`, "g")), id).toHaveLength(1);
    }
    const pair = (sel: string) => {
      const m = new RegExp(`${sel.replace(/[.[\]()"]/g, "\\$&")} \\{ --buyer-tint: (#[0-9a-f]{6}); --buyer-accent: #[0-9a-f]{6}; --buyer-text: (#[0-9a-f]{6}); \\}`).exec(css)!;
      return { tint: m[1], text: m[2] };
    };
    const light = pair(".sas-buyer--omar");
    const dark = pair('.sas-app[data-theme="dark"] .sas-buyer--omar');
    expect(contrast(light.text, light.tint)).toBeGreaterThanOrEqual(4.9);
    expect(contrast(light.text, "#ffffff")).toBeGreaterThanOrEqual(4.9);
    expect(contrast(dark.text, dark.tint)).toBeGreaterThanOrEqual(4.9);
    // Logical properties only (RTL mirrors) and no motion with reduced motion.
    expect(css).not.toMatch(/(margin|padding|border)-(left|right)|\b(left|right):/);
    expect(css).toMatch(/prefers-reduced-motion: reduce[\s\S]*sas-pstage--speaking \.sas-pstage__ring, \.sas-psound--on i \{ animation: none; \}/);
  });

  it("the avatar: an inline 64×64 drawing sized by a prop, named by the buyer's name or hidden beside a written name; the neutral face", () => {
    const named = renderToStaticMarkup(<BuyerAvatar personaId="daniel" size={48} label="Daniel" />);
    expect(named).toContain('width="48" height="48" viewBox="0 0 64 64"');
    // The accessible name carries the character's gender (owner, 1 Dec 2026).
    expect(named).toContain('role="img" aria-label="Daniel, a man"');
    expect(renderToStaticMarkup(<BuyerAvatar personaId="maya" label="Maya" />)).toContain('aria-label="Maya, a woman"');
    expect(renderToStaticMarkup(<BuyerAvatar personaId="ready" label="Maya" />)).toContain('aria-label="Maya, a woman"');
    expect(named).toContain('fill="#fdecc8"');
    expect(named).toContain(`d="${BUYER_LOOKS.daniel.hair}"`);
    expect(named).toContain(`d="${BUYER_LOOKS.daniel.mouth}"`);
    // An old session's persona id draws its character's face.
    expect(renderToStaticMarkup(<BuyerAvatar personaId="price" />)).toContain('data-buyer-avatar="daniel"');
    const hidden = renderToStaticMarkup(<BuyerAvatar personaId="noa" />);
    expect(hidden).toContain('aria-hidden="true"');
    expect(hidden).not.toContain("role=");
    expect(hidden).toContain('width="64"');
    const neutral = renderToStaticMarkup(<BuyerAvatar personaId="omar" neutral />);
    expect(neutral).toContain("data-buyer-neutral");
    expect(neutral).toContain(`d="${NEUTRAL_FACE.mouth}"`);
    expect(neutral).not.toContain(`d="${BUYER_LOOKS.omar.mouth}"`);
    expect(neutral).toContain(`d="${BUYER_LOOKS.omar.hair}"`);
    expect(renderToStaticMarkup(<DifficultyPill difficulty="hard" label="Hard" />)).toBe('<span class="sas-pill sas-pill--danger" data-difficulty="hard">Hard</span>');
  });
});

describe("the name in the prompts and the snapshot", () => {
  const price = buildPersona(PERSONA_TEMPLATES.price, { account, playbook, catalog, language: "en" });

  it("a new session's snapshot has the name", () => {
    expect(price.name).toBe("Daniel");
    expect(buildPersona(PERSONA_TEMPLATES.not_now, { account, playbook, catalog, language: "he" }).name).toBe("Noa");
  });

  it("the buyer prompt: exactly one name sentence, first in \"Who you are\" (chat and call)", () => {
    for (const p of [buyerSystemPrompt(price), buyerSystemPrompt(price, "call")]) {
      expect(p.split("Your name is").length - 1).toBe(1);
      expect(p).toContain("\n\nWho you are\nYour name is Daniel. You run a business that could use what this company offers.");
    }
  });

  it("the judge's buyer sheet starts with the name, the type and the difficulty", () => {
    expect(personaSheetText(price).split("\n")[0]).toBe("Buyer: Daniel, Says it is too expensive (medium).");
    expect(judgeInput({ playbook, persona: price, lines: [], language: "en" })).toContain("<buyer_sheet>\nBuyer: Daniel, Says it is too expensive (medium).\n");
  });

  it("an old snapshot (no name) takes the template's name everywhere", () => {
    const { name: _drop, ...old } = buildPersona(PERSONA_TEMPLATES.partner, { account, playbook, catalog, language: "en" });
    void _drop;
    expect(personaName(old)).toBe("Tom");
    expect(personaName({ ...old, name: "  " })).toBe("Tom");
    expect(personaName({ ...old, name: "Ada" })).toBe("Ada");
    expect(buyerSystemPrompt(old)).toContain("Who you are\nYour name is Tom. ");
    expect(personaSheetText(old)).toMatch(/^Buyer: Tom, Needs to think it over with a partner \(medium\)\./);
  });
});
