import httpStatus from 'http-status';
import {
  GreedyRoundStatus,
  IdempotencyStatus,
  Prisma,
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
import {
  getPlayerBettingBlockStatus,
  processSeamlessBetDebit,
  preDebitSeamlessBet,
  withPlayerBetLock,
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
  resolveGameIdentitySync,
} from '@/modules/game-bot/bot-identity';
import { getPagination } from '@/utils/pagination';
import { sha256 } from '@/utils/hash';
import { publicSpecial, specialPseudoOption } from '@/modules/special-rounds/special-round.results';
import { toJsonSafe } from '@/utils/json-safe';
import {
  GREEDY_CURRENCY_CODE,
  GREEDY_GAME_CODE,
  GREEDY_IDEMPOTENCY_SCOPE,
  GREEDY_SOCKET_ROOM,
} from './greedy.constant';
import type {
  BetResponse,
  GreedyBettorAggregate,
  GreedyTopWinner,
} from './greedy.types';
import type { PlaceBetBody } from './greedy.validation';
import type { WalletBalanceUpdatedPayload } from '@/modules/wallet/wallet.types';
import {
  buildGreedyBetPlacedPayload,
  computeGreedyDailyRoundNumber,
  deterministicGreedyBetId,
  greedyPhaseSequence,
  withSerializableRetry,
  withPayoutMultiplier,
  withPayoutMultipliers,
  winningOptionIndex,
} from './greedy.utils';
import {
  getGreedyTopWinnersByRound,
  type GreedyLeaderboardTarget,
} from './greedy.leaderboard';
import { randomUUID } from 'node:crypto';

const public_result_statuses: GreedyRoundStatus[] = [
  GreedyRoundStatus.result_revealed,
  GreedyRoundStatus.settling,
  GreedyRoundStatus.settled,
  GreedyRoundStatus.closed,
];

const publicOptionSelect = {
  id: true,
  code: true,
  name: true,
  image_url: true,
  display_order: true,
  payout_numerator: true,
  payout_denominator: true,
  is_enabled: true,
} satisfies Prisma.GreedyOptionVersionSelect;

const publicChipSelect = {
  id: true,
  amount: true,
  display_order: true,
  is_enabled: true,
} satisfies Prisma.GreedyChipValueVersionSelect;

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
} satisfies Prisma.GreedyConfigVersionSelect;

const publicResultSelect = {
  id: true,
  round_id: true,
  algorithm_version: true,
  generated_at: true,
  revealed_at: true,
  winning_option: { select: publicOptionSelect },
  special_type: true,
  special_option_ids: true,
} satisfies Prisma.GreedyRoundResultSelect;

const requestHash = (payload: PlaceBetBody): string =>
  sha256(
    [
      payload.round_id,
      payload.option_id,
      payload.amount,
      payload.client_request_id,
    ].join('|'),
  );

type ResultWithWinningOption = {
  round_id: string;
  winning_option: {
    id: string;
    payout_numerator: bigint;
    payout_denominator: bigint;
  } | null;
  special_type: string | null;
  special_option_ids: string[];
};

const toLeaderboardTarget = (
  result: ResultWithWinningOption,
): GreedyLeaderboardTarget => ({
  round_id: result.round_id,
  winners: result.winning_option
    ? [{
        option_id: result.winning_option.id,
        payout_numerator: result.winning_option.payout_numerator,
        payout_denominator: result.winning_option.payout_denominator,
      }]
    : [],
  // Special round: the leaderboard loads the group's own multipliers.
  special_option_ids: result.special_type ? result.special_option_ids : undefined,
});

const decorateResult = <T extends ResultWithWinningOption>(
  result: T | null,
  top_winners: GreedyTopWinner[] = [],
) => {
  if (!result) return null;
  return {
    ...result,
    winning_option: withPayoutMultiplier(
      result.winning_option ?? specialPseudoOption('greedy', result.special_type ?? ''),
    ),
    special: publicSpecial('greedy', result),
    top_winners,
  };
};

