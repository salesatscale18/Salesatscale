"use client";

import { useFormStatus } from "react-dom";
import { Icon } from "@/components/sas/icon";
import { buttonClass } from "@/components/sas/primitives";
import { t } from "@/lib/i18n";
import { scorePracticeAction, sendPracticeMessageAction } from "./actions";

function Pending({ label, children, variant = "primary", icon }: { label: string; children: string; variant?: "primary" | "secondary"; icon: "send" | "check-circle" | "refresh-cw" }) {
  const { pending } = useFormStatus();
  return (
    <>
      {pending ? <span className="sas-small" role="status">{label}</span> : null}
      <button type="submit" className={buttonClass(variant)} disabled={pending}><Icon name={icon} />{children}</button>
    </>
  );
}

/** The person's message box. The buyer's turn runs on the server; the page reloads with the reply. */
export function PracticeComposer({ slug, sessionId, dir }: { slug: string; sessionId: string; dir: "ltr" | "rtl" }) {
  return (
    <form action={sendPracticeMessageAction} className="sas-stack-2" style={{ padding: 16, borderBlockStart: "1px solid var(--line)" }} data-practice-composer="">
      <input type="hidden" name="slug" value={slug} />
      <input type="hidden" name="sessionId" value={sessionId} />
      <label className="sas-input-label" htmlFor="practice-text">{t("practice.message")}</label>
      <textarea
        className="sas-textarea" id="practice-text" name="text" rows={2} required maxLength={4000} dir={dir} autoFocus
        onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }}
      />
      <div style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "flex-end" }}>
        <Pending label={t("practice.sending")} icon="send">{t("practice.send")}</Pending>
      </div>
    </form>
  );
}

/** Asks the buyer to answer the person's last line again (after a failed reply). */
export function PracticeRetry({ slug, sessionId }: { slug: string; sessionId: string }) {
  return (
    <form action={sendPracticeMessageAction} style={{ display: "flex", gap: 8, alignItems: "center" }} data-practice-retry="">
      <input type="hidden" name="slug" value={slug} />
      <input type="hidden" name="sessionId" value={sessionId} />
      <input type="hidden" name="retry" value="1" />
      <Pending label={t("practice.sending")} icon="refresh-cw" variant="secondary">{t("practice.retry")}</Pending>
    </form>
  );
}

/** "End and get scorecard", and its retry after a failed scorecard. */
export function PracticeScoreButton({ slug, sessionId, retry }: { slug: string; sessionId: string; retry: boolean }) {
  return (
    <form action={scorePracticeAction} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }} data-practice-score={retry ? "retry" : "end"}>
      <input type="hidden" name="slug" value={slug} />
      <input type="hidden" name="sessionId" value={sessionId} />
      <Pending label={t("practice.scoring")} icon="check-circle" variant={retry ? "primary" : "secondary"}>{t(retry ? "practice.score_retry" : "practice.end")}</Pending>
    </form>
  );
}
