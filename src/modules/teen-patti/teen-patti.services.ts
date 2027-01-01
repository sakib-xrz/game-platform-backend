import httpStatus from 'http-status';
import {
  IdempotencyStatus,
  Prisma,
  TeenPattiRoundStatus,
  WalletLedgerType,
} from '@/generated/prisma/client';
import AppError from '@/errors/app-error';
import prisma from '@/lib/prisma';
import { snapshotWinners } from '@/modules/round-history/snapshot-winners';
import { shareRead } from '@/utils/share-read';
import { historyPrefix } from '@/modules/round-history/history-prefix';
import {
  ensureWallet,
  WalletInitializationRequiredError,
  withWalletInitializationRetry,
} from '@/modules/wallet/wallet.services';
import { processSeamlessBetDebit,
  preDebitSeamlessBet,
  withSeamlessBetLock,
  type PrepaidSeamlessDebit,
} from '@/modules/platform-integration/seamless-wallet.services';
import {
  compensateFailedSeamlessBet,
  markSeamlessBetCommitted,
} from '@/modules/platform-integration/seamless-transfer.services';
import {
  attachUserId,
  isBotUserId,
  isBotUserIdSync,
  resolveGameIdentities,
  resolveGameIdentity,
  resolveGameIdentitySync,
} from '@/modules/game-bot/bot-identity';
import { getPagination } from '@/utils/pagination';
import { sha256 } from '@/utils/hash';
import { toJsonSafe } from '@/utils/json-safe';
import { withSerializableRetry } from '@/modules/greedy/greedy.utils';
import {
  TEEN_PATTI_CURRENCY_CODE,
  TEEN_PATTI_GAME_CODE,
  TEEN_PATTI_IDEMPOTENCY_SCOPE,
  TEEN_PATTI_SOCKET_ROOM,
} from './teen-patti.constant';
import type {
  BetResponse,
  TeenPattiBettorAggregate,
  TeenPattiTopWinner,
} from './teen-patti.types';
import {
  getTeenPattiTopWinnersByRound,
  type TeenPattiLeaderboardTarget,
} from './teen-patti.leaderboard';
import type { PlaceBetBody } from './teen-patti.validation';
import type { WalletBalanceUpdatedPayload } from '@/modules/wallet/wallet.types';
import { randomUUID } from 'node:crypto';
import {
  buildTeenPattiBetPlacedPayload,
  buildTeenPattiPreview,
} from './teen-patti.public';
import { effectiveTeenPattiResultDurationMs } from './teen-patti.config';

const public_result_statuses: TeenPattiRoundStatus[] = [
  TeenPattiRoundStatus.result_revealed,
  TeenPattiRoundStatus.settling,
  TeenPattiRoundStatus.settled,
  TeenPattiRoundStatus.closed,
];

const publicOptionSelect = {
  id: true,
  code: true,
  name: true,
  image_url: true,
  display_order: true,
  is_enabled: true,
} satisfies Prisma.TeenPattiOptionVersionSelect;

const publicChipSelect = {
  id: true,
  amount: true,
  display_order: true,
  is_enabled: true,
} satisfies Prisma.TeenPattiChipValueVersionSelect;

const publicConfigSelect = {
  id: true,
  version: true,
  betting_duration_ms: true,
  lock_duration_ms: true,
  drawing_duration_ms: true,
  result_duration_ms: true,
  min_bet: true,
  max_single_bet: true,
  max_round_bet: true,
  rake_bps: true,
  winner_payout_bps: true,
  options: {
    select: publicOptionSelect,
    where: { is_enabled: true },
    orderBy: { display_order: 'asc' as const },
  },
  chip_values: {
    select: publicChipSelect,
    where: { is_enabled: true },
    orderBy: { display_order: 'asc' as const },
  },
} satisfies Prisma.TeenPattiConfigVersionSelect;

const publicResultSelect = {
  id: true,
  round_id: true,
  algorithm_version: true,
  config_version_id: true,
  entropy_digest: true,
  audit_hash: true,
  generated_at: true,
  revealed_at: true,
  deal_attempt_count: true,
  hands: true,
  winning_option: { select: publicOptionSelect },
} satisfies Prisma.TeenPattiRoundResultSelect;

