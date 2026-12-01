/**
 * The start view's summary line (owner-approved redesign, 1 Dec 2026): "Customer … · Objections … · Difficulty …",
 * server-rendered with the defaults and kept in step by the client component's readChoiceSummary. No DOM library in
 * the unit tests: the real start form is rendered and its radios, checkboxes and their label texts are read into a
 * small stand-in form that answers the few DOM calls readChoiceSummary makes.
 */
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/app/app/[account]/practice/actions", () => ({ startPracticeAction: async () => {}, practiseAgainAction: async () => {} }));

const { PracticeStartForm } = await import("@/app/app/[account]/practice/start-view");
const { readChoiceSummary } = await import("@/components/sas/practice/choice-summary");
const { defaultPlaybook } = await import("@/lib/agent/playbook");
const { GENDER_MARK_PLACEMENT } = await import("@/components/sas/practice/buyer-avatar");

const playbook = { ...defaultPlaybook("Acme", 500), objections: [{ objection: "We already use a spreadsheet for this", answer: "Ask what it misses." }] };
const html = renderToStaticMarkup(
  <PracticeStartForm slug="acme" languages={["en", "he"]} versions={[{ id: "00000000-0000-4000-8000-000000000001", version: 4, status: "draft", playbook }]} voiceOn recorded={false} />,
);
const WORDS = { autopilot: "Autopilot", none: "None", picked: "{n} picked" };
const strip = (s: string) => s.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'").trim();

type FakeInput = { name: string; value: string; checked: boolean; dataset: Record<string, string>; closest: () => FakeLabel };
type FakeLabel = { textContent: string; querySelector: () => { textContent: string } | null };

/** The form's radios and checkboxes (Customise's choices) with their label texts, as the page renders them. */
function fakeForm(set: Record<string, string | string[]>, from = html) {
  const inputs: FakeInput[] = [];
  for (const m of from.matchAll(/<label class="sas-pchoice[^"]*"[^>]*>(<input type="(?:radio|checkbox)"( data-summary="[^"]*")? name="([a-z]+)"[^>]*value="([^"]+)"\/>)([\s\S]*?)<\/label>/g)) {
    const own = /^<span class="sas-pchoice__text">([\s\S]*)<\/span>$/.exec(m[5]);
    const label: FakeLabel = { textContent: strip(m[5]), querySelector: () => (own ? { textContent: strip(own[1]) } : null) };
    const summary = m[2] ? strip(/"([^"]*)"/.exec(m[2])![1]) : null;
    inputs.push({ name: m[3], value: m[4], checked: false, dataset: summary ? { summary } : {}, closest: () => label });
  }
  for (const i of inputs) {
    const want = set[i.name];
    i.checked = want === undefined ? i.value === "auto" : Array.isArray(want) ? want.includes(i.value) : i.value === want;
  }
  const match = (sel: string) => {
    const name = /input\[name="([a-z]+)"\]:checked/.exec(sel)![1];
    return inputs.filter((i) => i.name === name && i.checked);
  };
  return { querySelector: (sel: string) => match(sel)[0] ?? null, querySelectorAll: (sel: string) => match(sel) } as unknown as HTMLFormElement;
}

describe("the summary line", () => {
  it("server-rendered with the defaults: everything Autopilot; the Customise control sits inside the strip", () => {
    expect(html).toContain('<strong data-practice-summary="customer">Autopilot</strong>');
    expect(html).toContain('<strong data-practice-summary="objections">Autopilot</strong>');
    expect(html).toContain('<strong data-practice-summary="difficulty">Autopilot</strong>');
    const s = html.slice(html.indexOf('data-practice-summary-strip=""'));
    expect(s.indexOf("data-practice-summary-line")).toBeLessThan(s.indexOf('<summary class="sas-pcustom__summary">'));
    expect(s.indexOf('<summary class="sas-pcustom__summary">')).toBeLessThan(s.indexOf("</details></div>"));
    expect(readChoiceSummary(fakeForm({}), WORDS)).toEqual({ customer: "Autopilot", objections: "Autopilot", difficulty: "Autopilot" });
  });

  it("one objection ticked: its name; several: '{n} picked'; None wins over ticks; a chosen difficulty and customer", () => {
    expect(readChoiceSummary(fakeForm({ objection: ["play:too_expensive"] }), WORDS).objections).toBe("Too expensive");
    const company = /name="objection" value="(pb:[0-9a-f]+)"/.exec(html)![1];
    expect(readChoiceSummary(fakeForm({ objection: [company] }), WORDS).objections).toBe("We already use a spreadsheet for this");
    expect(readChoiceSummary(fakeForm({ objection: ["play:too_expensive", "play:proof", company] }), WORDS).objections).toBe("3 picked");
    expect(readChoiceSummary(fakeForm({ objections: "none", objection: ["play:proof"] }), WORDS).objections).toBe("None");
    expect(readChoiceSummary(fakeForm({ difficulty: "hard" }), WORDS)).toEqual({ customer: "Autopilot", objections: "Autopilot", difficulty: "Hard" });
    expect(readChoiceSummary(fakeForm({ profile: "generic" }), WORDS).customer).toBe("A small business, the owner decides");
  });

  it("a company customer profile (P2): the strip reads its title (its data-summary), never the \"only\" note", () => {
    const withProfiles = renderToStaticMarkup(
      <PracticeStartForm
        slug="acme" languages={["en", "he"]} versions={[{ id: "00000000-0000-4000-8000-000000000001", version: 4, status: "draft", playbook }]} voiceOn recorded={false}
        profiles={[
          { id: "aaaaaaaa-0000-4000-8000-000000000001", title: "Small clinic, owner decides", language: null },
          { id: "aaaaaaaa-0000-4000-8000-000000000002", title: "Design studio, two partners", language: "en" },
        ]}
      />,
    );
    expect(withProfiles).toContain("English only");
    expect(readChoiceSummary(fakeForm({ profile: "aaaaaaaa-0000-4000-8000-000000000001" }, withProfiles), WORDS).customer).toBe("Small clinic, owner decides");
    expect(readChoiceSummary(fakeForm({ profile: "aaaaaaaa-0000-4000-8000-000000000002" }, withProfiles), WORDS).customer).toBe("Design studio, two partners");
    expect(readChoiceSummary(fakeForm({ profile: "generic" }, withProfiles), WORDS).customer).toBe("A small business, the owner decides");
  });

  it("the bottom row: the buttons, then the language and version selects with the same names", () => {
    const row = html.slice(html.indexOf('data-practice-buttons=""'));
    expect(row).toMatch(/value="voice" name="mode">[\s\S]*?Start a call<\/button><button[^>]*value="chat" name="mode">[\s\S]*?Chat instead<\/button><span class="sas-pstart__selects">/);
    expect(row).toContain('name="language"');
    expect(row).toContain('name="versionId"');
    expect(html.match(/name="language"/g)).toHaveLength(1);
    expect(html.match(/name="versionId"/g)).toHaveLength(1);
  });

  it("the gender mark ships after the name (placement 'name'), named once per card", () => {
    expect(GENDER_MARK_PLACEMENT).toBe("name");
    expect(html.match(/data-gender-mark="woman"/g)).toHaveLength(3);
    expect(html.match(/data-gender-mark="man"/g)).toHaveLength(3);
    expect(html).not.toContain("sas-pface__badge");
  });
});
