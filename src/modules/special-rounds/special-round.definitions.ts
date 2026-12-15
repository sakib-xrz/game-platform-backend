/**
 * Special round types per game. Each game has two corner labels; a special
 * result lands on one of them and pays every bet in that type's winning group
 * at the bet option's own multiplier. Groups are admin-editable; the option
 * codes below are only the defaults used until an admin saves a change.
 */

export const SPECIAL_ROUND_GAME_CODES = ['greedy', 'greedy-classic'] as const;
export type SpecialRoundGameCode = (typeof SPECIAL_ROUND_GAME_CODES)[number];

export type SpecialRoundSide = 'left' | 'right';

export type SpecialTypeDefinition = {
  /** Stored in results and configs, e.g. SALAD. */
  type: string;
  /** Player-facing label on the corner, e.g. "Salad". */
  label: string;
  /** Admin label (Bengali). */
  label_bn: string;
  /** Which bottom corner label the draw lands on. */
  side: SpecialRoundSide;
  default_option_codes: readonly string[];
};

export type SpecialGameDefinition = {
  game_code: SpecialRoundGameCode;
  /** games.code in the database. */
  db_game_code: string;
  name_bn: string;
  types: readonly [SpecialTypeDefinition, SpecialTypeDefinition];
};

export const SPECIAL_ROUND_GAMES: Record<SpecialRoundGameCode, SpecialGameDefinition> = {
  greedy: {
    game_code: 'greedy',
    db_game_code: 'GREEDY',
    name_bn: 'গ্রিডি',
    types: [
      {
        type: 'SALAD',
        label: 'Salad',
        label_bn: 'সালাদ',
        side: 'left',
        // Tomato, Cabbage, Corn, Carrot (5x each).
        default_option_codes: ['TOMATO', 'CABBAGE', 'CORN', 'CARROT'],
      },
      {
        type: 'PIZZA',
        label: 'Pizza',
        label_bn: 'পিৎজা',
        side: 'right',
        // Hot dog 10x, Barbecue kebab 15x, Ham 25x, Grilled steak 45x.
        default_option_codes: ['HOT_DOG', 'KEBAB', 'HAM', 'STEAK'],
      },
    ],
  },
  'greedy-classic': {
    game_code: 'greedy-classic',
    db_game_code: 'GREEDY_CLASSIC',
    name_bn: 'মাঙ্কি হুইল',
    types: [
      {
        type: 'FRUITS',
        label: 'FRUITS',
        label_bn: 'ফল',
        side: 'left',
        // The seven fruits (stored under the game's original option codes).
        default_option_codes: ['FALCON', 'TIGER', 'PANDA', 'LION', 'SHARK', 'DRAGON', 'CROWN'],
      },
      {
        type: 'JACKPOT',
        label: 'JACKPOT',
        label_bn: 'জ্যাকপট',
        side: 'right',
        // Monkey Crown Gem only: a jackpot round pays only this option.
        default_option_codes: ['DIAMOND'],
      },
    ],
  },
};

export const DEFAULT_EXPECTED_PER_DAY = 1;

export const isSpecialRoundGameCode = (value: string): value is SpecialRoundGameCode =>
  (SPECIAL_ROUND_GAME_CODES as readonly string[]).includes(value);

export const specialTypeDefinition = (
  game_code: SpecialRoundGameCode,
  type: string | null | undefined,
): SpecialTypeDefinition | null =>
  SPECIAL_ROUND_GAMES[game_code].types.find((item) => item.type === type) ?? null;