// A round's daily number never changes once the round exists, and every
// player polls the snapshot, so count today's rounds once per round.
const DAILY_ROUND_NUMBER_CACHE_MAX = 32;
const dailyRoundNumberCache = new Map<string, Promise<number>>();
const getCachedDailyRoundNumber = (
  round_id: string,
  compute: () => Promise<number>,
): Promise<number> => {
  const cached = dailyRoundNumberCache.get(round_id);
  if (cached) return cached;
  const pending = compute().catch((error) => {
    dailyRoundNumberCache.delete(round_id);
    throw error;
  });
  dailyRoundNumberCache.set(round_id, pending);
  while (dailyRoundNumberCache.size > DAILY_ROUND_NUMBER_CACHE_MAX) {
    const oldest = dailyRoundNumberCache.keys().next().value;
    if (oldest === undefined) break;
    dailyRoundNumberCache.delete(oldest);
  }
  return pending;
};

const readSnapshotWinners = snapshotWinners(getGreedyTopWinnersByRound);
const readHistoryWinners = snapshotWinners(getGreedyTopWinnersByRound);

const readPublicHistory = shareRead(() =>
  prisma.greedyRound.findMany({
    where: {
      game: { code: GREEDY_GAME_CODE },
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
  prisma.greedyConfigVersion.findMany({
    where: {
      OR: [
        {
          active_runtime_states: {
            some: { game: { code: GREEDY_GAME_CODE } },
          },
        },
        {
          rounds: {
            some: {
              game: { code: GREEDY_GAME_CODE },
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
    game,
    wallet,
    current_bets,
    history_candidates,
    config_candidates,
    current_result_candidate,
    current_bettor_groups,
  ] = await Promise.all([
    prisma.game.findUnique({
      where: { code: GREEDY_GAME_CODE },
      select: {
        id: true,
        code: true,
        name: true,
        status: true,
        greedy_runtime_state: {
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
                locked_at: true,
                drawing_started_at: true,
                result_reveal_at: true,
                created_at: true,
              },
            },
          },
        },
      },
    }),
    ensureWallet(user_id),
    prisma.greedyBet.findMany({
      where: {
        user_id,
        round: {
          game: { code: GREEDY_GAME_CODE },
          runtime_current: { isNot: null },
        },
      },
      select: {
        id: true,
        round_id: true,
        amount: true,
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
    readPublicHistory(),
    readPublicConfigs(),
    prisma.greedyRoundResult.findFirst({
      where: {
        round: {
          game: { code: GREEDY_GAME_CODE },
          runtime_current: { isNot: null },
        },
      },
      select: publicResultSelect,
    }),
    prisma.greedyBet.groupBy({
      by: ['round_id', 'option_version_id', 'user_id'],
      where: {
        round: {
          game: { code: GREEDY_GAME_CODE },
          runtime_current: { isNot: null },
        },
      },
      _sum: { amount: true },
      _count: { _all: true },
      _min: { accepted_at: true },
      _max: { accepted_at: true },
    }),
  ]);

  if (
    !game ||
    !game.greedy_runtime_state ||
    !game.greedy_runtime_state.active_config_version_id
  ) {
    throw new AppError(
      httpStatus.SERVICE_UNAVAILABLE,
      'Greedy game is not fully initialized',
    );
  }

  const current_round = game.greedy_runtime_state.current_round;
  const required_config_ids = new Set([
    game.greedy_runtime_state.active_config_version_id,
    ...(current_round ? [current_round.config_version_id] : []),
  ]);
  let config_versions = config_candidates;
  const missing_config_ids = [...required_config_ids].filter(
    (config_id) => !config_versions.some((config) => config.id === config_id),
  );
  if (missing_config_ids.length) {
    const fallback_configs = await prisma.greedyConfigVersion.findMany({
      where: { id: { in: missing_config_ids } },
      select: publicConfigSelect,
    });
    config_versions = [...config_versions, ...fallback_configs];
  }
  const active_config = config_versions.find(
    (config) =>
      config.id === game.greedy_runtime_state!.active_config_version_id,
  );
  const current_config = current_round
    ? config_versions.find(
        (config) => config.id === current_round.config_version_id,
      )
    : null;
  if (!active_config || (current_round && !current_config)) {
    throw new AppError(
      httpStatus.SERVICE_UNAVAILABLE,
      'Greedy game configuration is unavailable',
    );
  }

  const my_bets = current_round
    ? current_bets.filter((bet) => bet.round_id === current_round.id)
    : [];
  const history = history_candidates
    .filter((round) => round.id !== current_round?.id)
    .slice(0, 20);

  const result_is_public = current_round
    ? public_result_statuses.includes(current_round.status)
    : false;
  let current_result =
    current_result_candidate?.round_id === current_round?.id
      ? current_result_candidate
      : null;
  if (current_round && result_is_public && !current_result) {
    current_result = await prisma.greedyRoundResult.findUnique({
      where: { round_id: current_round.id },
      select: publicResultSelect,
    });
  }
  // During drawing the winner is still hidden, but clients need the stop index
  // so the highlight can land on the same option the server will reveal.
  if (
    current_round &&
    current_round.status === GreedyRoundStatus.drawing &&
    !current_result
  ) {
    current_result = await prisma.greedyRoundResult.findUnique({
      where: { round_id: current_round.id },
      select: publicResultSelect,
    });
  }

  const bettors: GreedyBettorAggregate[] = current_round
    ? await (async () => {
        const groups = current_bettor_groups
          .filter(
            (group) =>
              group.round_id === current_round.id &&
              group._sum.amount !== null &&
              group._min.accepted_at !== null &&
              group._max.accepted_at !== null &&
              !isBotUserIdSync(group.user_id),
          )
          .sort((left, right) => {
            const recent_difference =
              right._max.accepted_at!.getTime() - left._max.accepted_at!.getTime();
            if (recent_difference !== 0) return recent_difference;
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

  const leaderboard_targets: GreedyLeaderboardTarget[] = [
    ...(result_is_public && current_result
      ? [toLeaderboardTarget(current_result)]
      : []),
    ...history.flatMap((round) =>
      round.result ? [toLeaderboardTarget(round.result)] : [],
    ),
  ];
  const [top_winners_by_round, daily_round_number, betting_blocked] =
    await Promise.all([
      readSnapshotWinners(leaderboard_targets),
      current_round
        ? getCachedDailyRoundNumber(current_round.id, () =>
            computeGreedyDailyRoundNumber({
              gameId: game.id,
              roundNumber: current_round.round_number,
              roundCreatedAt:
                current_round.created_at ?? current_round.betting_started_at,
            }),
          )
        : Promise.resolve(null),
      getPlayerBettingBlockStatus(user_id),
    ]);

  const public_active_config = {
    ...active_config,
    options: withPayoutMultipliers(active_config.options),
  };
  const public_current_config = current_config
    ? {
        ...current_config,
        options: withPayoutMultipliers(current_config.options),
      }
    : null;

  const lock_anchor_at =
    current_round?.locked_at ?? current_round?.betting_ends_at ?? null;
  const lock_ends_at =
    current_round && lock_anchor_at && public_current_config
      ? new Date(lock_anchor_at.getTime() + public_current_config.lock_duration_ms)
      : null;
  const result_ends_at =
    current_round?.result_reveal_at && public_current_config
      ? new Date(
          current_round.result_reveal_at.getTime() +
            public_current_config.result_duration_ms,
        )
      : null;

  return {
    server_time: new Date(),
    game: { code: game.code, name: game.name, status: game.status },
    runtime: {
      status: game.greedy_runtime_state.status,
      revision: game.greedy_runtime_state.revision,
    },
    betting_blocked,
    active_config: public_active_config,
    round: current_round
      ? {
          id: current_round.id,
          round_number: current_round.round_number,
          daily_round_number: daily_round_number ?? 1,
          status: current_round.status,
          phase_seq: greedyPhaseSequence(current_round.status),
          betting_started_at: current_round.betting_started_at,
          betting_ends_at: current_round.betting_ends_at,
          locked_at: current_round.locked_at ?? null,
          lock_ends_at,
          drawing_started_at: current_round.drawing_started_at,
          result_reveal_at: current_round.result_reveal_at,
          result_ends_at,
          config_version_id: current_round.config_version_id,
          betting_duration_ms:
            public_current_config!.betting_duration_ms,
          lock_duration_ms: public_current_config!.lock_duration_ms,
          drawing_duration_ms:
            public_current_config!.drawing_duration_ms,
          result_duration_ms: public_current_config!.result_duration_ms,
          min_bet: public_current_config!.min_bet,
          max_single_bet: public_current_config!.max_single_bet,
          max_round_bet: public_current_config!.max_round_bet,
          options: public_current_config!.options,
          chip_values: public_current_config!.chip_values,
          bettors,
          winning_option_index:
            current_result?.winning_option &&
            (current_round.status === GreedyRoundStatus.drawing ||
              result_is_public)
              ? winningOptionIndex(
                  public_current_config!.options,
                  current_result.winning_option.id,
                )
              : null,
          // From drawing onward (like the stop index): which corner the draw lands on.
          special:
            current_result &&
            (current_round.status === GreedyRoundStatus.drawing || result_is_public)
              ? publicSpecial('greedy', current_result)
              : null,
          result: result_is_public
            ? decorateResult(
                current_result,
                top_winners_by_round.get(current_round.id) ?? [],
              )
            : null,
        }
      : null,
    wallet,
    my_bets: my_bets.map((bet) => ({
      ...bet,
      option: withPayoutMultiplier(bet.option),
    })),
    recent_history: history.map((round) => ({
      ...round,
      result: decorateResult(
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
        ${GREEDY_IDEMPOTENCY_SCOPE},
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
            scope: GREEDY_IDEMPOTENCY_SCOPE,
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

    // Lock the round row in shared mode for the duration of this bet transaction.
    // The worker needs an UPDATE lock to transition betting_open -> betting_locked,
    // so it must wait for every already-accepted/in-flight bet transaction to finish.
    // CURRENT_TIMESTAMP keeps the deadline decision on the database clock.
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
        payout_numerator: bigint | null;
        payout_denominator: bigint | null;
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
        betting_option.payout_numerator,
        betting_option.payout_denominator,
        config.min_bet,
        config.max_single_bet,
        config.max_round_bet
      FROM greedy_rounds AS game_round
      JOIN games AS game ON game.id = game_round.game_id
      JOIN greedy_config_versions AS config
        ON config.id = game_round.config_version_id
      LEFT JOIN greedy_runtime_state AS runtime
        ON runtime.game_id = game_round.game_id
      LEFT JOIN greedy_option_versions AS betting_option
        ON betting_option.id = ${payload.option_id}
        AND betting_option.config_version_id = game_round.config_version_id
        AND betting_option.is_enabled = TRUE
      WHERE game_round.id = ${payload.round_id}
      FOR SHARE OF game_round
    `);

    const barrier = round_barrier[0];
    if (barrier && barrier.game_status !== 'active') {
      throw new AppError(
        httpStatus.SERVICE_UNAVAILABLE,
        'Greedy game is not accepting bets',
      );
    }
    if (
      !barrier ||
      barrier.game_code !== GREEDY_GAME_CODE ||
      barrier.runtime_round_id !== barrier.id ||
      barrier.status !== GreedyRoundStatus.betting_open ||
      !barrier.betting_ends_at ||
      barrier.server_now >= barrier.betting_ends_at
    ) {
      throw new AppError(
        httpStatus.CONFLICT,
        'Betting is closed for this round',
      );
    }

    if (
      !barrier.option_id ||
      barrier.payout_numerator === null ||
      barrier.payout_denominator === null
    ) {
      throw new AppError(httpStatus.BAD_REQUEST, 'Invalid betting option');
    }

    if (amount < barrier.min_bet || amount > barrier.max_single_bet) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        `Bet must be between ${barrier.min_bet.toString()} and ${barrier.max_single_bet.toString()}`,
      );
    }

    const exposure = await tx.greedyBet.aggregate({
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
        gameCode: GREEDY_GAME_CODE,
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

    const bet = await tx.greedyBet.create({
      data: {
        id: bet_id,
        game_id: barrier.game_id,
        round_id: barrier.id,
        user_id,
        wallet_id: debited_wallet?.id ?? null,
        option_version_id: barrier.option_id,
        amount,
        payout_numerator: barrier.payout_numerator,
        payout_denominator: barrier.payout_denominator,
        client_request_id: payload.client_request_id,
        wallet_debit_ledger_id: ledger_id,
      },
    });
    const bettor_option_aggregate = await tx.greedyBet.aggregate({
      where: {
        round_id: barrier.id,
        option_version_id: barrier.option_id,
        user_id,
      },
      _sum: { amount: true },
      _count: { _all: true },
      _min: { accepted_at: true },
      _max: { accepted_at: true },
    });
    if (
      bettor_option_aggregate._sum.amount === null ||
      bettor_option_aggregate._min.accepted_at === null ||
      bettor_option_aggregate._max.accepted_at === null
    ) {
      throw new Error('Accepted Greedy bet aggregate is unavailable');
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
    const public_bet_event = buildGreedyBetPlacedPayload(
      {
        id: bet.id,
        round_id: barrier.id,
        option_id: barrier.option_id,
        amount,
        accepted_at: bet.accepted_at,
        total_amount: bettor_option_aggregate._sum.amount,
        bet_count: bettor_option_aggregate._count._all,
        first_bet_at: bettor_option_aggregate._min.accepted_at,
        last_bet_at: bettor_option_aggregate._max.accepted_at,
      },
      attachUserId(user_id, resolveGameIdentitySync(user_id)),
    );

    await tx.idempotencyRecord.update({
      where: {
        user_id_scope_idempotency_key: {
          user_id,
          scope: GREEDY_IDEMPOTENCY_SCOPE,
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
          aggregate_type: 'greedy_bet',
          aggregate_id: bet.id,
          event_type: 'greedy.bet.accepted',
          socket_room: `user:${user_id}`,
          payload: toJsonSafe(response) as Prisma.InputJsonValue,
        },
        {
          aggregate_type: 'greedy_bet',
          aggregate_id: bet.id,
          event_type: 'greedy.bet.placed',
          socket_room: GREEDY_SOCKET_ROOM,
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
                reason: 'greedy_bet',
                round_id: barrier.id,
              } satisfies WalletBalanceUpdatedPayload,
            }]),
      ],
    });

    return response;
  });
};

const findExistingIdempotentBet = async (
  user_id: string,
  client_request_id: string,
  expected_hash: string,
): Promise<BetResponse | null> => {
  if (typeof prisma.idempotencyRecord?.findUnique !== 'function') return null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const existing = await prisma.idempotencyRecord.findUnique({
      where: {
        user_id_scope_idempotency_key: {
          user_id,
          scope: GREEDY_IDEMPOTENCY_SCOPE,
          idempotency_key: client_request_id,
        },
      },
    });
    if (!existing) return null;
    if (existing.request_hash !== expected_hash) {
      throw new AppError(
        httpStatus.CONFLICT,
        'Idempotency key was already used for another request',
      );
    }
    if (existing.status === IdempotencyStatus.completed && existing.response_body) {
      return existing.response_body as unknown as BetResponse;
    }
    if (existing.status !== IdempotencyStatus.processing) {
      return null;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
};

const placeBet = async (user_id: string, payload: PlaceBetBody) => {
  if (await isBotUserId(user_id)) {
    return placeBetTransaction(user_id, payload);
  }
  const req_hash = requestHash(payload);
  const bet_id = deterministicGreedyBetId(
    user_id,
    GREEDY_IDEMPOTENCY_SCOPE,
    payload.client_request_id,
  );

  return withPlayerBetLock(user_id, async () => {
    const replayed = await findExistingIdempotentBet(
      user_id,
      payload.client_request_id,
      req_hash,
    );
    if (replayed) return replayed;

    try {
      // Seamless players: take (or recover) the host debit before the DB
      // transaction so no HTTP call runs while the round row is locked.
      const prepaid = await preDebitSeamlessBet({
        userId: user_id,
        amount: BigInt(payload.amount),
        betId: bet_id,
        gameCode: GREEDY_GAME_CODE,
        roundId: payload.round_id,
        roundTable: 'greedy_rounds',
        idempotencyScope: GREEDY_IDEMPOTENCY_SCOPE,
        clientRequestId: payload.client_request_id,
      });
      const response = await withWalletInitializationRetry(user_id, () =>
        placeBetTransaction(user_id, payload, bet_id, prepaid),
      );
      if (response.bet_id === bet_id) {
        await markSeamlessBetCommitted(bet_id);
      } else {
        await compensateFailedSeamlessBet(bet_id);
      }
      return response;
    } catch (error) {
      const isAmbiguousTimeout =
        error instanceof AppError &&
        error.statusCode === httpStatus.GATEWAY_TIMEOUT;
      // On definitive failures after pre-debit (e.g. round closed right at
      // deadline), refund the host debit immediately. On an ambiguous gateway
      // timeout, leave the journal row pending so an immediate client retry
      // with the same client_request_id can recover a late-landing debit
      // without losing a paid bet (or the background reconciler refunds it if
      // abandoned).
      if (!isAmbiguousTimeout) {
        await compensateFailedSeamlessBet(bet_id);
      }
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const existing = await findExistingIdempotentBet(
          user_id,
          payload.client_request_id,
          req_hash,
        );
        if (existing) return existing;
      }
      throw error;
    }
  });
};

const getMyBets = async (user_id: string, page = 1, limit = 20) => {
  const pagination = getPagination(page, limit);
  const [items, total] = await prisma.$transaction([
    prisma.greedyBet.findMany({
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
    prisma.greedyBet.count({ where: { user_id } }),
  ]);
  return {
    items: items.map((item) => ({
      ...item,
      option: withPayoutMultiplier(item.option),
    })),
    total,
    ...pagination,
  };
};

const getRoundHistory = async (page = 1, limit = 20) => {
  const game = await prisma.game.findUnique({
    where: { code: GREEDY_GAME_CODE },
  });
  if (!game) {
    throw new AppError(httpStatus.NOT_FOUND, 'Greedy game not found');
  }

  const pagination = getPagination(page, limit);
  const where: Prisma.GreedyRoundWhereInput = {
    game_id: game.id,
    status: {
      in: [
        GreedyRoundStatus.result_revealed,
        GreedyRoundStatus.settling,
        GreedyRoundStatus.settled,
        GreedyRoundStatus.closed,
      ],
    },
    result: { isNot: null },
  };

  const prefix = await historyPrefix(GREEDY_GAME_CODE, game.id);
  // Both public reads already use separate READ COMMITTED snapshots.
  // Avoid opening a transaction and waiting for the page before counting.
  const [items, recentTotal] = await Promise.all([
    prisma.greedyRound.findMany({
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
    prisma.greedyRound.count({
      where: { ...where, round_number: { gt: prefix.through } },
    }),
  ]);
  const top_winners_by_round = await readHistoryWinners(
    items.flatMap((item) =>
      item.result ? [toLeaderboardTarget(item.result)] : [],
    ),
  );
  return {
    items: items.map((item) => ({
      ...item,
      result: decorateResult(
        item.result,
        top_winners_by_round.get(item.id) ?? [],
      ),
    })),
    total: prefix.total + recentTotal,
    ...pagination,
  };
};

const getRound = async (round_id: string) => {
  const round = await prisma.greedyRound.findUnique({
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
  const top_winners_by_round =
    result_is_public && round.result
      ? await getGreedyTopWinnersByRound([
          toLeaderboardTarget(round.result),
        ])
      : new Map<string, GreedyTopWinner[]>();
  const result = result_is_public
    ? decorateResult(
        round.result,
        top_winners_by_round.get(round.id) ?? [],
      )
    : null;

  return {
    ...round,
    config_version: {
      ...round.config_version,
      options: withPayoutMultipliers(round.config_version.options),
    },
    result,
  };
};

const GreedyService = {
  getSnapshot,
  placeBet,
  getMyBets,
  getRoundHistory,
  getRound,
};

export default GreedyService;
