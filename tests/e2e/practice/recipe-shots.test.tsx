/**
 * Screenshots of the Simulation room's session-recipe screens (P1), from a static render of the REAL components with
 * the real CSS (components/sas/sas.css + components/sas/practice/practice.css) and neutral sample data; the app itself
 * needs Clerk and a database. No model, no network. Not part of `npm test` (outside its include); run with:
 *
 *   SHOTS_DIR=/some/dir [SHOTS_ONLY=start-auto,start-custom] [SHOTS_SIZES=1440-light,1440-dark,390-light] [SHOTS_SUFFIX=-markA] \
 *     npx vitest run --config tests/e2e/practice/vitest.shots.config.ts
 *
 * Shots: start-auto, start-priya (Priya chosen), start-custom (Omar chosen, Customise open, two objections ticked: the
 * summary line is filled by the client component's own readChoiceSummary, run in the page, since the static page is
 * not hydrated), coverage, scorecard, room (Priya), room-hidden; by default each at 1440px light and dark (the content
 * as wide as beside the 232px side navigation), 1100px light and dark, 390px light. Each line logs the page's
 * scrollWidth (it must equal the width: the page never scrolls sideways) and the card row's.
 */
import fs from "node:fs";
import path from "node:path";
import { it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { chromium } from "playwright";

vi.mock("@/app/app/[account]/practice/actions", () => ({ startPracticeAction: async () => {}, practiseAgainAction: async () => {} }));

const { PracticeCoverageStrip, PracticeStartForm } = await import("@/app/app/[account]/practice/start-view");
const { Scorecard } = await import("@/app/app/[account]/practice/scorecard-view");
const { PracticeVoiceStage } = await import("@/components/sas/practice/voice-stage");
const { defaultPlaybook } = await import("@/lib/agent/playbook");
const { buildRecipe } = await import("@/lib/practice/recipe");
const { objectionCatalogue, platformKeyOf } = await import("@/lib/practice/objections");
const { objectionLabel } = await import("@/lib/practice/labels");
const { practiceCoverage } = await import("@/lib/practice/autopilot");
const { sessionBuyer } = await import("@/lib/practice/view");
const { INITIAL_SNAPSHOT } = await import("@/lib/voice/client/state");
const { t } = await import("@/lib/i18n");
const { readChoiceSummary } = await import("@/components/sas/practice/choice-summary");

const OUT = process.env.SHOTS_DIR || path.resolve("test-results/practice-shots");
fs.mkdirSync(OUT, { recursive: true });
const CSS = ["components/sas/sas.css", "components/sas/practice/practice.css"].map((f) => fs.readFileSync(f, "utf8")).join("\n");

const playbook = {
  ...defaultPlaybook("Northwind Studio", 500),
  fields: [
    { key: "team_size", label: "Team size", stage: "before_quote" as const, hint: "Whole number" },
    { key: "today", label: "How they plan today", stage: "optional" as const },
  ],
  objections: [
    { objection: "We already use a spreadsheet for this", answer: "Ask what the spreadsheet misses, then show the one thing it cannot do for them." },
    { objection: "The price is above our budget this quarter", answer: "Tie the price to the hours it saves; offer the smaller starter plan." },
  ],
  opener: { topics: [{ en: "a shared team schedule" }], defaultTopic: 0 },
};
const catalog = [{ name: "SEAT", plainName: "monthly team seat", valueLine: "Everyone sees the same schedule on their phone.", description: null, active: true }];
const account = { tradeName: "Northwind Studio" };
const catalogue = objectionCatalogue(playbook);
const companyKeys = catalogue.filter((e) => e.source === "company").map((e) => e.key);

const page = (body: ReactElement, theme: "light" | "dark", maxWidth = 1100) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>${CSS}\nbody{margin:0}</style></head><body><div class="sas-app" data-theme="${theme}" dir="ltr"><main class="sas-shell__content" style="padding:24px 16px;max-width:${maxWidth}px;margin:0 auto">${renderToStaticMarkup(body)}</main></div></body></html>`;

const startForm = (
  <section className="sas-panel" aria-labelledby="practice-new-h">
    <PracticeStartForm slug="northwind" languages={["en", "he"]} versions={[{ id: "00000000-0000-4000-8000-000000000001", version: 4, status: "draft", playbook }]} voiceOn recorded={false} />
  </section>
);
const labels = new Map(catalogue.map((e) => [e.key, objectionLabel({ play: platformKeyOf(e.key), says: e.says })]));
const h = (character: "tom" | "omar" | "maya" | "daniel", overall: number, objections: { key: string; score: number }[]) => ({ version: 2 as const, character, profile: "generic", objections, must: objections[0]?.key ?? null, overall });
const coverage = practiceCoverage([
  h("tom", 72, [{ key: "play:need_to_think", score: 3 }]), h("omar", 48, [{ key: companyKeys[1], score: 2 }, { key: "play:proof", score: 3 }]),
  h("maya", 85, [{ key: "play:too_expensive", score: 5 }]), { version: 1, character: null, profile: null, objections: [], must: null, overall: 60 },
], catalogue.map((e) => e.key));

const built = buildRecipe({ account, playbook, catalog, language: "en", sessionId: "shot-scorecard", choice: { character: "omar", difficulty: "hard", objections: { mode: "pick", keys: [companyKeys[1], "play:proof", "play:locked_in"] } }, history: [] });
// The sample's must-raise entry is the budget objection (first), whatever the seed picked.
const recipe = { ...built, objections: { ...built.objections, pool: [...built.objections.pool].map((e) => ({ ...e, must: e.key === companyKeys[1] })).sort((a, b) => Number(b.must) - Number(a.must)) } };
const card = {
  v: 2 as const, overall: 61, outcome: "next_step" as const, model: "claude-sonnet-5-5",
  summary: "You kept the call short and direct, which suited a blunt buyer. You answered the budget concern before asking what was behind it.",
  criteria: (["opening", "discovery", "listening", "recommendation", "price", "closing", "rules", "adapting"] as const).map((id, i) => ({
    id, score: id === "rules" ? null : [4, 3, 4, 3, 2, 4, 0, 4][i], evidence: id === "opening" ? "Hi Omar, it's Dana from Northwind Studio, two minutes?" : id === "adapting" ? "Short answer: yes, and here is how." : "",
    advice: id === "adapting" ? "Keep leading with the point; he cut in twice when you explained at length." : "Ask one question about their situation before recommending.",
  })),
  objections: [
    { key: companyKeys[1], score: 2, foundBehind: false, evidence: "We can give you ten percent off.", advice: "Ask whose budget it is before offering anything." },
    { key: "play:proof", score: 4, foundBehind: true, evidence: "What happened the last time you tried a tool like this?", advice: "Good: you found the earlier promise; close with one concrete example." },
  ],
  objectionScore: 3,
  stance: { start: "guarded" as const, end: "neutral" as const, turns: [
    { message: 2, direction: "up" as const, note: "Answered his question in one sentence." },
    { message: 4, direction: "down" as const, note: "Offered a discount before asking why." },
    { message: 6, direction: "up" as const, note: "Admitted a limit honestly." },
  ] },
  questionsCovered: ["Team size"], strengths: ["Short, direct answers.", "Honest about a limit."], improvements: ["Ask what is behind the budget concern first."],
  moments: [{ message: 4, kind: "missed" as const, note: "Discount before understanding." }, { message: 6, kind: "good" as const, note: "Honest limit." }],
};

const hidden = buildRecipe({ account, playbook, catalog, language: "en", sessionId: "shot-hidden", choice: {}, history: [] });
const stageBuyer = sessionBuyer(hidden, hidden.character.id);
const liveSnap = { ...INITIAL_SNAPSHOT, phase: "live" as const, live: "listening" as const, connectedAt: 0, maxSec: 480, mode: "scripted" as const,
  items: [
    { kind: "line" as const, key: "a", turnId: "a", role: "agent" as const, text: "Hello?", final: true, atMs: 1000 },
    { kind: "line" as const, key: "b", turnId: "b", role: "buyer" as const, text: "Hi, this is Dana from Northwind Studio. You asked about a shared team schedule?", final: true, atMs: 4000 },
    { kind: "line" as const, key: "c", turnId: "c", role: "agent" as const, text: "Yes. I have a few minutes. What is it about?", final: true, atMs: 9000 },
  ] };
const noop = () => {};
const ctx = { audience: "practice" as const, savedNote: t("practice.voice.saved"), usageHref: "#", fx: null };

const priya = buildRecipe({ account, playbook, catalog, language: "en", sessionId: "shot-priya", choice: { character: "priya", difficulty: "medium" }, history: [] });

const SCREENS: Record<string, ReactElement> = {
  "start-auto": startForm,
  "start-priya": startForm,
  "start-custom": startForm,
  coverage: <PracticeCoverageStrip coverage={coverage} labels={labels} />,
  scorecard: <Scorecard card={card} questionsTotal={2} locale="en" buyer={sessionBuyer(recipe, "omar", { revealed: true })} recipe={recipe} />,
  room: <PracticeVoiceStage s={liveSnap} now={42_000} buyer={sessionBuyer(priya, "priya")} context={ctx} maxSec={480} recorded onAction={noop} onMute={noop} onEnd={noop} onWake={noop} />,
  "room-hidden": <PracticeVoiceStage s={liveSnap} now={42_000} buyer={stageBuyer} context={ctx} maxSec={480} recorded onAction={noop} onMute={noop} onEnd={noop} onWake={noop} />,
};

it("takes the shots", async () => {
  const browser = await chromium.launch();
  const only = process.env.SHOTS_ONLY?.split(",");
  try {
    for (const [name, el] of Object.entries(SCREENS)) {
      if (only && !only.includes(name)) continue;
      const sizes = (process.env.SHOTS_SIZES?.split(",") ?? ["1440-light", "1440-dark", "1100-light", "1100-dark", "390-light"])
        .map((x) => [x.split("-")[1] as "light" | "dark", Number(x.split("-")[0])] as const);
      for (const [theme, width] of sizes) {
        const p = await browser.newPage({ viewport: { width, height: 900 } });
        await p.setContent(page(el, theme, width === 1440 ? 1440 - 232 : 1100));
        if (name === "start-custom") {
          await p.click('label[data-character="omar"]');
          await p.click("[data-practice-customise] summary");
          await p.check(`input[name="objection"][value="${companyKeys[0]}"]`);
          await p.check('input[name="objection"][value="play:need_to_think"]');
          await p.focus('input[name="objection"][value="play:need_to_think"]');
          const words = { autopilot: t("practice.autopilot"), none: t("practice.summary.none"), picked: t("practice.summary.picked") };
          await p.evaluate(`(() => { const read = (${readChoiceSummary.toString()}); const v = read(document.querySelector("form"), ${JSON.stringify(words)}); for (const k of Object.keys(v)) document.querySelector('[data-practice-summary="' + k + '"]').textContent = v[k]; })()`);
        }
        if (name === "start-priya") await p.click('label[data-character="priya"]');
        // Let the cards' 120ms transitions finish.
        await p.waitForTimeout(300);
        const scroll = await p.evaluate("document.documentElement.scrollWidth");
        const row = await p.evaluate(`(() => { const r = document.querySelector("[data-practice-cards]"); if (!r) return ""; const h = [...r.querySelectorAll(".sas-pcard")].map((c) => Math.round(c.getBoundingClientRect().height)); return " · cards " + r.clientWidth + "/" + r.scrollWidth + " scrollLeft " + Math.round(r.scrollLeft) + " heights " + [...new Set(h)].join(","); })()`);
        await p.screenshot({ path: path.join(OUT, `${name}-${width}-${theme}${process.env.SHOTS_SUFFIX ?? ""}.png`), fullPage: true });
        console.log(`${name}-${width}-${theme}: scrollWidth ${scroll}${row}`);
        await p.close();
      }
    }
  } finally {
    await browser.close();
  }
}, 120_000);
