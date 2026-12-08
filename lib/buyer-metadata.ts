/**
 * The <meta name="description"> of the buyer pages (chat, order form, lead
 * form, ...): a short line naming the seller in the page's own language, never
 * the platform's text (lib/site-metadata.ts SITE_DESCRIPTION, which the root
 * layout sets). Owner decision, 8 Dec.
 *
 * When the link is not valid or the seller is unknown, the description is
 * `null`: Next.js then replaces the inherited value and renders no tag at all.
 */
import { translator, type Locale, type MessageKey } from "@/lib/i18n";

export type BuyerPageKind = "chat" | "order_form" | "order_document" | "lead_form" | "privacy" | "sms_stop";

const KEYS: Record<BuyerPageKind, MessageKey> = {
  chat: "buyer.meta.chat",
  order_form: "buyer.meta.order_form",
  order_document: "buyer.meta.order_document",
  lead_form: "buyer.meta.lead_form",
  privacy: "buyer.meta.privacy",
  sms_stop: "buyer.meta.sms_stop",
};

/** "Chat with {company}" (and the page's other wordings) in `lang`; null without a company name. */
export function buyerDescription(kind: BuyerPageKind, lang: Locale, company: string | null | undefined): string | null {
  const name = company?.replace(/\s+/g, " ").trim();
  return name ? translator(lang)(KEYS[kind], { company: name }) : null;
}
