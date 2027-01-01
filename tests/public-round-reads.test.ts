import { beforeEach, expect, it, vi } from 'vitest';
import { readRounds } from '@/modules/player-snapshot/round-reads';
import { readConfigs } from '@/modules/player-snapshot/config-reads';
import type { GreedyRoundStatus } from '@/generated/prisma/client';

const query = vi.hoisted(() => vi.fn());
vi.mock('@/lib/prisma', () => ({ default: { $queryRaw: query } }));
const statuses: GreedyRoundStatus[] = ['result_revealed', 'settling', 'settled', 'closed'];
beforeEach(() => query.mockReset());

it('reads only enabled options and chips and preserves large amounts exactly', async () => {
  query.mockResolvedValueOnce([{
    id: 'active', options: [{ payout_numerator: '9007199254740995', payout_denominator: '3' }],
    chip_values: [{ amount: '9007199254740993' }],
  }]);
  const [config] = await readConfigs('GREEDY_CLASSIC');
  expect(config?.options[0]?.payout_numerator).toBe(9007199254740995n);
  expect(config?.chip_values[0]?.amount).toBe(9007199254740993n);
  const sql = query.mock.calls[0]![0];
  expect(sql.values).toEqual(['GREEDY_CLASSIC']);
  expect(sql.text).toContain('c.id IN (s.active_config_version_id, r.config_version_id)');
  for (const alias of ['o', 'v']) {
    expect(sql.text).toContain(alias + '.config_version_id = c.id AND ' + alias + '.is_enabled');
    expect(sql.text).toContain('ORDER BY ' + alias + '.display_order');
  }
  expect(sql.text).not.toContain('probability_weight');
});

it('omits multipliers from Teen Patti and handles an empty configuration', async () => {
  query.mockResolvedValueOnce([{ options: [], chip_values: [], rake_bps: 100 }]);
  expect(await readConfigs('TEEN_PATTI')).toEqual([{ options: [], chip_values: [], rake_bps: 100 }]);
  expect(query.mock.calls[0]![0].text).not.toContain('payout_numerator');
});

it('separates a hidden current result from the public history and confines totals to that history', async () => {
  query.mockResolvedValueOnce([
    { id: 'new', is_current: true, option_id: 'opt', audit_hash: 'current', status: 'drawing' },
    { id: 'old', option_id: 'opt', status: 'closed', bet_total: '200', payout_total: '300' },
  ]);
  const { current, items } = await readRounds('TEEN_PATTI', statuses);
  expect(current?.round_id).toBe('new');
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ id: 'old', total_bet_amount: '200', total_payout_amount: '300' });
  expect(items[0]).not.toHaveProperty('is_current');
  expect(query).toHaveBeenCalledOnce();
  const sql = query.mock.calls[0]![0];
  expect(sql.text).toContain('r.status IN');
  expect(sql.values).toEqual(['TEEN_PATTI', ...statuses, 21, 0, 'TEEN_PATTI', 'TEEN_PATTI']);
  expect(sql.text).toContain('UNION ALL');
  expect(sql.text).toContain('CASE WHEN NOT p.is_current');
  expect(sql.text).not.toContain('payout_numerator');
});

it('counts the live tail on an empty page and never selects the hidden branch on rounds', async () => {
  query.mockResolvedValueOnce([{ id: null, recent_total: 8n }]);
  const result = await readRounds('LUCKY_77', statuses, { gameId: 'g', through: 32n, skip: 60, limit: 10 });
  expect(result).toEqual({ current: null, items: [], recentTotal: 8 });
  const sql = query.mock.calls[0]![0];
  expect(sql.text).not.toContain('UNION ALL');
  expect(sql.text).not.toContain('current_round_id');
  expect(sql.values).toEqual(['g', ...statuses, 10, 60, 'g', 32n, ...statuses]);
});

it('retains a special Greedy result with no winning option', async () => {
  query.mockResolvedValueOnce([{
    id: 'round', option_id: null, special_type: 'PIZZA', special_option_ids: ['a', 'b'],
  }]);
  const { items } = await readRounds('GREEDY', statuses);
  expect(items[0]?.result).toMatchObject({
    round_id: 'round', winning_option: null, special_type: 'PIZZA', special_option_ids: ['a', 'b'],
  });
});
