/**
 * Simulation room words shared by the server page and the client voice room (no imports beyond i18n and types, so the
 * browser bundle stays small).
 */
import { t } from "@/lib/i18n";
import type { PlatformObjectionKey } from "./objections";

/** An objection's name on the page: a platform sheet's short label, a company objection as written. */
export const objectionLabel = (o: { play: PlatformObjectionKey | null; says: string }): string => (o.play ? t(`practice.objection.${o.play}`) : o.says);
