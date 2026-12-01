/** The page's anchor of one catalogue entry's row (`play:too_expensive` → `objection-play-too_expensive`). */
export const objectionAnchor = (key: string) => `objection-${key.replace(/[^a-z0-9_]/gi, "-")}`;
