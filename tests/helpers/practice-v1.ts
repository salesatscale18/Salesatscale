/**
 * Simulation room tests: a VERSION 1 session (one of the five fused buyers), as sessions started before the session
 * recipes are stored. New sessions are always version 2, so a test starts one and turns its snapshot into the version 1
 * persona the old code built (lib/practice/personas.ts buildPersona) with the old persona id.
 */
import { eq } from "drizzle-orm";
import { agentVersions, conversations, practiceSessions, sellerAccounts } from "@/db/schema";
import type { TestDb } from "./db";
import { buildPersona, PERSONA_TEMPLATES } from "@/lib/practice/personas";
import type { PracticePersonaId } from "@/lib/practice/types";

export async function asVersion1(db: TestDb, sessionId: string, templateId: PracticePersonaId) {
  const [s] = await db.select().from(practiceSessions).where(eq(practiceSessions.id, sessionId));
  const [conv] = await db.select().from(conversations).where(eq(conversations.id, s.conversationId));
  const [version] = await db.select().from(agentVersions).where(eq(agentVersions.id, conv.agentVersionId));
  const [account] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, s.accountId));
  const persona = buildPersona(PERSONA_TEMPLATES[templateId], { account, playbook: version.playbook, catalog: null, language: s.language });
  await db.update(practiceSessions).set({ persona, personaId: templateId }).where(eq(practiceSessions.id, sessionId));
  return persona;
}
