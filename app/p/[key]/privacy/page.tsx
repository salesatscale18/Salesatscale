import type { Metadata } from "next";
import { cache } from "react";
import { notFound } from "next/navigation";
import { appDb } from "@/lib/auth/account";
import { translator, type Locale } from "@/lib/i18n";
import { chatNames } from "@/lib/simulator/service";
import { buyerDescription } from "@/lib/buyer-metadata";
import { brandVars } from "@/lib/simulator/rules";
import { pageByKey, privacyNotice } from "@/lib/lead-pages/service";
import { previewTokenValid } from "@/lib/lead-pages/tokens";
import "../lead-page.css";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ key: string }>; searchParams?: Promise<Record<string, string | string[] | undefined>> };
type Found = NonNullable<Awaited<ReturnType<typeof pageByKey>>>;

/**
 * The page's checks, once per request (generateMetadata and the page share them): the page behind the
 * key, a draft only with its preview token, and a privacy notice to show. Null when the page is a 404.
 */
const noticePage = cache(async (key: string, previewToken: string) => {
  const found = await pageByKey(appDb, key);
  if (!found) return null;
  if (found.page.status === "draft" && !previewTokenValid(previewToken, found.page.id, new Date())) return null;
  const notice = await privacyNotice(appDb, found.page);
  return notice ? { ...found, notice } : null;
});
const namesFor = cache((account: Found["account"], lang: Locale) => chatNames(appDb, account, lang));
const previewOf = async (searchParams: Props["searchParams"]) => {
  const sp = (await searchParams) ?? {};
  return typeof sp.preview === "string" ? sp.preview : "";
};

/** "Privacy notice of {seller}" in the form's language; no description at all for a wrong key. */
export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const { key } = await params;
  const found = await noticePage(key, await previewOf(searchParams));
  const lang: Locale = found?.page.language === "he" ? "he" : "en";
  const seller = found ? (await namesFor(found.account, lang)).seller : null;
  return { title: "Privacy notice", description: buyerDescription("privacy", lang, seller), robots: { index: false, follow: false } };
}

/**
 * The privacy notice behind a lead form's consent line: the market's
 * `privacy_notice` legal section in the form's language (lib/markets/legal.ts
 * marketLegal). A draft page's notice needs the preview token, like the form.
 */
export default async function LeadPagePrivacy({ params, searchParams }: Props) {
  const { key } = await params;
  const previewToken = await previewOf(searchParams);
  const found = await noticePage(key, previewToken);
  if (!found) notFound();
  const { page, account, brandColor, notice } = found;
  const lang: Locale = page.language === "he" ? "he" : "en";
  const tr = translator(lang);
  const seller = (await namesFor(account, lang)).seller;
  return (
    <div className="lp-root lp-root--form" lang={lang} dir={lang === "he" ? "rtl" : "ltr"} style={brandVars(brandColor)}>
      <main className="lp-page">
        <div className="lp-body">
          <p className="lp-note" style={{ textAlign: "start" }}><bdi>{seller}</bdi></p>
          <h1 className="lp-title">{notice.title}</h1>
          <p className="lp-legal" dir="auto">{notice.body}</p>
          <a className="lp-link" href={`/p/${page.publicKey}${previewToken ? `?preview=${encodeURIComponent(previewToken)}` : ""}`}>{tr("buyer.lp.privacy.back")}</a>
        </div>
      </main>
    </div>
  );
}