type ResultWithWinningOption = {
  round_id: string;
  audit_hash: string;
  winning_option: { id: string };
};

const toLeaderboardTarget = (
  result: ResultWithWinningOption,
): TeenPattiLeaderboardTarget => ({
  round_id: result.round_id,
  winning_option_id: result.winning_option.id,
});

const decoratePublicResult = <T extends ResultWithWinningOption>(
  result: T | null,
  top_winners: TeenPattiTopWinner[] = [],
) => {
  if (!result) return null;
  const { audit_hash, ...public_result } = result;
  return { ...public_result, result_commitment: audit_hash, top_winners };
};

const requestHash = (payload: PlaceBetBody): string =>
  sha256(
    [
      payload.round_id,
      payload.option_id,
      payload.amount,
      payload.client_request_id,
    ].join('|'),
  );

const readSnapshotWinners = snapshotWinners(getTeenPattiTopWinnersByRound);
const readHistoryWinners = snapshotWinners(getTeenPattiTopWinnersByRound);

const readPublicHistory = shareRead(() =>
  prisma.teenPattiRound.findMany({
    where: {
      game: { code: TEEN_PATTI_GAME_CODE },
      status: { in: public_result_statuses },
      result: { isNot: null },
    },
    select: {
      id: true,
      round_number: true,
      status: true,
      result_reveal_at: true,
      closed_at: true,
      result: { select: publicResultSelect },
    },
    orderBy: { round_number: 'desc' },
    take: 21,
  }),
);

const readPublicConfigs = shareRead(() =>
  prisma.teenPattiConfigVersion.findMany({
    where: {
      OR: [
        {
          active_runtime_states: {
            some: { game: { code: TEEN_PATTI_GAME_CODE } },
          },
        },
        {
          rounds: {
            some: {
              game: { code: TEEN_PATTI_GAME_CODE },
              runtime_current: { isNot: null },
            },
          },
        },
      ],
    },
    select: publicConfigSelect,
  }),
);

