/**
 * The Overview's "Minimum to go live" block (owner, 6 Dec 2026: "too much text"): one quiet count line that is a fold
 * button; the open essentials with their times, "Later is fine" and the assistant line stay hidden until opened.
 * All done: the all-done line alone. The Go live page's summary is unchanged. Rendered on the server, as first shown.
 */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { goLiveChecks, type GoLiveInput } from "@/lib/accounts/go-live";
import { essentialsOf } from "@/lib/accounts/essentials";
import { EssentialsSummary, OverviewEssentials } from "@/app/app/[account]/setup/go-live/essentials";
import { essentialsFoldKey, storedOpen } from "@/app/app/[account]/setup/go-live/essentials-fold";

const ready: GoLiveInput = {
  company: { legalName: "Polar Monitoring Ltd", companyId: "51-555012-3", supportContact: "support@polar.test" },
  catalog: { version: 4, activeItems: 5 },
  homePricesLive: true,
  liveAgentVersion: 2,
  approvedFacts: 12,
  languages: ["en"],
  legalLanguages: ["en"],
  payments: { card: true, bankTransfer: false, bankDetails: null },
  testConversations: 3,
};
const base = "/app/polar";
const assistant = <span className="sas-small" data-setup-assistant="">Prefer to talk it through? <a href="?talk=all">Ask the AI helper</a></span>;
// Two open essentials (price list, order form languages) and WhatsApp left for later.
const someLeft = essentialsOf(goLiveChecks({ ...ready, homePricesLive: false, legalLanguages: [] }), { sourcesDone: true });
const allDone = essentialsOf(goLiveChecks(ready), { sourcesDone: true });

const overview = (e = someLeft, defaultOpen?: boolean) =>
  renderToStaticMarkup(<OverviewEssentials essentials={e} base={base} slug="polar" extra={assistant} defaultOpen={defaultOpen} />);
/** The markup of the fold's body (the element with the button's aria-controls id). */
const body = (html: string) => {
  const id = html.match(/aria-controls="([^"]+)"/)![1];
  return html.slice(html.indexOf(`id="${id}"`) - 5);
};
const text = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'");

describe("Overview essentials fold", () => {
  it("shows only the count line, as a closed fold button, by default", () => {
    const html = overview();
    expect(someLeft).toMatchObject({ done: 6, total: 8 });
    const button = html.match(/<button[^>]*>[\s\S]*?<\/button>/)![0];
    expect(button).toContain('aria-expanded="false"');
    expect(text(button)).toBe("6 of 8 essentials done, about 10 min left");
    expect(html).toContain('data-essentials="6/8"');
    // Everything the owner named sits in the hidden body, after the button.
    const b = body(html);
    expect(b).toMatch(/^<div id="[^"]+" class="sas-ess-fold__body" hidden="">/);
    for (const s of ["Price list live", "about 5 min", "Later is fine", "Prefer to talk it through?", "Ask the AI helper"]) {
      expect(text(b)).toContain(s);
      expect(text(html.slice(0, html.indexOf(b)))).not.toContain(s);
    }
    expect(b).toContain('data-essential="prices"');
    expect(b).toContain('data-later-fine=""');
    expect(b).toContain('data-optional="whatsapp"');
    expect(b).toContain('data-setup-assistant=""');
  });

  it("the card's one count (owner: \"Essentials only\"): an essentials bar just above the line, decorative", () => {
    const html = overview();
    // 6 of 8 = 75%; aria-hidden, the line says the same in words.
    expect(html).toMatch(/^<span class="sas-progress" aria-hidden="true"><span class="sas-progress__fill" style="width:75%"><\/span><\/span><div class="sas-ess-fold"/);
    expect(html.match(/sas-progress"/g)).toHaveLength(1);
    expect(text(html)).not.toMatch(/steps done/);
    // Open or closed, the bar stays put above the fold.
    expect(overview(someLeft, true)).toMatch(/^<span class="sas-progress" aria-hidden="true">/);
  });

  it("open, the same links show below the count line", () => {
    const html = overview(someLeft, true);
    expect(html).toContain('aria-expanded="true"');
    const b = body(html);
    expect(b).not.toContain('hidden=""');
    expect(b).toContain(`href="${base}/setup/price-lists"`);
    expect(b).toContain(`href="${base}/settings?section=whatsapp"`);
    expect(b).toContain('href="?talk=all"');
  });

  it("all essentials done: the all-done line alone, no fold and no bar", () => {
    const html = overview(allDone);
    expect(text(html)).toBe("All 8 essentials done. You can go live.");
    expect(html).not.toContain("sas-progress");
    expect(html).not.toContain("<button");
    expect(html).not.toContain("aria-expanded");
    expect(html).not.toContain("data-setup-assistant");
  });

  it("remembers the choice per account; anything unreadable keeps the default", () => {
    expect(essentialsFoldKey("polar")).toBe("sas.overview.essentials.polar");
    expect(storedOpen("1", false)).toBe(true);
    expect(storedOpen("0", true)).toBe(false);
    expect(storedOpen(null, false)).toBe(false);
    expect(storedOpen("garbage", false)).toBe(false);
  });

  it("the Go live page's summary is unchanged: no fold, the line and Later is fine in plain view", () => {
    const html = renderToStaticMarkup(<EssentialsSummary essentials={someLeft} base={base} showOpen={false} />);
    expect(html).not.toContain("<button");
    expect(html).not.toContain("sas-progress");
    expect(html).not.toContain('hidden=""');
    expect(html).toMatch(/^<div class="sas-stack-2" style="gap:6px" data-essentials="6\/8" data-minutes-left="10"><strong data-essentials-line="">6 of 8 essentials done, about 10 min left<\/strong><span class="sas-small" data-later-fine="">/);
    expect(html).not.toContain("data-essential=");
    // With the open list (the default), the list comes between the line and Later is fine, as before.
    const full = renderToStaticMarkup(<EssentialsSummary essentials={someLeft} base={base} />);
    expect(full.indexOf('data-essential="prices"')).toBeGreaterThan(full.indexOf("data-essentials-line"));
    expect(full.indexOf('data-essential="prices"')).toBeLessThan(full.indexOf("data-later-fine"));
  });
});
