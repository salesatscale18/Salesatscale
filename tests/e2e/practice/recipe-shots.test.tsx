/**
 * Screenshots of the Simulation room's session-recipe screens (P1), from a static render of the REAL components with
 * the real CSS (components/sas/sas.css + components/sas/practice/practice.css) and neutral sample data; the app itself
 * needs Clerk and a database. No model, no network. Not part of `npm test` (outside its include); run with:
 *
 *   SHOTS_DIR=/some/dir [SHOTS_ONLY=start-auto,start-custom] [SHOTS_SIZES=1440-light,1440-dark,390-light] [SHOTS_SUFFIX=-markA] \
 *     npx vitest run --config tests/e2e/practice/vitest.shots.config.ts
 *
 * Shots: start-auto (with the tab row), start-priya (Priya chosen), start-custom (Omar chosen, Customise open, two objections ticked: the
 * summary line is filled by the client component's own readChoiceSummary, run in the page, since the static page is
 * not hydrated), tab-progress and tab-progress-empty ("Your practice" with 14 sample sessions, and with none),
 * tab-sessions (Past sessions), scorecard, room (Priya), room-hidden; P2: start-customer (the tab row, Customise open, a
 * company customer profile chosen: the summary strip reads its title), tab-progress-customers ("Your practice" for an
 * account with company profiles: the customer in "What Autopilot picks next" and "By customer"), setup ("Customers and
 * objections": two profiles, the objections with one note and one switched off), setup-edit (the same page with the
 * edit form open; the side panel is fixed to the window, so this one is the window only); by default each at 1440px light and dark (the content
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
vi.mock("@/app/app/[account]/practice/setup/actions", () => ({ saveProfileAction: async () => ({ status: "idle" }), setProfileStatusAction: async () => {}, saveObjectionNoteAction: async () => {} }));
// The "Customers and objections" page is a server component: its account and rows come from these stand-ins.
const setupData = vi.hoisted(() => ({ profiles: [] as unknown[], notes: new Map(), playbook: null as unknown }));
vi.mock("@/lib/auth/account", () => ({
  appDb: null,
  requireAccount: async () => ({ account: { id: "acc", slug: "northwind", languages: ["en", "he"], practiceRoomOff: false }, user: { id: "u1", role: "user" }, actingAs: false }),
}));
vi.mock("@/lib/practice/profiles", async (orig) => ({
  ...(await orig<typeof import("@/lib/practice/profiles")>()),
  listProfiles: async () => setupData.profiles,
  objectionNotes: async () => setupData.notes,
  practicePlaybook: async () => setupData.playbook,
  getProfile: async (_db: unknown, _acc: string, id: string) => (setupData.profiles as { id: string }[]).find((p) => p.id === id) ?? null,
}));

const { PracticeStartForm } = await import("@/app/app/[account]/practice/start-view");
const { PracticeTabs } = await import("@/app/app/[account]/practice/tabs");
const { PracticeProgress } = await import("@/app/app/[account]/practice/progress-view");
const { PracticeSessions } = await import("@/app/app/[account]/practice/sessions-view");
const { autopilotPreview, filterSessions, parseSessionFilters, practiceProgress, previewSeed } = await import("@/lib/practice/progress");
const { Scorecard } = await import("@/app/app/[account]/practice/scorecard-view");
const { PracticeVoiceStage } = await import("@/components/sas/practice/voice-stage");
const { defaultPlaybook } = await import("@/lib/agent/playbook");
const { buildRecipe } = await import("@/lib/practice/recipe");
const { objectionCatalogue, platformKeyOf } = await import("@/lib/practice/objections");
const { objectionLabel } = await import("@/lib/practice/labels");
const { historyOf } = await import("@/lib/practice/autopilot");
const { sessionBuyer } = await import("@/lib/practice/view");
const { INITIAL_SNAPSHOT } = await import("@/lib/voice/client/state");
const { t } = await import("@/lib/i18n");
const { readChoiceSummary } = await import("@/components/sas/practice/choice-summary");
const { buttonClass } = await import("@/components/sas/primitives");
const { Icon } = await import("@/components/sas/icon");
const { default: PracticeSetupPage } = await import("@/app/app/[account]/practice/setup/page");
const { profileInput } = await import("@/lib/practice/profiles");
const { applyObjectionNotes } = await import("@/lib/practice/objections");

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
// Sample practice for the "Your practice" and "Past sessions" tabs: 14 sessions over two weeks, 12 scored (Omar never).
const NOW = new Date(Date.UTC(2026, 11, 1, 15, 0));
const CHARS = ["maya", "tom", "daniel", "priya", "noa"] as const;
const SCORES = [52, 58, 49, 61, 66, 63, 70, 68, 74, 71, 76, 78];
const OBJ = [companyKeys[1], companyKeys[0], "play:need_to_think", "play:competitor", "play:not_now", "play:too_expensive"];
const crit = (o: number) => (["opening", "discovery", "listening", "recommendation", "price", "closing", "rules", "adapting"] as const)
  .map((id, i) => ({ id, score: id === "rules" ? null : Math.max(1, Math.min(5, [4, 3, 4, 3, 2, 4, 0, 4][i] + (o > 70 ? 1 : 0) - (o < 55 ? 1 : 0))), evidence: "", advice: "" }));
const sample = Array.from({ length: 14 }, (_, i) => {
  const character = CHARS[i % CHARS.length];
  const key = OBJ[i % OBJ.length];
  const persona = buildRecipe({ account, playbook, catalog, language: "en", sessionId: `shot-s${i}`, choice: { character, difficulty: i < 2 ? "easy" : "medium", objections: { mode: "pick", keys: [key] } }, history: [] });
  const createdAt = new Date(NOW.getTime() - (13 - i) * 26 * 3600_000);
  const scored = i < 12;
  const overall = SCORES[i];
  const card = scored ? {
    v: 2 as const, overall, outcome: (["next_step", "won", "open", "next_step", "lost"] as const)[i % 5], summary: "", criteria: crit(overall), questionsCovered: [], strengths: [], improvements: [], moments: [], model: "m",
    objections: [{ key, score: Math.max(1, Math.min(5, Math.round(overall / 20))), foundBehind: overall >= 65, evidence: "", advice: "" }], objectionScore: Math.max(1, Math.min(5, Math.round(overall / 20))),
    stance: { start: "neutral" as const, end: "neutral" as const, turns: [] },
  } : null;
  return {
    id: `00000000-0000-4000-8000-0000000000${String(i).padStart(2, "0")}`, conversationId: `c${i}`, mode: (i % 3 === 2 ? "chat" : "voice") as "chat" | "voice",
    status: (scored ? "scored" : "open") as "scored" | "open", persona, personaId: character, scorecard: card, createdAt, scoredAt: scored ? new Date(createdAt.getTime() + 600_000) : null,
    messages: 6 + (i % 5) * 2,
  };
}).reverse();
const sampleTimes = {
  calls: new Map(sample.filter((s) => s.mode === "voice").map((s, i) => [s.conversationId, [{ sec: 150 + (i * 37) % 160, at: s.createdAt }]])),
  chats: new Map(sample.filter((s) => s.mode === "chat").map((s, i) => [s.conversationId, { first: s.createdAt, last: new Date(s.createdAt.getTime() + (6 + i * 3) * 60_000) }])),
};
const sampleHistory = historyOf(sample);
const tabHead = (active: "room" | "progress" | "sessions", body: ReactElement) => (
  <>
    {/* As the page renders it (page.tsx): the title and "Customers and objections", then the tab row. */}
    <header className="sas-page-head sas-ptabs-head">
      <div className="sas-ptabs-head__top">
        <h1 className="sas-title">Simulation room</h1>
        <div className="sas-page-head__actions"><a className={buttonClass("ghost")} href="/app/northwind/practice/setup"><Icon name="sliders" />{t("practice.setup.title")}</a></div>
      </div>
      <PracticeTabs base="/app/northwind/practice" active={active} sessions={sample.length} />
    </header>
    <div style={{ marginBlockStart: 16 }}>{body}</div>
  </>
);
const progressEl = tabHead("progress", <PracticeProgress
  p={practiceProgress({ sessions: sample, history: sampleHistory, times: sampleTimes, catalogueKeys: catalogue.map((e) => e.key), now: NOW, tz: "Asia/Jerusalem" })}
  preview={autopilotPreview(sampleHistory, { account, playbook, catalog: null, language: "en" }, previewSeed("u1", sampleHistory))}
  slug="northwind" voiceOn language="en" versionId="" tz="Asia/Jerusalem" objectionName={(k) => labels.get(k) ?? k} />);
