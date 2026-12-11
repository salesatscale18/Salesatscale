/**
 * Assistant UI: the side panel's cards (before/after, risk, Confirm / Edit / Discard, the form and Publish
 * links, publish cards with where the live version is kept, "Publish now"), the money one-by-one rule in the UI,
 * view-only staff, the microphone slot, the setup greeting, and the one entry point: the launcher, scoped by route.
 */
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/app/app/[account]/assistant-actions", () => ({
  openAssistantAction: vi.fn(), assistantStateAction: vi.fn(), confirmChangeAction: vi.fn(), confirmChangesAction: vi.fn(), discardChangeAction: vi.fn(), proposePublishAction: vi.fn(),
}));
const nav = vi.hoisted(() => ({ pathname: "/app/polar", search: "" }));
vi.mock("next/navigation", () => ({ usePathname: () => nav.pathname, useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }), useSearchParams: () => new URLSearchParams(nav.search) }));

import { AssistantPanelView, type PanelViewProps } from "@/components/sas/assistant/panel";
import { AssistantLauncher, launcherHref } from "@/components/sas/assistant/launcher";
import { SideNav } from "@/components/sas/nav";
import { scopeForPath } from "@/lib/assistant/types";
import { readTurnEvents } from "@/components/sas/assistant/chat-api";
import type { AssistantView, ChangeCardView, TurnEvent } from "@/lib/assistant/types";

const card = (over: Partial<ChangeCardView>): ChangeCardView => ({
  id: "c1", area: "prices", summary: "Door sensor ₪1,200 → ₪1,300", risk: "money", status: "proposed",
  before: { Item: "SENS-1", "One-time price": "₪1,200.00" }, after: { Item: "SENS-1", "One-time price": "₪1,300.00" },
  evidence: { from: "owner", quote: "The door sensor is now 1,300" }, error: null,
  formHref: "/app/polar/setup/price-lists/L1", publishHref: "/app/polar/setup/price-lists/L1", appliedAt: null, publish: null, canPublishNext: false, ...over,
});
const noop = () => {};
const props = (view: AssistantView | null, over: Partial<PanelViewProps> = {}): PanelViewProps => ({
  scope: "prices", view, pending: null, busy: false, error: null, draft: "", setDraft: noop, onSend: noop, onStop: noop, onClose: noop, onNew: noop,
  onConfirm: noop, onConfirmAll: noop, onDiscard: noop, onEdit: noop, ...over,
});
const html = (p: PanelViewProps) => renderToStaticMarkup(<AssistantPanelView {...p} />);