const getSnapshot = async (user_id: string) => {
  const [
    server_time_rows,
    game,
    wallet,
    current_bets,
    current_bettor_groups,
    history_candidates,
    config_candidates,
    current_result_candidate,
  ] = await Promise.all([
    prisma.$queryRaw<Array<{ server_time: Date }>>(
      Prisma.sql`SELECT CURRENT_TIMESTAMP AS server_time`,
    ),
    prisma.game.findUnique({
      where: { code: TEEN_PATTI_GAME_CODE },
      select: {
        id: true,
        code: true,
        name: true,
        status: true,
        teen_patti_runtime_state: {
          select: {
            status: true,
            revision: true,
            active_config_version_id: true,
            current_round: {
              select: {
                id: true,
                round_number: true,
                config_version_id: true,
                status: true,
                betting_started_at: true,
                betting_ends_at: true,
                drawing_started_at: true,
                result_reveal_at: true,
              },
            },
          },
        },
      },
    }),
    ensureWallet(user_id),
    prisma.teenPattiBet.findMany({
      where: {
        user_id,
        round: {
          game: { code: TEEN_PATTI_GAME_CODE },
          runtime_current: { isNot: null },
        },
      },
      select: {
        id: true,
        round_id: true,
        amount: true,
        client_request_id: true,
        accepted_at: true,
        option: { select: publicOptionSelect },
        settlement: {
          select: {
            outcome: true,
            payout_amount: true,
            settled_at: true,
          },
        },
      },
      orderBy: { created_at: 'asc' },
    }),
    prisma.teenPattiBet.groupBy({
      by: ['round_id', 'option_version_id', 'user_id'],
      where: {
        round: {
          game: { code: TEEN_PATTI_GAME_CODE },
          runtime_current: { isNot: null },
        },
      },
      _sum: { amount: true },
      _count: { _all: true },
      _min: { accepted_at: true },
      _max: { accepted_at: true },
    }),
    readPublicHistory(),
    readPublicConfigs(),
    prisma.teenPattiRoundResult.findFirst({
      where: {
        round: {
          game: { code: TEEN_PATTI_GAME_CODE },
          runtime_current: { isNot: null },
        },
      },
      select: publicResultSelect,
    }),
  ]);

  const server_time = server_time_rows[0]?.server_time;
  if (!server_time) throw new Error('Database time unavailable');

  if (
    !game ||
    !game.teen_patti_runtime_state ||
    !game.teen_patti_runtime_state.active_config_version_id
  ) {
    throw new AppError(
      httpStatus.SERVICE_UNAVAILABLE,
      'Teen Patti game is not fully initialized',
    );
  }

  const current_round = game.teen_patti_runtime_state.current_round;
  const required_config_ids = new Set([
    game.teen_patti_runtime_state.active_config_version_id,
    ...(current_round ? [current_round.config_version_id] : []),
  ]);
  let config_versions = config_candidates;
  const missing_config_ids = [...required_config_ids].filter(
    (config_id) => !config_versions.some((config) => config.id === config_id),
  );
  if (missing_config_ids.length) {
    const fallback_configs = await prisma.teenPattiConfigVersion.findMany({
      where: { id: { in: missing_config_ids } },
      select: publicConfigSelect,
    });
    config_versions = [...config_versions, ...fallback_configs];
  }
  const active_config = config_versions.find(
    (config) =>
      config.id === game.teen_patti_runtime_state!.active_config_version_id,
  );
  const current_config = current_round
    ? config_versions.find(
        (config) => config.id === current_round.config_version_id,
      )
    : null;
  if (!active_config || (current_round && !current_config)) {
    throw new AppError(
      httpStatus.SERVICE_UNAVAILABLE,
      'Teen Patti game configuration is unavailable',
    );
  }

  const my_bets = current_round
    ? current_bets.filter((bet) => bet.round_id === current_round.id)
    : [];
  const history = history_candidates
    .filter((round) => round.id !== current_round?.id)
    .slice(0, 20);
  const history_round_ids = history.map((round) => round.id);
  const [history_bet_groups, history_payout_groups] = history_round_ids.length
    ? await Promise.all([
        prisma.teenPattiBet.groupBy({
          by: ['round_id'],
          where: { round_id: { in: history_round_ids } },
          _sum: { amount: true },
        }),
        prisma.teenPattiUserPayout.groupBy({
          by: ['round_id'],
          where: { round_id: { in: history_round_ids } },
          _sum: { total_payout: true },
        }),
      ])
    : [[], []];
  const history_bet_totals = new Map(
    history_bet_groups.map((group) => [
      group.round_id,
      group._sum.amount ?? 0n,
    ]),
  );
  const history_payout_totals = new Map(
    history_payout_groups.map((group) => [
      group.round_id,
      group._sum.total_payout ?? 0n,
    ]),
  );

  const result_is_public = current_round
    ? public_result_statuses.includes(current_round.status)
    : false;
  let current_result =
    current_result_candidate?.round_id === current_round?.id
      ? current_result_candidate
      : null;
  if (current_round && result_is_public && !current_result) {
    current_result = await prisma.teenPattiRoundResult.findUnique({
      where: { round_id: current_round.id },
      select: publicResultSelect,
    });
  }

  const bettors: TeenPattiBettorAggregate[] = current_round
    ? await (async () => {
        const groups = current_bettor_groups
          .filter(
            (group) =>
              group.round_id === current_round.id &&
              group._sum.amount !== null &&
              group._min.accepted_at !== null &&
              // House bots stay in the public table view: live
              // teen_patti.bet.placed events already carry their bets, so the
              // snapshot's pot, player count and watermark must match them.
              // Display only; payouts are computed by the round worker.
              group._max.accepted_at !== null,
          )
          .sort((left, right) => {
            const recent_difference =
              right._max.accepted_at!.getTime() - left._max.accepted_at!.getTime();
            if (recent_difference !== 0) return recent_difference;
            if (left.option_version_id !== right.option_version_id) {
              return left.option_version_id < right.option_version_id ? -1 : 1;
            }
            return left.user_id < right.user_id
              ? -1
              : left.user_id > right.user_id
                ? 1
                : 0;
          });
        const identities = await resolveGameIdentities(groups.map((group) => group.user_id));
        return groups.map((group) => ({
          round_id: group.round_id,
          option_id: group.option_version_id,
          user_id: group.user_id,
          display_name: identities.get(group.user_id)?.display_name ?? null,
          avatar_url: identities.get(group.user_id)?.avatar_url ?? null,
          total_amount: group._sum.amount!.toString(),
          bet_count: group._count._all,
          first_bet_at: group._min.accepted_at!.toISOString(),
          last_bet_at: group._max.accepted_at!.toISOString(),
        }));
      })()
    : [];
  const option_pot_totals = new Map<string, bigint>();
  for (const bettor of bettors) {
    option_pot_totals.set(
      bettor.option_id,
      (option_pot_totals.get(bettor.option_id) ?? 0n) +
        BigInt(bettor.total_amount),
    );
  }
  const player_count = new Set(bettors.map((bettor) => bettor.user_id)).size;
  const round_bet_count = bettors.reduce(
    (total, bettor) => total + bettor.bet_count,
    0,
  );
  const preview =
    current_round && current_result
      ? buildTeenPattiPreview(current_result)
      : { preview_cards: [], result_commitment: null };

  const leaderboard_targets: TeenPattiLeaderboardTarget[] = [
    ...(result_is_public && current_result
      ? [toLeaderboardTarget(current_result)]
      : []),
    ...history.flatMap((round) =>
      round.result ? [toLeaderboardTarget(round.result)] : [],
    ),
  ];
  const top_winners_by_round = await readSnapshotWinners(
    leaderboard_targets,
  );

  const player_identity = await resolveGameIdentity(user_id);

  return {
    server_time,
    player: attachUserId(user_id, player_identity),
    game: { code: game.code, name: game.name, status: game.status },
    runtime: {
      status: game.teen_patti_runtime_state.status,
      revision: game.teen_patti_runtime_state.revision,
    },
    active_config,
    round: current_round
      ? {
          id: current_round.id,
          round_number: current_round.round_number,
          status: current_round.status,
          betting_started_at: current_round.betting_started_at,
          betting_ends_at: current_round.betting_ends_at,
          drawing_started_at: current_round.drawing_started_at,
          result_reveal_at: current_round.result_reveal_at,
          config_version_id: current_round.config_version_id,
          betting_duration_ms:
            current_config!.betting_duration_ms,
          lock_duration_ms: current_config!.lock_duration_ms,
          drawing_duration_ms:
            current_config!.drawing_duration_ms,
          result_duration_ms: effectiveTeenPattiResultDurationMs(
            current_config!.result_duration_ms,
          ),
          min_bet: current_config!.min_bet,
          max_single_bet: current_config!.max_single_bet,
          max_round_bet: current_config!.max_round_bet,
          options: current_config!.options,
          chip_values: current_config!.chip_values,
          rake_bps: current_config!.rake_bps,
          winner_payout_bps: current_config!.winner_payout_bps,
          bettors,
          player_count,
          round_bet_count,
          option_pot_totals: [...option_pot_totals.entries()].map(
            ([option_id, total_amount]) => ({
              option_id,
              total_amount: total_amount.toString(),
            }),
          ),
          preview_cards: preview.preview_cards,
          result_commitment: preview.result_commitment,
          result: result_is_public
            ? decoratePublicResult(
                current_result,
                top_winners_by_round.get(current_round.id) ?? [],
              )
            : null,
        }
      : null,
    wallet,
    my_bets,
    recent_history: history.map((round) => ({
      ...round,
      total_bet_amount: (
        history_bet_totals.get(round.id) ?? 0n
      ).toString(),
      total_payout_amount: (
        history_payout_totals.get(round.id) ?? 0n
      ).toString(),
      result: decoratePublicResult(
        round.result,
        top_winners_by_round.get(round.id) ?? [],
      ),
    })),
  };
};

