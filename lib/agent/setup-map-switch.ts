/**
 * The setup map (Setup · Playbook › Conversation flow › Map): the server switch. Read on the server only. Off unless
 * SETUP_MAP_ENABLED is "1": then Conversation flow shows no Steps | Map switch and `view=map` falls back to Steps, so
 * the page is exactly the one without the map. The map ships in stages behind it (owner, 15 Dec 2026).
 */
export function setupMapEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.SETUP_MAP_ENABLED?.trim() === "1";
}
