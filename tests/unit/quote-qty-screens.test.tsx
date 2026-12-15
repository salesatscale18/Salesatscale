/** The screens of design 2B and 2C (Q8, M1): the product form's "Quantity on a quote" and a question's "If the buyer does not answer". */
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Playbook } from "@/db/schema";

vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({ redirect: () => { throw new Error("r"); }, notFound: () => { throw new Error("nf"); }, usePathname: () => "/", useRouter: () => ({ refresh: () => {} }) }));
vi.mock("@/lib/auth/account", () => ({ appDb: null, requireAccount: async () => null, actorOf: () => null }));

const { ItemForm } = await import("@/app/app/[account]/setup/catalog/forms");
const { StepQuestions } = await import("@/app/app/[account]/setup/playbook/flow/step-questions");
const { flowStepEditor } = await import("@/lib/agent/flow-view");
const { defaultPlaybook } = await import("@/lib/agent/playbook");
const { PLAYBOOK_PARTS } = await import("@/lib/agent/playbook-parts");

const item = (o: Record<string, unknown> = {}) => ({
  itemId: "i1", sku: "SNS-200", name: "Sensor", description: "", kind: "product", unit: "device", unitCustom: {}, availabilityNote: "", active: true,
  plainName: "", valueLine: "", quoteQty: "", quoteQtyDefault: { product: "buyer", service: "one_per_order" }, ...o,
}) as never;

describe("product form: Quantity on a quote (Q8)", () => {
  it("a closed list of three, the label and hint; nothing stored sends the default as empty", () => {
    const html = renderToStaticMarkup(<ItemForm slug="s" d={item()} unitLanguages={["en"]} />);
    expect(html).toContain(">Quantity on a quote</label>");
    // The option the item follows when nothing is stored is marked "(default)" (here: a product, "The buyer says how many").
    for (const o of ["The buyer says how many (default)", "One per order", "One per site"]) expect(html).toContain(`>${o}</option>`);
    // The tag "The app enforces this" with the lock icon, next to the label.
    expect(html).toMatch(/>Quantity on a quote<\/label><span class="sas-pill pb-prices__kind" data-kind="enforced"[^>]*>.*?The app enforces this<\/span>/);
    expect(html).toContain("Who decides how many of this item go on a quote. The agent never puts a number on a quote that nobody gave.");
    expect(html).toMatch(/<option value="buyer" data-default="" selected="">The buyer says how many \(default\)<\/option>/);
    expect(html).toContain('<input type="hidden" name="quoteQty" value=""/>');
  });
  it("the default follows the catalog's rule; a stored value is shown and sent as stored", () => {
    expect(renderToStaticMarkup(<ItemForm slug="s" d={item({ quoteQtyDefault: { product: "one_per_site", service: "one_per_site" } })} unitLanguages={["en"]} />)).toMatch(/<option value="one_per_site" data-default="" selected="">One per site \(default\)<\/option>/);
    const html = renderToStaticMarkup(<ItemForm slug="s" d={item({ kind: "service", quoteQty: "buyer" })} unitLanguages={["en"]} />);
    expect(html).toMatch(/<option value="buyer" selected="">The buyer says how many<\/option>/);
    // A stored value does not move the mark: the default is still the one the item follows when nothing is stored.
    expect(html).toContain('<option value="one_per_order" data-default="">One per order (default)</option>');
    expect(html).toContain('<input type="hidden" name="quoteQty" value="buyer"/>');
  });
});

describe("a question's row: If the buyer does not answer (M1)", () => {
  const pb = defaultPlaybook("Polar", 500);
  const must = { ...pb, fields: pb.fields.map((f) => (f.key === "sites" ? { ...f, ifNoAnswer: "must_have" as const } : f)) } as Playbook;
  const hrefs = Object.fromEntries(PLAYBOOK_PARTS.map((p) => [p, `/x/${p}`])) as never;
  const render = (p: Playbook, takesCalls: boolean, open?: string) =>
    renderToStaticMarkup(<StepQuestions slug="s" step="understand" hrefs={hrefs} board={flowStepEditor(p as never, "understand").board!} takesCalls={takesCalls} {...(open ? { initial: { open } } : {})} />);
  it("the editor of a question needed for the quote: the two option cards, the default first and marked, the enforced tag", () => {
    const html = render(pb, false, "q.field.sites");
    expect(html).toMatch(/<legend class="sas-input-label pb-if-no-answer__legend">If the buyer does not answer <span class="sas-pill pb-prices__kind" data-kind="enforced"[^>]*>.*?The app enforces this<\/span><\/legend>/);
    expect(html).toContain('<label class="pb-prices__option" data-option="assume" data-on=""><input type="radio" name="ifNoAnswer" checked="" value="assume"/><span class="pb-prices__text"><span class="pb-prices__label">Quote on a stated assumption after two asks<span class="pb-muted" data-default=""> (default)</span></span></span></label>');
    expect(html).toContain('<label class="pb-prices__option" data-option="must_have"><input type="radio" name="ifNoAnswer" value="must_have"/><span class="pb-prices__text"><span class="pb-prices__label">Must have</span><span class="sas-small">No quote without it; the agent offers a call or hands over.</span></span></label>');
    expect(html.indexOf('data-option="assume"')).toBeLessThan(html.indexOf('data-option="must_have"'));
    expect(html).not.toContain('name="ifNoAnswer" class="sas-select"');
  });
  it("the open editor is inside its own row (q.field.sites), not the row above it", () => {
    // UX review: the open editor ("Number of sites") looked as if it were under "Business type". A list item's editor
    // takes its own row's place (EditRow: the label is for screen readers only), so the row above shows its header.
    const html = render(pb, false, "q.field.sites");
    const rows = html.split('<div role="listitem"').slice(1);
    const [business, sites] = [rows.find((r) => r.includes('data-q="q.field.business_type"'))!, rows.find((r) => r.includes('data-q="q.field.sites"'))!];
    expect(business).not.toContain("data-open");
    expect(business).not.toContain("<form");
    expect(sites).toContain('data-row="q.field.sites" data-open=""');
    expect(sites).toMatch(/<input class="sas-input pb-fit-name" id="pb-q\.field\.sites\.label"[^>]* name="label" value="Number of sites"\/>/);
    // And the other way round: opening Business type opens its own editor only.
    const other = render(pb, false, "q.field.business_type").split('<div role="listitem"').slice(1);
    expect(other.find((r) => r.includes('data-q="q.field.business_type"'))).toMatch(/value="Business type"/);
    expect(other.find((r) => r.includes('data-q="q.field.sites"'))).not.toContain("<form");
  });
  it("quiet by default; a Must have row says so, with the calls note only when the company takes calls", () => {
    expect(render(pb, true)).not.toContain("data-if-no-answer-read");
    expect(render(must, false)).toContain("data-if-no-answer-read");
    expect(render(must, false)).not.toContain("data-calls-note");
    expect(render(must, false)).toContain(">If the buyer does not answer: Must have</span>");
    expect(render(must, true)).toContain("Chat only for now. A version with a Must have question can&#x27;t be made live while your company takes calls.");
  });
});
