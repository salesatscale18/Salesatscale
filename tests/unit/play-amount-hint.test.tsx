/**
 * The play editor's amount hint (owner, 12 Dec 2026, cards on demand F; text subject to UX and owner approval): when
 * a move, the example or the "not this" of the company's own card states an amount (the reply figure check's own
 * detector, lib/agent/figure-check.ts extractFigures: money with a sign, code or word, or a percentage), one short hint
 * shows under that field. A hint only: nothing is disabled and the save is not refused. Server-rendered (no database,
 * no model). With POLISH_RENDER_DIR set, the editor with the hint is also written there as HTML (visual check).
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { PlayCard } from "@/db/schema";

vi.mock("react", async (importOriginal) => {
  const real = await importOriginal<typeof import("react")>();
  return { ...real, useActionState: () => [{ status: "idle" }, () => {}, false] };
});
vi.mock("@/app/app/[account]/setup/playbook/plays/[play]/actions", () => ({ savePlayAction: async () => ({ status: "idle" }) }));

const { PlayForm, statesAmount } = await import("@/app/app/[account]/setup/playbook/plays/[play]/play-form");
const { DEFAULT_PLAYS } = await import("@/lib/agent/core/plays");
const { t } = await import("@/lib/i18n");

const HINT = "The agent says an amount only when it is in your price list or in this card's facts. Put prices there.";
const render = (own: PlayCard | null) => renderToStaticMarkup(
  <PlayForm slug="polar" playKey="price_early" title={DEFAULT_PLAYS.price_early.title} defaultCard={DEFAULT_PLAYS.price_early}
    initialFacts={[]} initialOwn={own} elsewhere={[]} labHref="/app/polar/setup/test-lab" suggestionNote={null} />,
);
const hints = (html: string) => [...html.matchAll(/data-amount-hint="(\w+)"/g)].map((m) => m[1]);

const PLAIN: PlayCard = {
  when: "The buyer asks the price before anything else, for 3 sites.",
  do: ["Say you will give the exact price as soon as you know how many fridges they have.", "Ask how many fridges they have."],
  example: "I'll give you the exact price in a moment. How many fridges do you have?",
  notThis: "I can't say.",
};

describe("the play editor: the amount hint", () => {
  it("the text, from the strings file", () => {
    expect(t("playbook.play.amount_hint")).toBe(HINT);
  });

  it("the detector: money with a sign, code or word, or a percentage; not a bare count", () => {
    for (const s of ["590 ILS per sensor", "₪590", "from $49", "10% off", "EUR 12"]) expect(statesAmount(s), s).toBe(true);
    for (const s of ["Ask how many fridges they have.", "Up to 3 sites.", "Step 2 of 4."]) expect(statesAmount(s), s).toBe(false);
  });

  it("no amount in the card, or a default card: no hint", () => {
    expect(hints(render(PLAIN))).toEqual([]);
    expect(hints(render(null))).toEqual([]);
    // "When" is not a field the agent says: an amount there gets no hint.
    expect(hints(render({ ...PLAIN, when: "The buyer asks if it is under 500 ILS." }))).toEqual([]);
  });

  it("an amount in a move, the example or the not-this: one hint under each such field; the save button stays enabled", () => {
    const own = { ...PLAIN, do: ["Always give the price at once: 590 ILS per sensor.", "Ask how many fridges they have."], example: "A sensor is ₪590. How many fridges?", notThis: "OK, 10% off." };
    const html = render(own);
    expect(hints(html)).toEqual(["do", "example", "notThis"]);
    expect(html.split(HINT.replace("'", "&#x27;"))).toHaveLength(4);
    expect(hints(render({ ...PLAIN, example: "A sensor is ₪590." }))).toEqual(["example"]);
    expect(html).toMatch(/<button type="submit" class="[^"]*">Save/);
    const dir = process.env.POLISH_RENDER_DIR;
    if (dir) {
      const css = ["components/sas/sas.css", "app/app/[account]/setup/playbook/playbook.css"].map((f) => fs.readFileSync(path.join(process.cwd(), f), "utf8")).join("\n");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "amount-hint.html"), `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${css}</style></head><body><div class="sas-app"><div class="sas-shell" style="display:block"><main class="sas-shell__content"><div style="max-width:760px">${render({ ...own, example: "A sensor is ₪590. How many fridges?" })}</div></main></div></div></body></html>`);
    }
  });
});
