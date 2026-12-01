import { t } from "@/lib/i18n";

/** The Simulation room's three tabs (`?tab=`; the room itself has none). */
export const PRACTICE_TABS = ["room", "progress", "sessions"] as const;
export type PracticeTab = (typeof PRACTICE_TABS)[number];

export const practiceTabOf = (v: string | undefined): PracticeTab => (v === "progress" || v === "sessions" ? v : "room");

/** A tab's URL on the room's route (`?s=<session>` links stay on the same route). */
export const practiceTabHref = (base: string, tab: PracticeTab) => (tab === "room" ? base : `${base}?tab=${tab}`);

/** The tab row under the page title: real links, the active one marked with aria-current; a scroll row when narrow. */
export function PracticeTabs({ base, active, sessions }: { base: string; active: PracticeTab; sessions: number }) {
  const tab = (id: PracticeTab, label: React.ReactNode) => (
    <a className="sas-tab" href={practiceTabHref(base, id)} aria-current={active === id ? "page" : undefined} data-practice-tab={id}>{label}</a>
  );
  return (
    <nav aria-label={t("practice.tabs.label")} className="sas-tabs sas-ptabs" data-practice-tabs="">
      {tab("room", t("practice.tabs.room"))}
      {tab("progress", t("practice.tabs.progress"))}
      {tab("sessions", <>{t("practice.tabs.sessions")}<span className="sas-ptabs__count"> · <span className="sas-num" data-practice-sessions-count="">{sessions}</span></span></>)}
    </nav>
  );
}
