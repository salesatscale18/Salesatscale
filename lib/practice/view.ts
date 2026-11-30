/**
 * What the Simulation room's session views show of a session's buyer, from its snapshot (version 2 recipe or version 1
 * persona): the name, the face (neutral while the character is hidden), the type line, the brief. Pure, so the page,
 * the voice room and their tests share it. The words are the page's (i18n); this returns data.
 */
import type { CharacterId, CharacterLevel, PracticeDifficulty, PracticeSnapshot, Stance } from "./types";
import { isRecipe } from "./types";
import { CHARACTERS } from "./characters";
import { snapshotLookId } from "./buyer-look";
import { personaName, personaTemplate } from "./personas";
import { platformKeyOf, type PlatformObjectionKey } from "./objections";
import { recipeStart } from "./recipe";

/** One objection as the views name it: a platform sheet by its play (the page's label), a company one by its text. */
export type ObjectionView = { key: string; play: PlatformObjectionKey | null; says: string; behind: string; must: boolean };

export type SessionBuyer = {
  version: 1 | 2;
  /** The look (a character id). */
  personaId: CharacterId;
  name: string;
  /** Version 1: the buyer's type. Version 2: the temperament line, empty while hidden. */
  type: string;
  difficulty: PracticeDifficulty;
  /** Version 1: the picker line. Version 2: empty (the brief has its own parts). */
  description: string;
  topic: string | null;
  /** The face's neutral expression (the character is hidden until the scorecard). */
  neutral: boolean;
  /** Version 2 only. */
  level: CharacterLevel | null;
  start: Stance | null;
  profile: string | null;
  /** Version 2: the objections the person chose (empty: none, a buyer with a practical question); null: hidden (autopilot or Surprise me). */
  objections: ObjectionView[] | null;
};

export const objectionView = (e: { key: string; says: string; behind: string; must: boolean }): ObjectionView =>
  ({ key: e.key, play: platformKeyOf(e.key), says: e.says, behind: e.behind, must: e.must });

/**
 * The buyer of a session as the views show it. `revealed`: the scorecard is out (or the session is past), so nothing
 * stays hidden.
 */
export function sessionBuyer(persona: PracticeSnapshot, personaId: string, o: { revealed?: boolean } = {}): SessionBuyer {
  const id = snapshotLookId(persona, personaId);
  if (!isRecipe(persona)) {
    const template = personaTemplate(persona.templateId ?? personaId);
    return {
      version: 1, personaId: id, name: personaName({ ...persona, templateId: template?.id ?? persona.templateId ?? "ready" }), type: persona.title,
      difficulty: persona.difficulty, description: template?.description ?? "", topic: persona.topic, neutral: false,
      level: null, start: null, profile: null, objections: null,
    };
  }
  const c = CHARACTERS[persona.character.id];
  const hideCharacter = persona.hidden.character && !o.revealed;
  const hideObjections = persona.hidden.objections && !o.revealed;
  return {
    version: 2, personaId: id, name: c.name, type: hideCharacter ? "" : c.temperament, difficulty: persona.difficulty, description: "", topic: persona.topic,
    neutral: hideCharacter, level: hideCharacter ? null : persona.character.level, start: hideCharacter ? null : recipeStart(persona),
    profile: persona.profile.title,
    objections: hideObjections ? null : persona.objections.mode === "none" ? [] : persona.objections.pool.map(objectionView),
  };
}

export { objectionLabel } from "./labels";
