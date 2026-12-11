/**
 * The play page's editor and the size limit at save (lib/agent/play-limits.ts; owner, 11 Dec 2026; UX sign-off): the
 * counter ("1,240 / 4,000") at the bottom, end-aligned, once the play has content, muted up to the limit and red only
 * over it; one muted note past 2,000; the save's refusal said once, inline under the counter, with the summary banner
 * linking to it ("Fix 1 entry before saving."); aria-live on the note/error, not on the counter. Server-rendered with
 * the action's state set (no database, no model); typing in a browser: tests/e2e/play-card-counter.spec.ts. With
 * POLISH_RENDER_DIR set, the three states are also written there as HTML (visual check).
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { PlayCard, PlayFact } from "@/db/schema";

const holder = vi.hoisted(() => ({ state: { status: "idle" } as unknown }));
vi.mock("react", async (importOriginal) => {
  const real = await importOriginal<typeof import("react")>();
  return { ...real, useActionState: () => [holder.state, () => {}, false] };
});
vi.mock("@/app/app/[account]/setup/playbook/plays/[play]/actions", () => ({ savePlayAction: async () => ({ status: "idle" }) }));

const { PlayForm, errorSummary } = await import("@/app/app/[account]/setup/playbook/plays/[play]/play-form");
const { DEFAULT_PLAYS } = await import("@/lib/agent/core/plays");
const { playCardChars, playCardTooLong } = await import("@/lib/agent/play-limits");
const { t } = await import("@/lib/i18n");

const NOTE = "Long cards are harder for the agent to follow in a live conversation.";
const render = (own: PlayCard | null, facts: PlayFact[], state: unknown = { status: "idle" }, locale: "en" | "he" = "en") => {
  holder.state = state;
  return renderToStaticMarkup(
    <PlayForm slug="polar" playKey="locked_in" title={DEFAULT_PLAYS.locked_in.title} defaultCard={DEFAULT_PLAYS.locked_in}
      initialFacts={facts} initialOwn={own} elsewhere={[]} labHref="/app/polar/setup/test-lab" suggestionNote={null} locale={locale} />,
  );
};
/** The counter's element, and the aria-live container (note and error). */
const counter = (html: string) => html.match(/<span[^>]*data-card-count=""[^>]*>[^<]*<\/span>/)?.[0] ?? "";
const live = (html: string) => html.match(/<div aria-live="polite"[^>]*data-card-messages="">(.*?)<\/div><\/div>/)?.[1] ?? null;
const save = (name: string, html: string) => {
  const dir = process.env.POLISH_RENDER_DIR;
  if (!dir) return;
  const css = ["components/sas/sas.css", "app/app/[account]/setup/playbook/playbook.css"].map((f) => fs.readFileSync(path.join(process.cwd(), f), "utf8")).join("\n");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.html`), `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${css}</style></head><body><div class="sas-app"><div class="sas-shell" style="display:block"><main class="sas-shell__content"><div style="max-width:760px">${html}</div></main></div></div></body></html>`);
};
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ");

const SHORT: PlayCard = {
  when: "The buyer worries about being tied to a contract.",
  do: ["Say the plan is month to month.", "Ask what they want to be able to change later."],
  example: "No lock-in: the plan is month to month. What would you want to change later?",
  notThis: "You can cancel any time, no questions asked.",
};
const sentence = (s: string, n: number) => Array.from({ length: n }, () => s).join(" ").slice(0, 200).trim();
/** A long but valid card (each part within its field limit) with two facts: about 2,500 characters. */
const LONG: PlayCard = {
  when: sentence("The buyer worries about being tied to a contract, about cancelling later, or about paying for months they do not use.", 2),
  do: [
    sentence("Say plainly that the monitoring plan is month to month, with no minimum term, and that the sensors are theirs once paid.", 2),
    sentence("Ask what they want to be able to do later: stop, pause over the summer, or change the number of sites as they grow or shrink.", 2),
    sentence("Answer that exact point from the terms: one month's notice to stop, a pause of up to three months a year, sites from next month.", 2),
    sentence("If they want something the terms do not give, say so honestly and offer a short call with the team to discuss it before they decide.", 2),
    sentence("Ask whether that answers it, and carry on with the quote from where you were, without repeating what was already agreed.", 2),
  ],
  example: sentence("No lock-in: the plan is month to month, and the sensors are yours once paid. What would you want to be able to change later on?", 3).slice(0, 300),
  notThis: sentence("You can cancel any time, no questions asked, and we will refund whatever you paid.", 3).slice(0, 300),
};
const LONG_FACTS: PlayFact[] = [
  { text: sentence("One month's notice to stop the monitoring plan; the sensors and the kitchen hub stay theirs, and their data can be exported first.", 3) + " " + sentence("A pause of up to three months a year suits seasonal kitchens; nothing is charged while paused.", 3) },
  { text: sentence("Sites can be added or removed from the next month; installation is charged once, at cost, and never again after a pause.", 3) + " " + sentence("Contracts for chains are the same terms, with one invoice for all sites.", 3) },
];

describe("the play editor: the card's size", () => {
  it("no content: no counter", () => {
    expect(render(null, [])).not.toContain("data-card-count");
  });

  it("the Do hint says the move count from the shared limit", () => {
    expect(render(SHORT, [])).toContain("One move per line, 2 to 7 moves, in order.");
  });

  it("a short card: the counter in the muted helper style, no note", () => {
    const html = render(SHORT, []);
    const n = playCardChars(SHORT, []);
    expect(n).toBeLessThan(2000);
    expect(counter(html)).toBe(`<span class="sas-small" style="font-variant-numeric:tabular-nums" data-card-count="">${n} / 4,000</span>`);
    expect(html).not.toContain(NOTE);
    // The counter is not announced; the (empty) note/error container is.
    expect(counter(html)).not.toContain("aria-live");
    expect(live(html)).toBe("");
    // Facts alone count too.
    expect(counter(render(null, [{ text: "One month's notice." }]))).toContain(">19 / 4,000<");
    save("1-short", html);
  });

  it("a card past 2,000: the counter and one muted note; nothing refused", () => {
    const n = playCardChars(LONG, LONG_FACTS);
    expect(n).toBeGreaterThan(2000);
    expect(n).toBeLessThan(3000);
    const html = render(LONG, LONG_FACTS);
    // Still muted past 2,000: the note does the gentle part.
    expect(counter(html)).toBe(`<span class="sas-small" style="font-variant-numeric:tabular-nums" data-card-count="">${n.toLocaleString("en-US")} / 4,000</span>`);
    expect(html.split(NOTE)).toHaveLength(2);
    expect(live(html)).toBe(`<span class="sas-small" data-card-note="">${NOTE}</span>`);
    expect(html).not.toContain("sas-error");
    expect(html).not.toContain("data-error-summary");
    expect(t("playbook.play.card_long_note")).toBe(NOTE);
    save("2-long", html);
  });

  it("over the limit: the server's refusal inline (sas-error) and in the page's error summary", () => {
    // A play stored before the limit (or written elsewhere) opened and saved again: 7 moves and six facts.
    const stored: PlayCard = { ...LONG, do: [...LONG.do, ...LONG.do.slice(0, 2)] };
    const facts = [...LONG_FACTS, ...LONG_FACTS, ...LONG_FACTS];
    const n = playCardChars(stored, facts);
    expect(n).toBeGreaterThan(4000);
    const msg = playCardTooLong(n);
    expect(msg).toBe(`This card is ${n.toLocaleString("en-US")} characters; the limit is 4,000. Shorten it and save again.`);
    const html = render(stored, facts, { status: "error", errors: { "play.locked_in.card": msg }, values: {} });
    // Red only over the limit.
    expect(counter(html)).toBe(`<span class="sas-small" style="font-variant-numeric:tabular-nums;color:var(--danger)" data-card-count="" data-over="">${n.toLocaleString("en-US")} / 4,000</span>`);
    // The error once: inline under the counter, in the announced container, with the anchor the banner links to.
    expect(live(html)).toBe(`<span class="sas-small" data-card-note="">${NOTE}</span><span class="sas-error" id="pc-play.locked_in.card-error">${msg}</span>`);
    expect(html.split(msg)).toHaveLength(2);
    expect(html).toContain('<div class="sas-alert sas-alert--danger" role="alert" data-error-summary="">');
    expect(html).toContain(`<a href="#pc-play.locked_in.card-error">Fix 1 entry before saving.</a>`);
    // Nothing is disabled over the limit: the save shows the error.
    expect(html).toMatch(/<button type="submit" class="[^"]*">Save to draft<\/button>/);
    // The counter sits at the bottom, just above the save.
    expect(html.indexOf("data-card-size")).toBeLessThan(html.indexOf(">Save to draft<"));
    expect(html.indexOf("data-card-size")).toBeGreaterThan(html.indexOf("Add fact"));
    save("3-over-limit", html);
  });
});

describe("the editor's summary and numbers", () => {
  it("plural forms: 1 entry, n entries (also on the playbook part editors, which use the same keys)", () => {
    expect(errorSummary(1)).toBe("Fix 1 entry before saving.");
    expect(errorSummary(2)).toBe("Fix 2 entries before saving.");
    expect(t("playbook.error_summary_one")).toBe("Fix 1 entry before saving.");
    const src = fs.readFileSync(path.join(process.cwd(), "app/app/[account]/setup/playbook/part-editors.tsx"), "utf8");
    expect(src).toContain('count === 1 ? t("playbook.error_summary_one") : t("playbook.error_summary", { count })');
  });

  it("several errors: the banner links to the first one; an error with no field of its own is said in the banner", () => {
    const html = render(SHORT, [], { status: "error", errors: { "play.locked_in.when": "Say when this play applies.", "play.locked_in.do": "Write 2 to 7 moves, one per line." }, values: {} });
    expect(html).toContain('<a href="#pc-play.locked_in.when-error">Fix 2 entries before saving.</a>');
    expect(html.split("Say when this play applies.")).toHaveLength(2);
    expect(text(render(SHORT, [], { status: "error", errors: { play: "Unknown play." }, values: {} }))).toContain("Fix 1 entry before saving. Unknown play.");
  });

  it("numbers in the page's locale (Hebrew too)", () => {
    const n = playCardChars(LONG, LONG_FACTS);
    expect(counter(render(LONG, LONG_FACTS, { status: "idle" }, "he"))).toContain(`>${n.toLocaleString("he-IL")} / ${(4000).toLocaleString("he-IL")}<`);
  });
});
