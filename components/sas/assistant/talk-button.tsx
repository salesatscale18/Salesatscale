/**
 * "Talk to change this" in a setup or settings page header (design note section 3): a plain link that opens the
 * assistant panel scoped to the page ("?talk=<scope>", read by the panel in the account layout).
 */
import { t } from "@/lib/i18n";
import { TALK_PARAM, type AssistantScope } from "@/lib/assistant/types";
import { Icon } from "../icon";
import { buttonClass } from "../primitives";
import "./assistant.css";

export const talkHref = (scope: AssistantScope) => `?${TALK_PARAM}=${scope}`;

export function TalkButton({ scope }: { scope: AssistantScope }) {
  return (
    <a className={`${buttonClass("secondary", "sm")} sas-talk-btn`} href={talkHref(scope)} data-talk={scope} aria-haspopup="dialog">
      <Icon name="message-square" />{t("assistant.talk_button")}
    </a>
  );
}
