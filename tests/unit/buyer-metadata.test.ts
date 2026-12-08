import { describe, expect, it, vi } from "vitest";
import { buyerDescription, type BuyerPageKind } from "@/lib/buyer-metadata";
import { SITE_DESCRIPTION } from "@/lib/site-metadata";

vi.mock("@clerk/nextjs/server", () => ({ auth: async () => ({}) }));
vi.mock("@clerk/nextjs", () => ({ SignOutButton: () => null }));
vi.mock("@/lib/ensure-user", () => ({ ensureUser: async () => null }));
vi.mock("@/lib/auth/account", () => ({ appDb: null, verifiedEmails: async () => [] }));
vi.mock("@/components/sas/root", () => ({ SasRoot: () => null }));

describe("buyer page descriptions (owner, 8 Dec)", () => {
  it("names the seller in the page's language, one wording per page", () => {
    const en: Record<BuyerPageKind, string> = {
      chat: "Chat with Polar",
      order_form: "Order form from Polar",
      order_document: "Order from Polar",
      lead_form: "Contact Polar",
      privacy: "Privacy notice of Polar",
      sms_stop: "Messages from Polar",
    };
    const he: Record<BuyerPageKind, string> = {
      chat: "צ׳אט עם פולאר",
      order_form: "טופס הזמנה מ־פולאר",
      order_document: "הזמנה מ־פולאר",
      lead_form: "יצירת קשר עם פולאר",
      privacy: "הודעת הפרטיות של פולאר",
      sms_stop: "הודעות מ־פולאר",
    };
    for (const kind of Object.keys(en) as BuyerPageKind[]) {
      expect(buyerDescription(kind, "en", " Polar ")).toBe(en[kind]);
      expect(buyerDescription(kind, "he", "פולאר")).toBe(he[kind]);
    }
  });

  it("is null without a company name (Next then renders no description, not the root layout's)", () => {
    expect(buyerDescription("chat", "en", null)).toBeNull();
    expect(buyerDescription("chat", "en", undefined)).toBeNull();
    expect(buyerDescription("lead_form", "he", "  ")).toBeNull();
  });

  it("the buyer routes' layouts clear the root layout's description (what a wrong link's 404 keeps)", async () => {
    const layouts = [await import("@/app/chat/layout"), await import("@/app/f/layout"), await import("@/app/h/layout"), await import("@/app/p/layout")];
    for (const l of layouts) expect(l.metadata).toEqual({ description: null });
  });

  it("the invitation page (team members, not buyers) clears the platform's description", async () => {
    const { metadata } = await import("@/app/invite/[token]/page");
    expect(metadata.description).toBeNull();
    expect("description" in metadata).toBe(true);
    expect(JSON.stringify(metadata)).not.toContain(SITE_DESCRIPTION);
  });
});
