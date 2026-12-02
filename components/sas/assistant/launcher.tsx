"use client";

/**
 * The assistant's one entry point (owner feedback, 1 Dec: less dominant, a helper for everything): a small round
 * button in the bottom corner of every account page. It opens the panel scoped to the page the owner is on
 * (scopeForPath: a settings page opens its own scope, any other page "all"). A plain link without JS; with JS it
 * opens the panel without reloading the page. Hidden while the panel is open.
 */
import type { MouseEvent } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { t } from "@/lib/i18n";
import { scopeForPath, TALK_PARAM } from "@/lib/assistant/types";
import { Icon } from "../icon";
import "./assistant.css";

/** The launcher's link: the current page and its query, plus ?talk=<scope>. */
export function launcherHref(pathname: string, search: string, slug: string): string {
  const q = new URLSearchParams(search);
  q.set(TALK_PARAM, scopeForPath(pathname, slug));
  return `${pathname}?${q}`;
}

export function AssistantLauncher({ slug }: { slug: string }) {
  const pathname = usePathname();
  const params = useSearchParams();
  const router = useRouter();
  if (params.get(TALK_PARAM) !== null) return null;
  const href = launcherHref(pathname, params.toString(), slug);
  const open = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    router.replace(href, { scroll: false });
  };
  return (
    <a
      className="sas-asst-launch" href={href} onClick={open} aria-haspopup="dialog" title={t("assistant.launcher.hint")}
      data-launcher={scopeForPath(pathname, slug)}
    >
      <Icon name="sparkles" />
      <span className="sas-asst-launch__text">{t("assistant.launcher")}</span>
    </a>
  );
}