const sessionsEl = tabHead("sessions", <PracticeSessions base="/app/northwind/practice"
  rows={filterSessions(sample, parseSessionFilters({})).map((s) => ({ ...s, seconds: sampleTimes.calls.get(s.conversationId)?.[0].sec ?? 0 }))}
  total={sample.length} filters={parseSessionFilters({})} shown={20} tz="Asia/Jerusalem" objectionName={(o) => labels.get(o.key) ?? o.says} />);
const progressEmpty = tabHead("progress", <PracticeProgress
  p={practiceProgress({ sessions: [], history: [], times: { calls: new Map(), chats: new Map() }, catalogueKeys: catalogue.map((e) => e.key), now: NOW, tz: "Asia/Jerusalem" })}
  preview={autopilotPreview([], { account, playbook, catalog: null, language: "en" }, previewSeed("u1", []))}
  slug="northwind" voiceOn language="en" versionId="" tz="Asia/Jerusalem" objectionName={(k) => labels.get(k) ?? k} />);

// P2: two company customer profiles (neutral sample businesses), a note on one objection and another switched off.
const profileRow = (id: string, o: { title: string; who: string; situation: string; answers: Record<string, string>; readiness: "ready" | "considering" | "cold"; goodOutcome: "order" | "meeting" | "follow_up"; language: string | null }) => ({
  id, accountId: "acc", ...o, origin: "manual" as const, evidence: [], status: "active" as const, createdByUserId: null, createdAt: NOW, updatedAt: NOW,
});
const PROFILES = [
  profileRow("aaaaaaaa-0000-4000-8000-000000000001", {
    title: "Small clinic, owner decides", who: "You run a two-room physiotherapy clinic. You decide alone.",
    situation: "Bookings live in a paper diary and two therapists double-book a few times a month.", answers: { team_size: "3", today: "A paper diary at the front desk" },
    readiness: "considering", goodOutcome: "meeting", language: null,
  }),
  profileRow("aaaaaaaa-0000-4000-8000-000000000002", {
    title: "Design agency, two partners decide", who: "You are one of two partners of a small design agency. You decide together.",
    situation: "", answers: { team_size: "9" }, readiness: "cold", goodOutcome: "follow_up", language: "en",
  }),
];
const NOTES = new Map([
  [companyKeys[0], { key: companyKeys[0], behind: "you built the spreadsheet yourself and are proud of it", enabled: true }],
  ["play:locked_in", { key: "play:locked_in", behind: null, enabled: false }],
]);
setupData.profiles = PROFILES;
setupData.notes = NOTES;
setupData.playbook = playbook;
const customersInput = { account, playbook, catalog: null, language: "en", profiles: PROFILES.map(profileInput), notes: NOTES };
const notedCatalogue = applyObjectionNotes(catalogue, NOTES);
// The sample's sessions with the clinic and the generic customer (the agency not practised yet).
const sampleP2 = sample.map((s, i) => (i % 3 === 0 ? { ...s, persona: { ...s.persona, profile: { ...s.persona.profile, id: PROFILES[0].id, title: PROFILES[0].title } } } : s));
const historyP2 = historyOf(sampleP2);
const progressCustomers = tabHead("progress", <PracticeProgress
  p={practiceProgress({ sessions: sampleP2, history: historyP2, times: sampleTimes, catalogueKeys: notedCatalogue.map((e) => e.key), now: NOW, tz: "Asia/Jerusalem", profiles: PROFILES })}
  preview={autopilotPreview(historyP2, customersInput, previewSeed("u1", historyP2))} customers
  slug="northwind" voiceOn language="en" versionId="" tz="Asia/Jerusalem" objectionName={(k) => labels.get(k) ?? k} />);
