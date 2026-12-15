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
    for (const o of ["The buyer says how many", "One per order", "One per site"]) expect(html).toContain(`>${o}</option>`);
    expect(html).toContain("Who decides how many of this item go on a quote. The agent never puts a number on a quote that nobody gave.");
    expect(html).toMatch(/<option value="buyer" selected="">/);
    expect(html).toContain('<input type="hidden" name="quoteQty" value=""/>');
  });
  it("the default follows the catalog's rule; a stored value is shown and sent as stored", () => {
    expect(renderToStaticMarkup(<ItemForm slug="s" d={item({ quoteQtyDefault: { product: "one_per_site", service: "one_per_site" } })} unitLanguages={["en"]} />)).toMatch(/<option value="one_per_site" selected="">/);
    const html = renderToStaticMarkup(<ItemForm slug="s" d={item({ kind: "service", quoteQty: "buyer" })} unitLanguages={["en"]} />);
    expect(html).toMatch(/<option value="buyer" selected="">/);
    expect(html).toContain('<input type="hidden" name="quoteQty" value="buyer"/>');
  });
});

describe("a question's row: If the buyer does not answer (M1)", () => {
  const pb = defaultPlaybook("Polar", 500);
  const must = { ...pb, fields: pb.fields.map((f) => (f.key === "sites" ? { ...f, ifNoAnswer: "must_have" as const } : f)) } as Playbook;
  const hrefs = Object.fromEntries(PLAYBOOK_PARTS.map((p) => [p, `/x/${p}`])) as never;
  const render = (p: Playbook, takesCalls: boolean, open?: string) =>
    renderToStaticMarkup(<StepQuestions slug="s" step="understand" hrefs={hrefs} board={flowStepEditor(p as never, "understand").board!} takesCalls={takesCalls} {...(open ? { initial: { open } } : {})} />);
  it("the editor of a question needed for the quote has the two options, the default first", () => {
    const html = render(pb, false, "q.field.sites");
    expect(html).toContain(">If the buyer does not answer</label>");
    expect(html).toMatch(/<option value="assume" selected="">Quote on a stated assumption after two asks<\/option><option value="must_have">Must have: no quote without it; the agent offers a call or hands over<\/option>/);
  });
  it("quiet by default; a Must have row says so, with the calls note only when the company takes calls", () => {
    expect(render(pb, true)).not.toContain("data-if-no-answer-read");
    expect(render(must, false)).toContain("data-if-no-answer-read");
    expect(render(must, false)).not.toContain("data-calls-note");
    expect(render(must, true)).toContain("Chat only for now.");
  });
});
