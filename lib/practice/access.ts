/**
 * Who may use the Simulation room (owner decision, phase 1): platform admins only (role super_admin, also when
 * acting as an account; lib/auth/account.ts requireAccount). The page calls notFound() otherwise and every server
 * action checks again; hiding the menu item is not the control.
 */
export type PracticeAccess = "ok" | "not_admin";

export function practiceAccess(user: { role: string } | null | undefined): PracticeAccess {
  return user?.role === "super_admin" ? "ok" : "not_admin";
}

export const mayPractise = (user: { role: string } | null | undefined): boolean => practiceAccess(user) === "ok";
