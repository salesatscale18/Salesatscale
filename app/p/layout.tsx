import type { Metadata } from "next";

/**
 * Buyer pages (lib/buyer-metadata.ts): no description from the root layout. Each page sets its own
 * ("Chat with {seller}", ...); this one applies where the page's own does not, e.g. the 404 of a
 * wrong link, which keeps only the layouts' metadata. null renders no description tag at all.
 */
export const metadata: Metadata = { description: null };

export default function BuyerLayout({ children }: { children: React.ReactNode }) {
  return children;
}
