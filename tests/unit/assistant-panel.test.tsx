/**
 * Setup assistant UI: the side panel's cards (before/after, risk, Confirm / Edit / Discard, the form and Publish
 * links), the money one-by-one rule in the UI, view-only staff, the microphone slot, and the entry points.
 */
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/app/app/[account]/assistant-actions", () => ({
  openAssistantAction: vi.fn(), assistantStateAction: vi.fn(), confirmChangeAction: vi.fn(), confirmChangesAction: vi.fn(), discardChangeAction: vi.fn(),
}));
vi.mock("next/navigation", () => ({ usePathname: () => "/app/polar", useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }), useSearchParams: () => new URLSearchParams() }));

import { AssistantPanelView, type PanelViewProps } from "@/components/sas/assistant/panel";
import { TalkButton } from "@/components/sas/assistant/talk-button";
import { SideNav } from "@/components/sas/nav";
import { readTurnEvents } from "@/components/sas/assistant/chat-api";
import type { AssistantView, ChangeCardView, TurnEvent } from "@/lib/assistant/types";

const card = (over: Partial<ChangeCardView>): ChangeCardView => ({
  id: "c1", area: "prices", summary: "Door sensor ₪1,200 → ₪1,300", risk: "money", status: "proposed",
  before: { Item: "SENS-1", "One-time price": "₪1,200.00" }, after: { Item: "SENS-1", "One-time price": "₪1,300.00" },
  evidence: { from: "owner", quote: "The door sensor is now 1,300" }, error: null,
  formHref: "/app/polar/setup/price-lists/L1", publishHref: "/app/polar/setup/price-lists/L1", appliedAt: null, ...over,
});
const noop = () => {};
const props = (view: AssistantView | null, over: Partial<PanelViewProps> = {}): PanelViewProps => ({
  scope: "prices", view, pending: null, busy: false, error: null, draft: "", setDraft: noop, onSend: noop, onStop: noop, onClose: noop, onNew: noop,
  onConfirm: noop, onConfirmAll: noop, onDiscard: noop, onEdit: noop, ...over,
});
const html = (p: PanelViewProps) => renderToStaticMarkup(<AssistantPanelView {...p} />);

describe("assistant panel", () => {
  const view: AssistantView = {
    conversationId: "v1", scope: "prices", canConfirm: true,
    messages: [{ id: "m1", role: "user", text: "Door sensor is 1,300 now", at: "" }, { id: "m2", role: "assistant", text: "I made one card.", at: "" }],
    changes: [
      card({}),
      card({ id: "c2", area: "playbook", risk: "plain", summary: "Tone: friendly", before: { Tone: "Formal" }, after: { Tone: "Friendly" }, evidence: null, formHref: "/app/polar/setup/playbook", publishHref: "/app/polar/setup/test-lab" }),
      card({ id: "c3", area: "knowledge", risk: "plain", summary: "New fact", before: { Fact: null }, after: { Fact: "We install on Saturdays." }, evidence: null, publishHref: null }),
      card({ id: "c4", status: "confirmed", summary: "Hub ₪99 → ₪120" }),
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

  it("confirm all covers only the low-risk cards; money stays one by one", () => {
    const h = html(props(view));
    expect(h).toContain("Confirm all 2 low-risk changes");
  });

  it("a confirmed draft change links to the page's Publish; nothing publishes from the panel", () => {
    const h = html(props(view));
    expect(h).toContain("Saved to the draft. It goes live when you publish it.");
    expect(h).toMatch(/data-change="c4"[\s\S]*data-publish-link=""/);
    expect(h).not.toMatch(/<button[^>]*>[^<]*Publish/);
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

describe("entry points", () => {
  it("'Talk to change this' opens the panel scoped to the page", () => {
    expect(renderToStaticMarkup(<TalkButton scope="prices" />)).toContain('href="?talk=prices"');
  });
  it("the seller nav always has 'Change settings by talking'; the admin nav does not", () => {
    const seller = renderToStaticMarkup(<SideNav mode="seller" basePath="/app/polar" active="" user={{ name: "D", initials: "D" }} />);
    expect(seller).toMatch(/href="\?talk=all"[^>]*>[\s\S]*Change settings by talking/);
    expect(renderToStaticMarkup(<SideNav mode="admin" basePath="/sadmin" active="" user={{ name: "A", initials: "A" }} />)).not.toContain("talk=all");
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
