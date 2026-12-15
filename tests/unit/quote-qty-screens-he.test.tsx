/**
 * One language per form (UX review, 15 Dec 2026), on a Hebrew page: the catalog item form is not translated yet, so its
 * "Quantity on a quote" stays English like the rest of that form (he.json keeps the strings, unused there); the
 * playbook's "If the buyer does not answer" is fully Hebrew.
 */
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Playbook } from "@/db/schema";

// A Hebrew page: t() without a locale reads Hebrew (English where a key has no Hebrew yet).
vi.mock("@/lib/i18n", async (importOriginal) => {
  const m = await importOriginal<typeof import("@/lib/i18n")>();
  return { ...m, t: (key: Parameters<typeof m.t>[0], vars?: Record<string, string | number>, locale: Parameters<typeof m.t>[2] = "he") => m.t(key, vars, locale) };
});
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({ redirect: () => { throw new Error("r"); }, notFound: () => { throw new Error("nf"); }, usePathname: () => "/", useRouter: () => ({ refresh: () => {} }) }));
vi.mock("@/lib/auth/account", () => ({ appDb: null, requireAccount: async () => null, actorOf: () => null }));

const { messages } = await import("@/lib/i18n");
const { ItemForm } = await import("@/app/app/[account]/setup/catalog/forms");
const { StepQuestions } = await import("@/app/app/[account]/setup/playbook/flow/step-questions");
const { flowStepEditor } = await import("@/lib/agent/flow-view");
const { defaultPlaybook } = await import("@/lib/agent/playbook");
const { PLAYBOOK_PARTS } = await import("@/lib/agent/playbook-parts");

const HEBREW = /[֐-׿]/;

describe("catalog item form on a Hebrew page", () => {
  it("Quantity on a quote stays English, with its tag and the default mark; the Hebrew strings stay in he.json", () => {
    const d = {
      itemId: "i1", sku: "SNS-200", name: "Sensor", description: "", kind: "product", unit: "device", unitCustom: {}, availabilityNote: "", active: true,
      plainName: "", valueLine: "", quoteQty: "", quoteQtyDefault: { product: "buyer", service: "one_per_order" },
    } as never;
    const html = renderToStaticMarkup(<ItemForm slug="s" d={d} unitLanguages={["en", "he"]} />);
    const start = html.indexOf("data-quote-qty");
    const field = html.slice(start, html.indexOf("</div>", start));
    expect(field).not.toMatch(HEBREW);
    expect(field).toContain(">Quantity on a quote</label>");
    expect(field).toContain("The app enforces this");
    expect(field).toContain(">The buyer says how many (default)</option>");
    expect(field).toContain("Who decides how many of this item go on a quote.");
    for (const k of ["catalog.edit.quote_qty", "catalog.edit.quote_qty.buyer", "catalog.edit.quote_qty.one_per_order", "catalog.edit.quote_qty.one_per_site", "catalog.edit.quote_qty_hint"] as const) {
      expect(messages.he[k]).toMatch(HEBREW);
    }
  });
});

describe("a playbook question on a Hebrew page", () => {
  const pb = defaultPlaybook("Polar", 500);
  const must = { ...pb, fields: pb.fields.map((f) => (f.key === "sites" ? { ...f, ifNoAnswer: "must_have" as const } : f)) } as Playbook;
  const hrefs = Object.fromEntries(PLAYBOOK_PARTS.map((p) => [p, `/x/${p}`])) as never;
  it("If the buyer does not answer is fully Hebrew: title, tag, the two cards, the calls note", () => {
    const html = renderToStaticMarkup(<StepQuestions slug="s" step="understand" hrefs={hrefs} board={flowStepEditor(must as never, "understand").board!} takesCalls initial={{ open: "q.field.sites" }} />);
    const start = html.indexOf(">", html.indexOf("data-if-no-answer")) + 1;
    const field = html.slice(start, html.indexOf("</fieldset>", start));
    expect(field).toContain(messages.he["playbook.field.if_no_answer"]!);
    expect(field).toContain(messages.he["playbook.settings.kind.enforced"]!);
    expect(field).toContain(`${messages.he["playbook.field.if_no_answer.assume"]}<span class="pb-muted" data-default=""> ${messages.he["playbook.settings.default"]}</span>`);
    expect(field).toContain(`>${messages.he["playbook.field.if_no_answer.must_have"]}</span><span class="sas-small">${messages.he["playbook.field.if_no_answer.must_have.description"]}</span>`);
    expect(field).toContain("בצ&#x27;אט בלבד בינתיים. אי אפשר להעלות לאוויר גרסה עם שאלת חובה כל עוד החברה מקבלת שיחות קוליות.");
    expect(field.replace(/<[^>]+>/g, "")).not.toMatch(/[A-Za-z]{3,}/);
  });
});