const startCustomer = tabHead("room",
  <section className="sas-panel" aria-labelledby="practice-new-h">
    <PracticeStartForm slug="northwind" languages={["en", "he"]} versions={[{ id: "00000000-0000-4000-8000-000000000001", version: 4, status: "draft", playbook }]} voiceOn recorded={false}
      profiles={PROFILES.map((p) => ({ id: p.id, title: p.title, language: p.language }))} notes={NOTES} />
  </section>,
);
type SetupPage = (p: { params: Promise<{ account: string }>; searchParams: Promise<Record<string, string>> }) => Promise<ReactElement>;
const setupEl = await (PracticeSetupPage as unknown as SetupPage)({ params: Promise.resolve({ account: "northwind" }), searchParams: Promise.resolve({}) });
const setupEditEl = await (PracticeSetupPage as unknown as SetupPage)({ params: Promise.resolve({ account: "northwind" }), searchParams: Promise.resolve({ panel: "edit", profile: PROFILES[0].id }) });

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
  "start-auto": tabHead("room", startForm),
  "start-priya": startForm,
  "start-custom": startForm,
  "tab-progress": progressEl,
  "tab-progress-empty": progressEmpty,
  "tab-sessions": sessionsEl,
  scorecard: <Scorecard card={card} questionsTotal={2} locale="en" buyer={sessionBuyer(recipe, "omar", { revealed: true })} recipe={recipe} />,
  room: <PracticeVoiceStage s={liveSnap} now={42_000} buyer={sessionBuyer(priya, "priya")} context={ctx} maxSec={480} recorded onAction={noop} onMute={noop} onEnd={noop} onWake={noop} />,
  "start-customer": startCustomer,
  "tab-progress-customers": progressCustomers,
  setup: setupEl,
  "setup-edit": setupEditEl,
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
        if (name === "start-customer") {
          await p.click('label[data-character="maya"]');
          await p.click("[data-practice-customise] summary");
          await p.check(`input[name="profile"][value="${PROFILES[0].id}"]`);
          await p.check('input[name="difficulty"][value="medium"]');
          const words = { autopilot: t("practice.autopilot"), none: t("practice.summary.none"), picked: t("practice.summary.picked") };
          await p.evaluate(`(() => { const read = (${readChoiceSummary.toString()}); const v = read(document.querySelector("form"), ${JSON.stringify(words)}); for (const k of Object.keys(v)) document.querySelector('[data-practice-summary="' + k + '"]').textContent = v[k]; })()`);
        }
        if (name === "start-priya") await p.click('label[data-character="priya"]');
        // Let the cards' 120ms transitions finish.
        await p.waitForTimeout(300);
        const scroll = await p.evaluate("document.documentElement.scrollWidth");
        const row = await p.evaluate(`(() => { const r = document.querySelector("[data-practice-cards]"); if (!r) return ""; const h = [...r.querySelectorAll(".sas-pcard")].map((c) => Math.round(c.getBoundingClientRect().height)); return " · cards " + r.clientWidth + "/" + r.scrollWidth + " scrollLeft " + Math.round(r.scrollLeft) + " heights " + [...new Set(h)].join(","); })()`);
        await p.screenshot({ path: path.join(OUT, `${name}-${width}-${theme}${process.env.SHOTS_SUFFIX ?? ""}.png`), fullPage: name !== "setup-edit" });
        console.log(`${name}-${width}-${theme}: scrollWidth ${scroll}${row}`);
        await p.close();
      }
    }
  } finally {
    await browser.close();
  }
}, 120_000);