describe("assistant panel", () => {
  const view: AssistantView = {
    conversationId: "v1", scope: "prices", canConfirm: true, greeting: null,
    messages: [{ id: "m1", role: "user", text: "Door sensor is 1,300 now", at: "" }, { id: "m2", role: "assistant", text: "I made one card.", at: "" }],
    changes: [
      card({}),
      card({ id: "c2", area: "playbook", risk: "plain", summary: "Tone: friendly", before: { Tone: "Formal" }, after: { Tone: "Friendly" }, evidence: null, formHref: "/app/polar/setup/playbook", publishHref: "/app/polar/setup/test-lab" }),
      card({ id: "c3", area: "knowledge", risk: "plain", summary: "New fact", before: { Fact: null }, after: { Fact: "We install on Saturdays." }, evidence: null, publishHref: null }),
      card({ id: "c4", status: "confirmed", summary: "Hub ₪99 → ₪120", canPublishNext: true }),
    ],
  };

  it("shows the page's opening line, the conversation and each card with before and after", () => {
    const h = html(props(view));
    expect(h).toContain("What do you want to change in your prices?");
    expect(h).toContain("Door sensor is 1,300 now");
    expect(h).toContain('data-change="c1"');
    expect(h).toMatch(/₪1,200\.00<\/td><td class="sas-asst-diff__new">₪1,300\.00/);
    expect(h).toContain("From your words: “The door sensor is now 1,300”");
    expect(h).toContain("Money · confirm on its own");
    expect(h).toContain('href="/app/polar/setup/price-lists/L1"');
    for (const a of ["data-confirm=\"c1\"", "data-edit=\"c1\"", "data-discard=\"c1\""]) expect(h).toContain(a);
  });

  it("a card that removes something is marked, on the Sources area too, and is not part of confirm all", () => {
    const del = card({ id: "d1", area: "sources", risk: "remove", summary: "Delete the source Old FAQ", before: { Source: "Old FAQ (note)" }, after: { Source: null }, evidence: null, publishHref: null });
    const h = html(props({ ...view, changes: [del, ...view.changes.filter((c) => c.risk === "plain")] }));
    expect(h).toContain('data-risk-tag="remove"');
    expect(h).toContain("Removes · confirm on its own");
    expect(h).toContain(">Sources<");
    expect(h).toContain("Confirm all 2 low-risk changes");
  });

  it("confirm all covers only the low-risk cards; money stays one by one", () => {
    const h = html(props(view));
    expect(h).toContain("Confirm all 2 low-risk changes");
  });

  it("a confirmed draft change offers 'Publish now' (a publish card) and the page's Publish", () => {
    const h = html(props(view, { onPublishNext: noop }));
    expect(h).toContain("Saved to the draft. It goes live when you publish it.");
    expect(h).toMatch(/data-change="c4"[\s\S]*data-publish-next="c4"[\s\S]*data-publish-link=""/);
    // Without the handler (or for staff) there is no button, only the link.
    expect(html(props(view))).not.toContain("data-publish-next");
    expect(html(props({ ...view, canConfirm: false }, { onPublishNext: noop }))).not.toContain("data-publish-next");
  });

  it("a publish card shows what goes live, where the live version is kept, and is confirmed on its own", () => {
    const pub = card({
      id: "p1", summary: "Publish the price list", before: { "Live version": "v1", "SENS-1 · one-time": "₪1,200.00" }, after: { "Live version": "v2 (Main)", "SENS-1 · one-time": "₪1,300.00" },
      evidence: null, publishHref: null, publish: { kind: "prices", pageHref: "/app/polar/setup/price-lists/L1", rollback: "history" },
    });
    const h = html(props({ ...view, changes: [card({ id: "c4", status: "confirmed", canPublishNext: true }), pub] }, { onPublishNext: noop }));
    expect(h).toContain("Publishing makes the draft live.");
    expect(h).toMatch(/v1<\/td><td class="sas-asst-diff__new">v2 \(Main\)/);
    expect(h).toMatch(/data-rollback="history"[^>]*>The version live now is kept in this list(&#x27;|')s history/);
    expect(h).toContain("Confirm and publish");
    expect(h).toContain("Money · confirm on its own");
    // A later publish card for the same draft: no second "Publish now".
    expect(h).not.toContain('data-publish-next="c4"');
    const done = html(props({ ...view, changes: [{ ...pub, status: "confirmed" }] }));
    expect(done).toContain("Published. It is live now.");
    const agent = html(props({ ...view, changes: [{ ...pub, area: "playbook", publish: { kind: "agent", pageHref: "/app/polar/setup/test-lab", rollback: "agent" } }] }));
    expect(agent).toMatch(/You can make it live again from <a href="\/app\/polar\/setup\/test-lab">Versions and test lab/);
  });

  it("in setup, the first line is the code-built greeting instead of the page's opening line", () => {
    const h = html(props({ ...view, greeting: "Before you can go live, this is missing: a live price list." }, { greeting: "Before you can go live, this is missing: a live price list." }));
    expect(h).toContain("Before you can go live, this is missing: a live price list.");
    expect(h).not.toContain("What do you want to change in your prices?");
    expect(h).toMatch(/<h2[^>]*>AI helper<\/h2>/);
  });

  it("platform staff see the cards but cannot confirm or type", () => {
    const h = html(props({ ...view, canConfirm: false }));
    expect(h).toContain("You are viewing as platform staff");
    expect(h).toMatch(/<button[^>]*disabled=""[^>]*data-confirm="c1"/);
    expect(h).not.toContain("data-confirm-all");
    expect(h).toMatch(/<textarea[^>]*disabled=""/);
  });

  it("has the microphone slot in the composer and a Stop button while a turn runs", () => {
    expect(html(props(view))).toContain('data-mic-slot=""');
    const busy = html(props(view, { busy: true, pending: { text: "raise prices", reply: "Reading your prices." } }));
    expect(busy).toContain('data-assistant-stop=""');
    expect(busy).toContain("Reading your prices.");
  });
});

describe("the launcher (the one entry point)", () => {
  it("derives the panel's scope from the route: a settings page opens its own scope, any other page 'all'", () => {
    const cases: [string, string][] = [
      ["/app/polar", "all"], ["/app/polar/leads", "all"], ["/app/polar/leads/abc", "all"], ["/app/polar/orders", "all"], ["/app/polar/conversations", "all"],
      ["/app/polar/setup/company", "company"], ["/app/polar/setup/sources", "sources"], ["/app/polar/setup/knowledge", "knowledge"],
      ["/app/polar/setup/catalog", "catalog"], ["/app/polar/setup/price-lists", "prices"], ["/app/polar/setup/price-lists/L1", "prices"],
      ["/app/polar/setup/playbook/plays/too_expensive", "playbook"], ["/app/polar/setup/order-form", "order-form"], ["/app/polar/setup/go-live", "go-live"],
      ["/app/polar/setup/test-lab", "all"], ["/app/polar/settings", "settings"], ["/app/polar/markets", "markets"], ["/app/polar/lead-pages/x", "lead-pages"],
      ["/app/polarx/setup/company", "all"], ["/app/other/setup/company", "all"],
    ];
    for (const [path, scope] of cases) expect([path, scopeForPath(path, "polar")]).toEqual([path, scope]);
  });

  it("is one small link that keeps the page and its query, and hides while the panel is open", () => {
    expect(launcherHref("/app/polar/setup/price-lists/L1", "tab=draft", "polar")).toBe("/app/polar/setup/price-lists/L1?tab=draft&talk=prices");
    nav.pathname = "/app/polar/orders"; nav.search = "tab=orders";
    const h = renderToStaticMarkup(<AssistantLauncher slug="polar" />);
    expect(h).toMatch(/<a class="sas-asst-launch" href="\/app\/polar\/orders\?tab=orders&amp;talk=all"[^>]*data-launcher="all"/);
    expect(h).toContain(">AI helper</span>");
    nav.search = "talk=all";
    expect(renderToStaticMarkup(<AssistantLauncher slug="polar" />)).toBe("");
    nav.pathname = "/app/polar"; nav.search = "";
  });

  it("the nav has no assistant block any more", () => {
    const seller = renderToStaticMarkup(<SideNav mode="seller" basePath="/app/polar" active="" user={{ name: "D", initials: "D" }} />);
    expect(seller).not.toContain("talk=");
    expect(seller).not.toContain("Change settings by talking");
  });
});

describe("streamed turn events", () => {
  it("reads newline-delimited events split across chunks", async () => {
    const enc = new TextEncoder();
    const parts = ['{"type":"text_delta","text":"Hi"}\n{"type":"chan', 'ge","card":{"id":"c1"}}\n', '{"type":"done","reply":"Hi","spoken":"Hi","language":"en","changeIds":["c1"]}\n'];
    const body = new ReadableStream<Uint8Array>({ start(c) { for (const p of parts) c.enqueue(enc.encode(p)); c.close(); } });
    const got: TurnEvent[] = [];
    await readTurnEvents(body, (e) => got.push(e));
    expect(got.map((e) => e.type)).toEqual(["text_delta", "change", "done"]);
  });
});
