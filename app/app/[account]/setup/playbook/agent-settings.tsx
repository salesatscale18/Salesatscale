"use client";

import { t } from "@/lib/i18n";
import { AGENT_SETTINGS } from "@/lib/agent/sales-settings";
import { saveAgentSettingsAction } from "./actions";
import { SettingsSection } from "./settings-section";

/**
 * The Agent screen's settings (group "agent", AGENT_SETTINGS: questions_per_message), in the shared settings section
 * (settings-section.tsx): said settings with "Write your own". `values`: the draft's resolved settings with the own
 * texts; `texts`: its own texts; `standard`: chat's sentence of the default option of each (what "Start from the
 * standard text" copies); `takesCalls`: the company takes calls (the calls note's rule). Saved through saveAgentSettingsAction (checked again on the server).
 */
export function AgentSettingsSection({ slug, values, texts, standard, labHref, takesCalls = false }: {
  slug: string; values: Record<string, string>; texts: Record<string, string>; standard: Record<string, string>; labHref: string; takesCalls?: boolean;
}) {
  return (
    <SettingsSection
      slug={slug} keys={AGENT_SETTINGS} values={values} texts={texts} standard={standard} labHref={labHref} takesCalls={takesCalls} save={saveAgentSettingsAction}
      head={{ id: "pb-agent-settings-h", title: t("playbook.settings.title"), sub: t("playbook.settings.sub") }} mark={{ section: "agent-settings", prefix: "settings" }}
    />
  );
}
