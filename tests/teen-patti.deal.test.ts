import { describe, expect, it } from 'vitest';
import { dealWithWinningOption } from '@/modules/teen-patti/teen-patti.deal';
import type { CardCode } from '@/modules/teen-patti/teen-patti.rank';

const decks = [
  { id: 'deck-a', code: 'A' },
  { id: 'deck-b', code: 'B' },
  { id: 'deck-c', code: 'C' },
];

describe('dealWithWinningOption with pinned preview cards', () => {
  it('keeps the first card of every deck and forces the winner', () => {
    const pinned = ['2C', 'AS', 'KH'] as CardCode[];
    for (let run = 0; run < 25; run += 1) {
      const deal = dealWithWinningOption(decks, 'deck-a', pinned);
      expect(deal.hands.map((hand) => hand.cards[0])).toEqual(pinned);
      expect(deal.hands[deal.winner_index]!.option_id).toBe('deck-a');
      const all_cards = deal.hands.flatMap((hand) => hand.cards);
      expect(new Set(all_cards).size).toBe(9);
    }
  });

  it('ignores an invalid pin list (duplicates) and still deals', () => {
    const deal = dealWithWinningOption(decks, 'deck-b', ['AS', 'AS', 'KH'] as CardCode[]);
    expect(deal.hands[deal.winner_index]!.option_id).toBe('deck-b');
  });
});
