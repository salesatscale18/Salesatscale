/**
 * Names and faces for company buyers (lib/practice/company-buyers.ts): a pool of neutral first names (varied, none
 * tied to a product category, none of the five platform buyers' names) and a deterministic pick of a name and a look
 * from a seed, so the "Add a buyer" form is prefilled the same way for the same company and the analysis stage
 * (lib/practice/buyers-stage.ts) names its proposals reproducibly. Pure: no imports beyond the looks.
 */
import { COMPANY_LOOK_KEYS, type LookKey } from "./buyer-look";

export const BUYER_NAME_POOL = [
  "Alex", "Sam", "Lena", "Omar", "Yuki", "Carlos", "Ines", "Kofi", "Hana", "Mateo", "Zara", "Ravi",
  "Elena", "Jonah", "Amara", "Felix", "Leila", "Nikos", "Sofia", "Tariq", "Mira", "Lucas", "Aisha", "Erik",
  "Ana", "Rosa", "Idan", "Chloe", "Malik", "Greta",
] as const;

/** FNV-1a, 32-bit: a stable number from a string (not for security). */
export function seedHash(seed: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

const norm = (s: string) => s.trim().toLowerCase();

/**
 * `count` names and looks from the pool, starting at a place the seed decides, skipping names and looks already in
 * use (`taken`) while unused ones remain; then repeating. Company looks only (the five platform faces stay theirs).
 */
export function assignNamesAndLooks(
  count: number, seed: string, taken: { names?: readonly string[]; looks?: readonly string[] } = {},
): { name: string; look: LookKey }[] {
  const h = seedHash(seed);
  const usedNames = new Set((taken.names ?? []).map(norm));
  const usedLooks = new Set(taken.looks ?? []);
  const names = rotate([...BUYER_NAME_POOL], h % BUYER_NAME_POOL.length);
  const looks = rotate([...COMPANY_LOOK_KEYS], (h >>> 8) % COMPANY_LOOK_KEYS.length);
  const freeNames = [...names.filter((n) => !usedNames.has(norm(n))), ...names.filter((n) => usedNames.has(norm(n)))];
  const freeLooks = [...looks.filter((l) => !usedLooks.has(l)), ...looks.filter((l) => usedLooks.has(l))];
  return Array.from({ length: Math.max(0, count) }, (_, i) => ({ name: freeNames[i % freeNames.length], look: freeLooks[i % freeLooks.length] }));
}

function rotate<T>(list: T[], by: number): T[] {
  return [...list.slice(by), ...list.slice(0, by)];
}
