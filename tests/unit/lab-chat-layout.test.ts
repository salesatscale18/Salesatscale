/**
 * Test lab chat layout (owner, 29 Nov 2026: the message box was not on screen before scrolling): the chat card is at
 * most the viewport's height, the conversation scrolls inside it, the composer is sticky at the card's bottom, and
 * opening a chat shows the latest message with the card in view.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { showLatest } from "@/app/app/[account]/setup/test-lab/scroll-end";

const css = fs.readFileSync(path.join(process.cwd(), "components/sas/sas.css"), "utf8");
const page = fs.readFileSync(path.join(process.cwd(), "app/app/[account]/setup/test-lab/page.tsx"), "utf8");
const composer = fs.readFileSync(path.join(process.cwd(), "app/app/[account]/setup/test-lab/composer.tsx"), "utf8");
const rule = (selector: string) => {
  const i = css.indexOf(`${selector} {`);
  expect(i, selector).toBeGreaterThanOrEqual(0);
  return css.slice(i, css.indexOf("}", i));
};

describe("test lab chat layout", () => {
  it("the card fits the viewport; the conversation takes the rest and scrolls inside", () => {
    expect(rule(".lab-chat")).toMatch(/display: flex; flex-direction: column; max-height: calc\(100dvh/);
    expect(rule(".lab-chat .sas-chat")).toMatch(/flex: 1 1 auto; min-height: \d+px;[^}]*overflow-y: auto/);
  });

  it("the composer is sticky at the card's bottom, and the card does not hide overflow (that would stop sticky)", () => {
    expect(rule(".lab-chat .lab-composer")).toMatch(/position: sticky; bottom: 0/);
    expect(composer).toContain('className="sas-stack-2 lab-composer"');
    expect(page).toMatch(/lab-chat"} aria-labelledby="lab-chat-h" style=\{\{ overflow: "clip" \}\}/);
    expect(page).not.toMatch(/lab-chat"[^\n]*overflow: [^\n]*"hidden"/);
  });

  it("opening a chat goes to the latest message and scrolls the card into view only when it is off screen", () => {
    const pane = { scrollTop: 0, scrollHeight: 2400 };
    const calls: ScrollIntoViewOptions[] = [];
    const card = (top: number, bottom: number) => ({ getBoundingClientRect: () => ({ top, bottom }), scrollIntoView: (o?: ScrollIntoViewOptions) => { calls.push(o ?? {}); } });
    expect(showLatest(card(400, 1000), pane, 720)).toBe("shown");
    expect(pane.scrollTop).toBe(2400);
    expect(calls).toEqual([{ block: "nearest" }]);
    expect(showLatest(card(20, 700), { scrollTop: 0, scrollHeight: 10 }, 720)).toBe("in_view");
    expect(calls).toHaveLength(1);
    expect(showLatest(null, pane, 720)).toBeNull();
  });
});