const placeBetTransaction = async (
  user_id: string,
  payload: PlaceBetBody,
  // Generated once per request, OUTSIDE the serializable retry loop: the
  // host-wallet debit idempotencyKey is derived from it, so a retried
  // transaction re-sends the same key instead of debiting the player again.
  bet_id: string = randomUUID(),
  // Host-wallet debit already taken outside the transaction (seamless only).
  prepaid: PrepaidSeamlessDebit | null = null,
): Promise<BetResponse> => {
  const amount = BigInt(payload.amount);
  const req_hash = requestHash(payload);

  return withSerializableRetry(async (tx) => {
    const idempotency_rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      INSERT INTO idempotency_records (
        id,
        user_id,
        scope,
        idempotency_key,
        request_hash,
        expires_at,
        updated_at
      )
      VALUES (
        ${randomUUID()},
        ${user_id},
        ${TEEN_PATTI_IDEMPOTENCY_SCOPE},
        ${payload.client_request_id},
        ${req_hash},
        ${new Date(Date.now() + 24 * 60 * 60 * 1000)},
        CURRENT_TIMESTAMP
      )
      ON CONFLICT (user_id, scope, idempotency_key) DO NOTHING
      RETURNING id
    `);

    if (!idempotency_rows.length) {
      const existing = await tx.idempotencyRecord.findUnique({
        where: {
          user_id_scope_idempotency_key: {
            user_id,
            scope: TEEN_PATTI_IDEMPOTENCY_SCOPE,
            idempotency_key: payload.client_request_id,
          },
        },
      });
      if (!existing) {
        throw new AppError(
          httpStatus.CONFLICT,
          'The same bet request is already being processed',
        );
      }
      if (existing.request_hash !== req_hash) {
        throw new AppError(
          httpStatus.CONFLICT,
          'Idempotency key was already used for another request',
        );
      }
      if (
        existing.status === IdempotencyStatus.completed &&
        existing.response_body
      ) {
        return existing.response_body as unknown as BetResponse;
      }
      throw new AppError(
        httpStatus.CONFLICT,
        'The same bet request is already being processed',
      );
    }

    const round_barrier = await tx.$queryRaw<
      Array<{
        id: string;
        game_id: string;
        game_code: string;
        game_status: string;
        runtime_round_id: string | null;
        status: string;
        betting_ends_at: Date | null;
        server_now: Date;
        option_id: string | null;
        enabled_chip_amount: bigint | null;
        min_bet: bigint;
        max_single_bet: bigint;
        max_round_bet: bigint;
      }>
    >(Prisma.sql`
      SELECT
        game_round.id,
        game_round.game_id,
        game.code AS game_code,
        game.status::text AS game_status,
        runtime.current_round_id AS runtime_round_id,
        game_round.status::text AS status,
        game_round.betting_ends_at,
        CURRENT_TIMESTAMP AS server_now,
        betting_option.id AS option_id,
        enabled_chip.amount AS enabled_chip_amount,
        config.min_bet,
        config.max_single_bet,
        config.max_round_bet
      FROM teen_patti_rounds AS game_round
      JOIN games AS game ON game.id = game_round.game_id
      JOIN teen_patti_config_versions AS config
        ON config.id = game_round.config_version_id
      LEFT JOIN teen_patti_runtime_state AS runtime
        ON runtime.game_id = game_round.game_id
      LEFT JOIN teen_patti_option_versions AS betting_option
        ON betting_option.id = ${payload.option_id}
        AND betting_option.config_version_id = game_round.config_version_id
        AND betting_option.is_enabled = TRUE
      LEFT JOIN teen_patti_chip_value_versions AS enabled_chip
        ON enabled_chip.config_version_id = game_round.config_version_id
        AND enabled_chip.amount = ${amount}
        AND enabled_chip.is_enabled = TRUE
      WHERE game_round.id = ${payload.round_id}
      FOR SHARE OF game_round
    `);

    const barrier = round_barrier[0];
    if (barrier && barrier.game_status !== 'active') {
      throw new AppError(
        httpStatus.SERVICE_UNAVAILABLE,
        'Teen Patti is not accepting bets',
      );
    }
    if (
      !barrier ||
      barrier.game_code !== TEEN_PATTI_GAME_CODE ||
      barrier.runtime_round_id !== barrier.id ||
      barrier.status !== TeenPattiRoundStatus.betting_open ||
      !barrier.betting_ends_at ||
      barrier.server_now >= barrier.betting_ends_at
    ) {
      throw new AppError(
        httpStatus.CONFLICT,
        'Betting is closed for this round',
      );
    }

    if (!barrier.option_id) {
      throw new AppError(httpStatus.BAD_REQUEST, 'Invalid betting deck');
    }

    if (barrier.enabled_chip_amount === null) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Bet amount is not an enabled chip denomination',
      );
    }

    if (amount < barrier.min_bet || amount > barrier.max_single_bet) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        `Bet must be between ${barrier.min_bet.toString()} and ${barrier.max_single_bet.toString()}`,
      );
    }

    const exposure = await tx.teenPattiBet.aggregate({
      where: { round_id: barrier.id, user_id },
      _sum: { amount: true },
    });
    if ((exposure._sum.amount ?? 0n) + amount > barrier.max_round_bet) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Maximum round bet limit exceeded',
      );
    }

    const bot_bet = isBotUserIdSync(user_id);
    let debited_wallet: {
      id: string;
      balance_before: bigint;
      balance_after: bigint;
      version: number;
    } | null = null;
    let ledger_id: string | null = null;

    if (!bot_bet) {
      const debitResult = await processSeamlessBetDebit(tx, {
        userId: user_id,
        amount,
        betId: bet_id,
        gameId: barrier.game_id,
        gameCode: TEEN_PATTI_GAME_CODE,
        roundId: barrier.id,
        clientRequestId: payload.client_request_id,
        prepaid,
      });
      debited_wallet = {
        id: debitResult.walletId,
        balance_before: debitResult.balanceBefore,
        balance_after: debitResult.balanceAfter,
        version: debitResult.version,
      };
      ledger_id = debitResult.ledgerId;
    }

    const bet = await tx.teenPattiBet.create({
      data: {
        id: bet_id,
        game_id: barrier.game_id,
        round_id: barrier.id,
        user_id,
        wallet_id: debited_wallet?.id ?? null,
        option_version_id: barrier.option_id,
        amount,
        client_request_id: payload.client_request_id,
        wallet_debit_ledger_id: ledger_id,
      },
    });
    // This transaction sees its own insert. Compute the identical public
    // counters in a single round scan, including bots as before. PostgreSQL
    // returns SUM(bigint) as numeric, so carry it losslessly through text.
    const [totals] = await tx.$queryRaw<Array<{
      user_total: string | null;
      option_total: string | null;
      bet_count: number;
      first_bet_at: Date | null;
      last_bet_at: Date | null;
      player_count: number;
      round_bet_count: number;
    }>>(Prisma.sql`
      SELECT (SUM(amount) FILTER (WHERE mine))::text AS user_total,
             (SUM(amount) FILTER (WHERE chosen))::text AS option_total,
             (COUNT(*) FILTER (WHERE mine))::int AS bet_count,
             MIN(accepted_at) FILTER (WHERE mine) AS first_bet_at,
             MAX(accepted_at) FILTER (WHERE mine) AS last_bet_at,
             COUNT(DISTINCT user_id)::int AS player_count,
             COUNT(*)::int AS round_bet_count
      FROM (
        SELECT amount, accepted_at, user_id,
               option_version_id = ${barrier.option_id} AS chosen,
               option_version_id = ${barrier.option_id} AND user_id = ${user_id} AS mine
        FROM teen_patti_bets WHERE round_id = ${barrier.id}
      ) AS bets
    `);
    if (!totals || totals.user_total === null || totals.option_total === null ||
        totals.first_bet_at === null || totals.last_bet_at === null) {
      throw new Error('Accepted Teen Patti bet aggregate is unavailable');
    }

    const response: BetResponse = {
      bet_id: bet.id,
      round_id: barrier.id,
      option_id: barrier.option_id,
      amount: amount.toString(),
      client_request_id: payload.client_request_id,
      wallet_balance: bot_bet ? '0' : debited_wallet!.balance_after.toString(),
      wallet_version: bot_bet ? 0 : debited_wallet!.version,
      accepted_at: bet.accepted_at.toISOString(),
    };
    const public_bet_event = buildTeenPattiBetPlacedPayload(
      {
        id: bet.id,
        round_id: barrier.id,
        option_id: barrier.option_id,
        amount,
        accepted_at: bet.accepted_at,
        user_total_amount: BigInt(totals.user_total),
        option_total_amount: BigInt(totals.option_total),
        bet_count: totals.bet_count,
        first_bet_at: totals.first_bet_at,
        last_bet_at: totals.last_bet_at,
        player_count: totals.player_count,
        round_bet_count: totals.round_bet_count,
      },
      attachUserId(user_id, resolveGameIdentitySync(user_id)),
    );

    await tx.idempotencyRecord.update({
      where: {
        user_id_scope_idempotency_key: {
          user_id,
          scope: TEEN_PATTI_IDEMPOTENCY_SCOPE,
          idempotency_key: payload.client_request_id,
        },
      },
      data: {
        status: IdempotencyStatus.completed,
        http_status: httpStatus.CREATED,
        response_body: toJsonSafe(response) as Prisma.InputJsonValue,
      },
    });

    await tx.outboxEvent.createMany({
      data: [
        {
          aggregate_type: 'teen_patti_bet',
          aggregate_id: bet.id,
          event_type: 'teen_patti.bet.accepted',
          socket_room: `user:${user_id}`,
          payload: toJsonSafe(response) as Prisma.InputJsonValue,
        },
        {
          aggregate_type: 'teen_patti_bet',
          aggregate_id: bet.id,
          event_type: 'teen_patti.bet.placed',
          socket_room: TEEN_PATTI_SOCKET_ROOM,
          payload: toJsonSafe(public_bet_event) as Prisma.InputJsonValue,
        },
        ...(bot_bet || !debited_wallet
          ? []
          : [{
              aggregate_type: 'wallet',
              aggregate_id: debited_wallet.id,
              event_type: 'wallet.balance.updated',
              socket_room: `user:${user_id}`,
              payload: {
                wallet_id: debited_wallet.id,
                balance: debited_wallet.balance_after.toString(),
                wallet_version: debited_wallet.version,
                reason: 'teen_patti_bet',
                round_id: barrier.id,
              } satisfies WalletBalanceUpdatedPayload,
            }]),
      ],
    });

    return response;
  });
};

const placeBet = async (user_id: string, payload: PlaceBetBody) => {
  if (await isBotUserId(user_id)) {
    return placeBetTransaction(user_id, payload);
  }
  const bet_id = randomUUID();
  try {
    // Seamless players: take the host debit before the transaction so no
    // HTTP call runs while the round row is locked.
    const prepaid = await preDebitSeamlessBet({
      userId: user_id,
      amount: BigInt(payload.amount),
      betId: bet_id,
      gameCode: TEEN_PATTI_GAME_CODE,
      roundId: payload.round_id,
      roundTable: 'teen_patti_rounds',
      idempotencyScope: TEEN_PATTI_IDEMPOTENCY_SCOPE,
      clientRequestId: payload.client_request_id,
    });
    // One bet transaction at a time per seamless player: simultaneous
    // taps collided here after the host had already taken the coins.
    const response = await withSeamlessBetLock(user_id, prepaid, () =>
      withWalletInitializationRetry(user_id, () =>
        placeBetTransaction(user_id, payload, bet_id, prepaid),
      ),
    );
    if (response.bet_id === bet_id) {
      await markSeamlessBetCommitted(bet_id);
    } else {
      // Answered from an earlier identical request: this attempt's debit
      // (if any) belongs to no bet and must be given back.
      await compensateFailedSeamlessBet(bet_id);
    }
    return response;
  } catch (error) {
    // The bet did not commit. If the host wallet already took the coins for
    // this bet (seamless mode), give them back right away.
    await compensateFailedSeamlessBet(bet_id);
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      const existing = await prisma.idempotencyRecord.findUnique({
        where: {
          user_id_scope_idempotency_key: {
            user_id,
            scope: TEEN_PATTI_IDEMPOTENCY_SCOPE,
            idempotency_key: payload.client_request_id,
          },
        },
      });
      if (
        existing?.request_hash === requestHash(payload) &&
        existing.status === IdempotencyStatus.completed &&
        existing.response_body
      ) {
        return existing.response_body as unknown as BetResponse;
      }
    }
    throw error;
  }
};

const getMyBets = async (user_id: string, page = 1, limit = 20) => {
  const pagination = getPagination(page, limit);
  const [items, total] = await prisma.$transaction([
    prisma.teenPattiBet.findMany({
      where: { user_id },
      select: {
        id: true,
        round_id: true,
        amount: true,
        accepted_at: true,
        round: { select: { round_number: true, status: true } },
        option: { select: publicOptionSelect },
        settlement: {
          select: {
            outcome: true,
            payout_amount: true,
            settled_at: true,
          },
        },
      },
      orderBy: { created_at: 'desc' },
      skip: pagination.skip,
      take: pagination.limit,
    }),
    prisma.teenPattiBet.count({ where: { user_id } }),
  ]);
  return { items, total, ...pagination };
};

const getRoundHistory = async (page = 1, limit = 20) => {
  const game = await prisma.game.findUnique({
    where: { code: TEEN_PATTI_GAME_CODE },
  });
  if (!game) {
    throw new AppError(httpStatus.NOT_FOUND, 'Teen Patti game not found');
  }

  const pagination = getPagination(page, limit);
  const where: Prisma.TeenPattiRoundWhereInput = {
    game_id: game.id,
    status: { in: public_result_statuses },
    result: { isNot: null },
  };

  const prefix = await historyPrefix(TEEN_PATTI_GAME_CODE, game.id);
  // Both public reads already use separate READ COMMITTED snapshots.
  // Avoid opening a transaction and waiting for the page before counting.
  const [items, recentTotal] = await Promise.all([
    prisma.teenPattiRound.findMany({
      where,
      select: {
        id: true,
        round_number: true,
        status: true,
        result_reveal_at: true,
        closed_at: true,
        result: { select: publicResultSelect },
      },
      orderBy: { round_number: 'desc' },
      skip: pagination.skip,
      take: pagination.limit,
    }),
    prisma.teenPattiRound.count({
      where: { ...where, round_number: { gt: prefix.through } },
    }),
  ]);
  const top_winners_by_round = await readHistoryWinners(
    items.flatMap((item) =>
      item.result ? [toLeaderboardTarget(item.result)] : [],
    ),
  );
  return {
    items: items.map((round) => ({
      ...round,
      result: decoratePublicResult(
        round.result,
        top_winners_by_round.get(round.id) ?? [],
      ),
    })),
    total: prefix.total + recentTotal,
    ...pagination,
  };
};

const getRound = async (round_id: string) => {
  const round = await prisma.teenPattiRound.findUnique({
    where: { id: round_id },
    select: {
      id: true,
      round_number: true,
      status: true,
      betting_started_at: true,
      betting_ends_at: true,
      locked_at: true,
      drawing_started_at: true,
      result_reveal_at: true,
      settled_at: true,
      closed_at: true,
      cancelled_at: true,
      cancellation_reason: true,
      config_version: { select: publicConfigSelect },
      result: { select: publicResultSelect },
    },
  });

  if (!round) {
    throw new AppError(httpStatus.NOT_FOUND, 'Round not found');
  }

  const result_is_public = public_result_statuses.includes(round.status);

  const preview = round.result
    ? buildTeenPattiPreview(round.result)
    : { preview_cards: [], result_commitment: null };

  const top_winners_by_round =
    result_is_public && round.result
      ? await getTeenPattiTopWinnersByRound([
          toLeaderboardTarget(round.result),
        ])
      : new Map<string, TeenPattiTopWinner[]>();

  return {
    ...round,
    preview_cards: preview.preview_cards,
    result_commitment: preview.result_commitment,
    result: result_is_public
      ? decoratePublicResult(
          round.result,
          top_winners_by_round.get(round.id) ?? [],
        )
      : null,
  };
};

const TeenPattiService = {
  getSnapshot,
  placeBet,
  getMyBets,
  getRoundHistory,
  getRound,
};

export default TeenPattiService;
