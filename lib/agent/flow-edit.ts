/**
 * Conversation flow edits (steps manager WP2): the server switch. Read on the server only (pages and actions): with it
 * off, the Conversation flow screen is the read-only screen, the step editor's route answers 404 and the save actions
 * refuse. Off by default, and off in production until the proof run (WP3).
 */
export function flowEditEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.FLOW_EDIT_ENABLED?.trim() === "1";
}
