import { beforeEach, expect, it, vi } from 'vitest';
import { readPlayerBets, readSnapshotBets, readSnapshotHeader } from '@/modules/player-snapshot/snapshot-reads';

const mocks = vi.hoisted(() => ({ query: vi.fn(), ensureWallet: vi.fn() }));
vi.mock('@/lib/prisma', () => ({ default: { $queryRaw: mocks.query } }));
vi.mock('@/modules/wallet/wallet.services', () => ({ ensureWallet: mocks.ensureWallet }));

beforeEach(() => {
  mocks.query.mockReset();
  mocks.ensureWallet.mockReset();
});

const player = "user's-private-id";

it.each(['GREEDY', 'GREEDY_CLASSIC', 'LUCKY_77', 'TEEN_PATTI'] as const)(
  'reads the %s runtime, round and active player wallet with bound values',
  async (code) => {
    const now = new Date();
    mocks.query.mockResolvedValueOnce([{
      active_config_version_id: 'active', round_id: 'current', config_version_id: 'frozen',
      server_time: now, wallet_id: 'wallet-1', currency_code: 'COIN', balance: 101n,
    }]);
    const data = await readSnapshotHeader(code, player, 'COIN');
    expect(mocks.query).toHaveBeenCalledOnce();
    const query = mocks.query.mock.calls[0]![0];
    expect(query.text).toContain('JOIN ' + code.toLowerCase() + '_runtime_state');
    expect(query.text).toContain('r.id = s.current_round_id AND r.game_id = g.id');
    expect(query.text).toContain('w.currency_id = c.id AND w.user_id = $');
    expect(query.text).toContain('AND c.is_active');
    expect(query.text).not.toContain(player);
    expect(query.values).toEqual(['COIN', player, code]);
    expect(data).toMatchObject({
      server_time: now,
      runtime: {
        active_config_version_id: 'active',
        current_round: { id: 'current', config_version_id: 'frozen' },
      },
      wallet: { id: 'wallet-1', balance: 101n, user_id: player, currency: { code: 'COIN' } },
    });
    expect(mocks.ensureWallet).not.toHaveBeenCalled();
  },
);

it('handles an absent runtime and a first visit before the first round', async () => {
  mocks.query.mockResolvedValueOnce([]).mockResolvedValueOnce([{ round_id: null, wallet_id: null }]);
  mocks.ensureWallet.mockResolvedValueOnce({ id: 'initialized', balance: 0n });
  expect(await readSnapshotHeader('GREEDY', player, 'COIN')).toBeNull();
  const state = await readSnapshotHeader('GREEDY', player, 'COIN');
  expect(state?.wallet).toEqual({ id: 'initialized', balance: 0n });
  expect(state?.runtime.current_round).toBeNull();
  expect(mocks.ensureWallet).toHaveBeenCalledOnce();
  expect(mocks.ensureWallet).toHaveBeenCalledWith(player);
});

it('scopes the bet and optional settlement to this player and round', async () => {
  mocks.query.mockResolvedValueOnce([{
    id: 'b', round_id: 'round', option_id: 'option', payout_numerator: 3n,
    payout_denominator: 2n, outcome: null, client_request_id: 'private',
  }]);
  const [bet] = await readSnapshotBets('LUCKY_77', 'round', player);
  const query = mocks.query.mock.calls[0]![0];
  expect(query.text).toContain('LEFT JOIN lucky_77_bet_settlements st ON st.bet_id = b.id');
  expect(query.text).toContain('WHERE b.round_id = $1 AND b.user_id = $2');
  expect(query.text).toContain('ORDER BY b.created_at ASC');
  expect(query.text).not.toContain('client_request_id');
  expect(query.values).toEqual(['round', player]);
  expect(bet).not.toHaveProperty('client_request_id');
  expect(bet?.settlement).toBeNull();
  expect(bet?.option).toMatchObject({ id: 'option', payout_numerator: 3n, payout_denominator: 2n });
});

it('preserves Teen Patti request IDs and settled amounts without exposing private fields', async () => {
  const settled_at = new Date();
  mocks.query.mockResolvedValueOnce([{
    id: 'b', client_request_id: 'private', outcome: 'win', payout_amount: 80n, settled_at,
    wallet_id: 'never-return', payout_numerator: 4n,
  }]);
  const [bet] = await readSnapshotBets('TEEN_PATTI', 'r', player);
  const query = mocks.query.mock.calls[0]![0];
  expect(query.text).toContain('b.client_request_id');
  expect(query.text).not.toContain('payout_numerator');
  expect(bet).toMatchObject({
    client_request_id: 'private', settlement: { outcome: 'win', payout_amount: 80n, settled_at },
  });
  expect(bet).not.toHaveProperty('wallet_id');
  expect(bet?.option).not.toHaveProperty('payout_numerator');
});

it('gets a private page and its count in one statement even past the last page', async () => {
  mocks.query.mockResolvedValueOnce([{ total: 7n, id: null }]);
  const data = await readPlayerBets('LUCKY_77', player, { skip: 20, limit: 10 });
  expect(data).toEqual({ total: 7, items: [] });
  expect(mocks.query).toHaveBeenCalledOnce();
  const sql = mocks.query.mock.calls[0]![0];
  expect(sql.values).toEqual([player, player, 10, 20]);
  expect(sql.text.match(/WHERE user_id = \$/g)).toHaveLength(2);
  expect(sql.text.indexOf('LIMIT')).toBeLessThan(sql.text.indexOf('LEFT JOIN lucky_77_rounds'));
});

it('projects the settlement and round without the Teen Patti request ID on my-bets', async () => {
  mocks.query.mockResolvedValueOnce([{
    total: 1n, id: 'bet', client_request_id: 'private', option_id: 'A', round_number: 10n,
    round_status: 'closed', outcome: 'win', payout_amount: 500n,
  }]);
  const { items } = await readPlayerBets('TEEN_PATTI', player, { skip: 0, limit: 10 });
  expect(items[0]).toMatchObject({
    round: { round_number: 10n, status: 'closed' },
    settlement: { outcome: 'win', payout_amount: 500n },
  });
  expect(items[0]).not.toHaveProperty('client_request_id');
  expect(items[0]?.option).not.toHaveProperty('payout_numerator');
});
