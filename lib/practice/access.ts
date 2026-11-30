/**
 * Who may use the Simulation room (owner decision, 30 Nov 2026): every member of an account whose room is on (a
 * super admin acting as the account too; membership is requireAccount's, lib/auth/account.ts). The room is on unless
 * the company turned it off in Settings › Simulation room (`seller_accounts.practice_room_off`, an opt-out). Off: the
 * page is notFound() and every action refuses, for everyone including super admins (the switch is the control).
 * Hiding the menu item is not the control.
 *
 * Whose sessions: a person sees and opens only their own (`practice_sessions.user_id`); a super admin sees all of
 * the account's. Checked on the server by the page and every action.
 */
export type PracticeAccess = "ok" | "off";

export function practiceAccess(account: { practiceRoomOff: boolean } | null | undefined): PracticeAccess {
  return account && !account.practiceRoomOff ? "ok" : "off";
}

/** The room is on for this account. */
export const practiceRoomOn = (account: { practiceRoomOff: boolean } | null | undefined): boolean => practiceAccess(account) === "ok";

/** A super admin (also when acting as the account) sees every session of the account; anyone else only their own. */
export const seesAllPracticeSessions = (user: { role: string }): boolean => user.role === "super_admin";

/** Whether this person may open (and act on) this session. */
export function maySeePracticeSession(user: { id: string; role: string }, session: { userId: string | null }): boolean {
  return seesAllPracticeSessions(user) || (!!session.userId && session.userId === user.id);
}
