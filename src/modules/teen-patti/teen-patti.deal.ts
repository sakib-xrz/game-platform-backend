import crypto from 'crypto';
import { sha256 } from '@/utils/hash';
import { TEEN_PATTI_MAX_DEAL_ATTEMPTS } from './teen-patti.constant';
import {
  RANK_CHARS,
  SUIT_CHARS,
  evaluateHand,
  uniqueHighestIndex,
  type CardCode,
  type EvaluatedHand,
} from './teen-patti.rank';

export type DealtHand = EvaluatedHand & {
  option_id: string;
  option_code: string;
};

export type DealResult = {
  winner_index: number;
  hands: DealtHand[];
  entropy_digest: string;
  deal_attempt_count: number;
};

type DeckOption = { id: string; code: string };

const fullDeck = (): CardCode[] => {
  const cards: CardCode[] = [];
  for (const rank of RANK_CHARS) {
    for (const suit of SUIT_CHARS) {
      cards.push(`${rank}${suit}` as CardCode);
    }
  }
  return cards;
};

const shuffle = (cards: CardCode[]): { cards: CardCode[]; entropy: Buffer } => {
  const entropy_chunks: Buffer[] = [];
  const shuffled = [...cards];
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const bytes = crypto.randomBytes(4);
    entropy_chunks.push(bytes);
    const pick = bytes.readUInt32BE(0) % (index + 1);
    const current = shuffled[index]!;
    shuffled[index] = shuffled[pick]!;
    shuffled[pick] = current;
  }
  return { cards: shuffled, entropy: Buffer.concat(entropy_chunks) };
};

export const dealUniqueWinner = (options: DeckOption[]): DealResult => {
  if (options.length !== 3) throw new Error('Teen Patti requires exactly three decks');

  const entropy_parts: Buffer[] = [];
  for (let attempt = 1; attempt <= TEEN_PATTI_MAX_DEAL_ATTEMPTS; attempt += 1) {
    const shuffled = shuffle(fullDeck());
    entropy_parts.push(shuffled.entropy);
    const hands: DealtHand[] = options.map((option, index) => {
      const start = index * 3;
      const cards: [CardCode, CardCode, CardCode] = [
        shuffled.cards[start]!,
        shuffled.cards[start + 1]!,
        shuffled.cards[start + 2]!,
      ];
      return {
        option_id: option.id,
        option_code: option.code,
        ...evaluateHand(cards),
      };
    });
    const winner_index = uniqueHighestIndex(hands);
    if (winner_index !== null) {
      return {
        winner_index,
        hands,
        entropy_digest: sha256(Buffer.concat(entropy_parts)),
        deal_attempt_count: attempt,
      };
    }
  }

  throw new Error('Teen Patti deal could not produce a unique winner');
};

/** Extra attempts allowed when the first card of every deck is pinned. */
const FIXED_FIRST_CARD_DEAL_ATTEMPTS = 200;

/**
 * Deal so that `forcedWinnerOptionId` holds the unique best hand.
 *
 * `fixedFirstCards[i]` pins the first card of deck i. Players already saw
 * these cards during betting, so a re-deal at lock must keep them.
 */
export const dealWithWinningOption = (
  options: DeckOption[],
  forcedWinnerOptionId: string,
  fixedFirstCards?: CardCode[],
): DealResult => {
  if (options.length !== 3) throw new Error('Teen Patti requires exactly three decks');

  const forced_index = options.findIndex((option) => option.id === forcedWinnerOptionId);
  if (forced_index === -1) {
    throw new Error('Teen Patti forced winner option was not found');
  }

  const pinned =
    fixedFirstCards &&
    fixedFirstCards.length === options.length &&
    new Set(fixedFirstCards).size === options.length
      ? fixedFirstCards
      : undefined;
  const remaining_deck = pinned
    ? fullDeck().filter((card) => !pinned.includes(card))
    : fullDeck();
  if (pinned && remaining_deck.length !== 52 - pinned.length) {
    throw new Error('Teen Patti pinned preview cards are not valid deck cards');
  }
  const max_attempts = pinned ? FIXED_FIRST_CARD_DEAL_ATTEMPTS : TEEN_PATTI_MAX_DEAL_ATTEMPTS;

  const entropy_parts: Buffer[] = [];
  for (let attempt = 1; attempt <= max_attempts; attempt += 1) {
    const shuffled = shuffle(remaining_deck);
    entropy_parts.push(shuffled.entropy);
    const hands: DealtHand[] = options.map((option, index) => {
      const cards: [CardCode, CardCode, CardCode] = pinned
        ? [pinned[index]!, shuffled.cards[index * 2]!, shuffled.cards[index * 2 + 1]!]
        : [
            shuffled.cards[index * 3]!,
            shuffled.cards[index * 3 + 1]!,
            shuffled.cards[index * 3 + 2]!,
          ];
      return {
        option_id: option.id,
        option_code: option.code,
        ...evaluateHand(cards),
      };
    });
    const winner_index = uniqueHighestIndex(hands);
    if (winner_index !== null && winner_index === forced_index) {
      return {
        winner_index,
        hands,
        entropy_digest: sha256(Buffer.concat(entropy_parts)),
        deal_attempt_count: attempt,
      };
    }
  }

  throw new Error('Teen Patti deal could not produce the forced winner');
};
