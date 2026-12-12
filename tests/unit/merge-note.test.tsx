/**
 * The review item says what merging it does to the playbook: the text it
 * replaces (approved on its own), that it will not fit, that the playbook
 * already says it, and that an earlier analysis left it open.
 */
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/app/app/[account]/setup/playbook/draft/actions", () => ({ decideSuggestionAction: async () => {}, editSuggestionAction: async () => {} }));
const { SuggestionItem } = await import("@/app/app/[account]/setup/playbook/draft/suggestion");
type Props = Parameters<typeof SuggestionItem>[0];

const item = (status: string, payload: Record<string, unknown>) => ({ id: "s1", kind: payload.kind, status, payload, evidence: [] }) as unknown as Props["s"];
const html = (s: Props["s"], extra: Partial<Props>) =>
  renderToStaticMarkup(<SuggestionItem s={s} slug="polar" back="draft" editing={false} links={new Map()} calls={0} editHref="/e" cancelHref="/c" {...extra} />);
const tone = { kind: "tone", text: "Warm and short", textHe: "" };

describe("what merging a suggestion does, said on the item", () => {
  it("shows the text a suggestion replaces and marks it as approved alone", () => {
    const out = html(item("suggested", tone), { outcome: { result: "replaces", before: "Formal and detailed" } });
    expect(out).toContain('data-merge="replaces"');
    expect(out).toContain("Replaces your current text:");
    expect(out).toContain("Formal and detailed");
    expect(out).toContain("approved on its own");
    expect(out).toContain('data-risk="alone"');
  });

  it("names the objection whose answer it replaces", () => {
    const objection = { kind: "objection", objection: "Too expensive", objectionHe: "", answer: "Value first.", answerHe: "", outcome: "" };
    const out = html(item("suggested", objection), { outcome: { result: "replaces", before: "Seller answer", target: "Too expensive" } });
    expect(out).toContain("Replaces your current answer to");
    expect(out).toContain("Seller answer");
  });

  it("says when an item will not fit, also once accepted", () => {
    const never = { kind: "never", rule: "promise dates", ruleHe: "" };
    expect(html(item("accepted", never), { outcome: { result: "full", limit: 20 } })).toContain("Will not fit: this list is at its limit of 20.");
    expect(html(item("suggested", never), { outcome: { result: "too_big" } })).toContain('data-merge="too_big"');
    expect(html(item("suggested", never), { outcome: { result: "same" } })).toContain("Your playbook already says this.");
  });

  it("says nothing for a plain addition or a removed item, and marks a carried item", () => {
    expect(html(item("suggested", tone), { outcome: { result: "added" } })).not.toContain("data-merge");
    expect(html(item("rejected", tone), { outcome: { result: "replaces", before: "x" } })).not.toContain("data-merge");
    expect(html(item("suggested", tone), {})).not.toContain("data-carried");
    expect(html(item("suggested", tone), { carried: true })).toContain("From an earlier analysis");
  });
});
