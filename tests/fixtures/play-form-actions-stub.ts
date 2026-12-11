/** Stand-in for the play page's server action in tests/fixtures/play-card-counter-harness.tsx: nothing is saved. */
export type PlayFormState = { status: "idle" };
export async function savePlayAction(): Promise<PlayFormState> {
  return { status: "idle" };
}
