import { lockElapsed, resultEndsAt } from './round-timing';
import {
  GameStatus,
  GreedyClassicRoundStatus,
  GreedyClassicRuntimeStatus,
  Prisma,
  SettlementOutcome,
  WalletLedgerType,
} from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { queueSeamlessCreditIfNeeded } from '@/modules/platform-integration/seamless-wallet.services';
import { seamlessKeys } from '@/modules/platform-integration/seamless-transfer.services';
import { redisClient } from '@/infrastructure/redis/redis.client';
import { ensureWallet } from '@/modules/wallet/wallet.services';
import type { WalletBalanceUpdatedPayload } from '@/modules/wallet/wallet.types';
import {
  GREEDY_CLASSIC_GAME_CODE,
  GREEDY_CLASSIC_RNG_ALGORITHM_VERSION,
  GREEDY_CLASSIC_RNG_ALGORITHM_VERSION_BIASED,
  GREEDY_CLASSIC_SOCKET_ROOM,
} from '@/modules/greedy-classic/greedy-classic.constant';
import { getGreedyClassicTopWinnersByRound } from '@/modules/greedy-classic/greedy-classic.leaderboard';
import {
  allocateGreedyClassicWinningBetPayouts,
  winningOptionIndex,
  withSerializableRetry,
} from '@/modules/greedy-classic/greedy-classic.utils';
import { sha256 } from '@/utils/hash';
import { claimSpecialTrigger, decideSpecialRound, type SpecialDecision } from '@/modules/special-rounds/special-round.service';
import { specialWinnerToken } from '@/modules/special-rounds/special-round.engine';
import { allocateSpecialRoundPayouts } from '@/modules/special-rounds/special-round.engine';
import {
  SPECIAL_ALGORITHM_VERSION,
  loadSpecialWinners,
  publicSpecial,
  specialPseudoOption,
} from '@/modules/special-rounds/special-round.results';
import { recordSpecialRoundMoney, recordSpecialRoundSettled } from '@/modules/special-rounds/special-round.stats';
import { getTodayDateString } from '@/modules/game-bot/profit-steering.service';
import { logger } from '@/utils/logger';
import { selectRoundWinner } from '@/modules/game-bot/select-round-winner';
import { loadHouseBalanceConfig, loadUserRoundWinRules } from '@/modules/game-bot/house-balance.service';
import { doesSpecialRoundBreakUserCaps } from '@/modules/game-bot/user-profit-cap';
import { finishPlanRound, reservePlanRound, withFreshPlanDecision } from '@/modules/game-bot/outcome-plan.service';
import { loadGreedyClassicRoundBets } from '@/modules/game-bot/biased-round';
import { getGameBotPolicy } from '@/modules/game-bot/bot-policy';
import { isBotUserIdSync } from '@/modules/game-bot/bot-identity';
import {
  applyPlayerRiskAfterRound,
  optionMultiplier,
} from '@/modules/game-bot/player-risk';
import { recordSettledRoundFinancials } from '@/modules/game-bot/profit-steering.service';

const SETTLEMENT_BATCH_USERS = 50;
const REFUND_BATCH_USERS = 50;

const cacheRound = async (round_id: string | null): Promise<void> => {
  if (!redisClient.isReady) return;
  if (!round_id) {
    await redisClient.del('greedy-classic:current_round');
    return;
  }
  const round = await prisma.greedyClassicRound.findUnique({
    where: { id: round_id },
    include: { result: true },
  });
  if (round) {
    await redisClient.set('greedy-classic:current_round', JSON.stringify({
      id: round.id,
      round_number: round.round_number.toString(),
      status: round.status,
      betting_ends_at: round.betting_ends_at?.toISOString() ?? null,
      result_reveal_at: round.result_reveal_at?.toISOString() ?? null,
      updated_at: round.updated_at.toISOString(),
    }), { EX: 120 });
  }
};

const createRoundIfNeeded = async (): Promise<void> => {
  const created = await withSerializableRetry(async (tx) => {
    const game = await tx.game.findUnique({ where: { code: GREEDY_CLASSIC_GAME_CODE } });
    if (!game || game.status !== GameStatus.active) return null;

    const runtime = await tx.greedyClassicRuntimeState.findUnique({
      where: { game_id: game.id },
      include: {
        active_config_version: {
          include: {
            options: {
              where: { is_enabled: true },
              orderBy: { display_order: 'asc' },
            },
            chip_values: {
              where: { is_enabled: true },
              orderBy: { display_order: 'asc' },
            },
          },
        },
      },
    });

    if (
      !runtime ||
      runtime.status !== GreedyClassicRuntimeStatus.running ||
      runtime.current_round_id ||
      !runtime.active_config_version
    ) {
      return null;
    }

    const database_now_rows = await tx.$queryRaw<Array<{ database_now: Date }>>(
      Prisma.sql`SELECT CURRENT_TIMESTAMP AS database_now`,
    );
    const database_now = database_now_rows[0]?.database_now;
    if (!database_now) throw new Error('Database time unavailable');

    const now = database_now;
    const round_number = runtime.last_round_number + 1n;
    const config = runtime.active_config_version;
    const betting_ends_at = new Date(now.getTime() + config.betting_duration_ms);

    const round = await tx.greedyClassicRound.create({
      data: {
        game_id: game.id,
        round_number,
        config_version_id: config.id,
        status: GreedyClassicRoundStatus.betting_open,
        betting_started_at: now,
        betting_ends_at,
      },
    });

    await tx.greedyClassicRuntimeState.update({
      where: { game_id: game.id },
      data: {
        current_round_id: round.id,
        last_round_number: round_number,
        revision: { increment: 1 },
      },
    });

    await tx.outboxEvent.create({
      data: {
        aggregate_type: 'greedy_classic_round',
        aggregate_id: round.id,
        event_type: 'greedy_classic.round.opened',
        socket_room: GREEDY_CLASSIC_SOCKET_ROOM,
        payload: {
          round_id: round.id,
          round_number: round_number.toString(),
          betting_started_at: now.toISOString(),
          betting_ends_at: betting_ends_at.toISOString(),
          options: config.options.map((option) => ({
            id: option.id,
            code: option.code,
            name: option.name,
            image_url: option.image_url,
            display_order: option.display_order,
            payout_numerator: option.payout_numerator.toString(),
            payout_denominator: option.payout_denominator.toString(),
          })),
          chip_values: config.chip_values.map((chip) => ({
            id: chip.id,
            amount: chip.amount.toString(),
            display_order: chip.display_order,
          })),
        },
      },
    });

    return round;
  });

  if (created) await cacheRound(created.id);
};

const lockRound = async (round_id: string): Promise<void> => {
  const locked_at = await withSerializableRetry(async (tx) => {
    // UPDATE conflicts with the FOR SHARE lock held by in-flight accepted bets.
    // This creates a hard barrier: once this transition commits, no bet from
    // the betting phase can still commit afterward.
    const rows = await tx.$queryRaw<Array<{ locked_at: Date }>>(Prisma.sql`
      UPDATE greedy_classic_rounds
      SET
        status = 'betting_locked'::greedy_classic_round_status,
        locked_at = CURRENT_TIMESTAMP,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ${round_id}
        AND status = 'betting_open'::greedy_classic_round_status
        AND betting_ends_at <= CURRENT_TIMESTAMP
      RETURNING locked_at
    `);

    const transitioned_at = rows[0]?.locked_at;
    if (!transitioned_at) return null;

    await tx.outboxEvent.create({
      data: {
        aggregate_type: 'greedy_classic_round',
        aggregate_id: round_id,
        event_type: 'greedy_classic.round.locked',
        socket_room: GREEDY_CLASSIC_SOCKET_ROOM,
        payload: { round_id, locked_at: transitioned_at.toISOString() },
      },
    });
    return transitioned_at;
  });

  if (locked_at) await cacheRound(round_id);
};

const saveSpecialResult = async (
  round: { id: string; config_version_id: string },
  special: SpecialDecision,
  generated_at: Date,
): Promise<void> => {
  const audit_hash = sha256([
    round.id,
    round.config_version_id,
    specialWinnerToken(special.special_type, special.option_ids),
    SPECIAL_ALGORITHM_VERSION,
    special.entropy_digest,
    generated_at.toISOString(),
  ].join('|'));
  await withSerializableRetry(async (tx) => {
    const current = await tx.greedyClassicRound.findUnique({ where: { id: round.id }, include: { result: true } });
    if (!current || current.status !== GreedyClassicRoundStatus.betting_locked || current.result) return;
    await claimSpecialTrigger(tx, special, round.id);
    await tx.greedyClassicRoundResult.create({
      data: {
        round_id: round.id,
        winning_option_version_id: null,
        special_type: special.special_type,
        special_option_ids: special.option_ids,
        special_probability_ppb: special.probability_ppb,
        algorithm_version: SPECIAL_ALGORITHM_VERSION,
        config_version_id: round.config_version_id,
        entropy_digest: special.entropy_digest,
        audit_hash,
        generated_at,
      },
    });
    await tx.greedyClassicRound.update({
      where: { id: round.id },
      data: { status: GreedyClassicRoundStatus.result_ready, result_generated_at: generated_at },
    });
  });
  logger.info('special_round_drawn', { game_code: 'greedy-classic', round_id: round.id, special_type: special.special_type, source: special.source });
};

/** Winning options (with their own multipliers) of a stored result. */
const resultWinners = async (
  result: { winning_option_version_id: string | null; special_option_ids: string[] },
  db: Prisma.TransactionClient | typeof prisma = prisma,
) => {
  if (result.winning_option_version_id) {
    const option = await db.greedyClassicOptionVersion.findUniqueOrThrow({
      where: { id: result.winning_option_version_id },
      select: { id: true, payout_numerator: true, payout_denominator: true },
    });
    return [{ option_id: option.id, payout_numerator: option.payout_numerator, payout_denominator: option.payout_denominator }];
  }
  return loadSpecialWinners('greedy-classic', result.special_option_ids, db);
};

const generateResult = async (round_id: string): Promise<void> => {
  const round = await prisma.greedyClassicRound.findUnique({
    where: { id: round_id },
    include: {
      config_version: {
        include: { options: { where: { is_enabled: true }, orderBy: { display_order: 'asc' } } },
      },
      result: true,
    },
  });
  if (!round || round.status !== GreedyClassicRoundStatus.betting_locked || round.result) return;
  if (!round.locked_at) return;
  const database_now_rows = await prisma.$queryRaw<Array<{ database_now: Date }>>(
    Prisma.sql`SELECT CURRENT_TIMESTAMP AS database_now`,
  );
  const database_now = database_now_rows[0]?.database_now;
  if (!database_now) throw new Error('Database time unavailable');

  const options = round.config_version.options;
  // Betting is locked, so the round's bets are final.
  const round_bets = await loadGreedyClassicRoundBets(round.id);
  // One independent draw per round: special rounds bypass the profit/loss
  // selection, except a random special round may not push a player past their
  // monthly profit cap or reward a micro-win-throttled account.
  const human_ids = [...new Set(round_bets.filter((bet) => !bet.is_bot && bet.amount > 0n).map((bet) => bet.user_id))];
  let special: SpecialDecision | null = await decideSpecialRound({
    game_code: 'greedy-classic',
    round_id: round.id,
    options,
    real_player_count: human_ids.length,
  });
  if (special && special.source === 'random' && human_ids.length > 0) {
    const balance = await loadHouseBalanceConfig();
    const user_rules = await loadUserRoundWinRules(human_ids, balance);
    if (doesSpecialRoundBreakUserCaps(options, special.option_ids, round_bets, user_rules)) {
      special = null;
    }
  }
  if (special) {
    await saveSpecialResult(round, special, database_now);
    await cacheRound(round_id);
    return;
  }
  const policy = await getGameBotPolicy('greedy-classic');
  const biased = await selectRoundWinner({
    options,
    bets: round_bets,
    policy,
    game_code: 'greedy-classic',
    round_started_at: round.betting_started_at ?? round.created_at,
  });
  const winner = options.find((option) => option.id === biased.option_id) ?? options[options.length - 1];
  if (!winner) throw new Error('Greedy result winner could not be selected');

  const generated_at = database_now;
  const algorithm_version =
    biased.algorithm_suffix !== 'natural-v1'
      ? GREEDY_CLASSIC_RNG_ALGORITHM_VERSION_BIASED
      : GREEDY_CLASSIC_RNG_ALGORITHM_VERSION;
  const audit_hash = sha256([
    round.id,
    round.config_version_id,
    winner.id,
    algorithm_version,
    biased.entropy_digest,
    generated_at.toISOString(),
  ].join('|'));

  await withSerializableRetry(async (tx) => {
    const current = await tx.greedyClassicRound.findUnique({ where: { id: round.id }, include: { result: true } });
    if (!current || current.status !== GreedyClassicRoundStatus.betting_locked || current.result) return;
    await reservePlanRound(tx, round.id, biased.plan_reservation);

    await tx.greedyClassicRoundResult.create({
      data: {
        round_id: round.id,
        winning_option_version_id: winner.id,
        algorithm_version,
        config_version_id: round.config_version_id,
        entropy_digest: biased.entropy_digest,
        audit_hash,
        generated_at,
      },
    });
    await tx.greedyClassicRound.update({
      where: { id: round.id },
      data: { status: GreedyClassicRoundStatus.result_ready, result_generated_at: generated_at },
    });
  });
  await cacheRound(round_id);
};

const startDrawing = async (round_id: string): Promise<void> => {
  const round = await prisma.greedyClassicRound.findUnique({
    where: { id: round_id },
    include: {
      config_version: {
        include: {
          options: {
            where: { is_enabled: true },
            orderBy: { display_order: 'asc' },
          },
        },
      },
      result: true,
    },
  });
  if (
    !round ||
    round.status !== GreedyClassicRoundStatus.result_ready ||
    !round.result
  ) {
    return;
  }

  const database_now_rows = await prisma.$queryRaw<Array<{ database_now: Date }>>(
    Prisma.sql`SELECT CURRENT_TIMESTAMP AS database_now`,
  );
  const database_now = database_now_rows[0]?.database_now;
  if (!database_now) throw new Error('Database time unavailable');
  if (!lockElapsed(round.locked_at, round.config_version.lock_duration_ms, database_now)) return;
  const drawing_started_at = database_now;
  const result_reveal_at = new Date(
    drawing_started_at.getTime() + round.config_version.drawing_duration_ms,
  );
  // A special round has no single option to stop on: clients land on the corner label.
  const winning_option_index = round.result.winning_option_version_id
    ? winningOptionIndex(round.config_version.options, round.result.winning_option_version_id)
    : null;
  const special = publicSpecial('greedy-classic', round.result);
  const transitioned = await withSerializableRetry(async (tx) => {
    const updated = await tx.greedyClassicRound.updateMany({
      where: { id: round.id, status: GreedyClassicRoundStatus.result_ready },
      data: {
        status: GreedyClassicRoundStatus.drawing,
        drawing_started_at,
        result_reveal_at,
      },
    });
    if (!updated.count) return false;

    await tx.outboxEvent.create({
      data: {
        aggregate_type: 'greedy_classic_round',
        aggregate_id: round.id,
        event_type: 'greedy_classic.round.drawing',
        socket_room: GREEDY_CLASSIC_SOCKET_ROOM,
        payload: {
          round_id: round.id,
          drawing_started_at: drawing_started_at.toISOString(),
          result_reveal_at: result_reveal_at.toISOString(),
          winning_option_index,
          special,
        },
      },
    });
    return true;
  });

  if (transitioned) await cacheRound(round_id);
};

const revealResult = async (round_id: string): Promise<void> => {
  const round = await prisma.greedyClassicRound.findUnique({
    where: { id: round_id },
    include: {
      config_version: {
        include: {
          options: {
            where: { is_enabled: true },
            orderBy: { display_order: 'asc' },
          },
        },
      },
      result: { include: { winning_option: true } },
    },
  });
  if (!round || round.status !== GreedyClassicRoundStatus.drawing || !round.result || !round.result_reveal_at) return;
  const database_now_rows = await prisma.$queryRaw<Array<{ database_now: Date }>>(
    Prisma.sql`SELECT CURRENT_TIMESTAMP AS database_now`,
  );
  const database_now = database_now_rows[0]?.database_now;
  if (!database_now || database_now < round.result_reveal_at) return;

  const revealed_at = database_now;
  const special = publicSpecial('greedy-classic', round.result);
  const shown_option = round.result.winning_option ?? specialPseudoOption('greedy-classic', round.result.special_type ?? '');
  const winning_option_index = round.result.winning_option
    ? winningOptionIndex(round.config_version.options, round.result.winning_option.id)
    : null;
  const top_winners_by_round = await getGreedyClassicTopWinnersByRound([
    { round_id: round.id, winners: await resultWinners(round.result) },
  ]);
  await withSerializableRetry(async (tx) => {
    const updated = await tx.greedyClassicRound.updateMany({
      where: { id: round.id, status: GreedyClassicRoundStatus.drawing },
      data: { status: GreedyClassicRoundStatus.result_revealed },
    });
    if (!updated.count) return;
    await tx.greedyClassicRoundResult.update({ where: { round_id: round.id }, data: { revealed_at } });
    await tx.outboxEvent.create({
      data: {
        aggregate_type: 'greedy_classic_round', aggregate_id: round.id,
        event_type: 'greedy_classic.round.result', socket_room: GREEDY_CLASSIC_SOCKET_ROOM,
        payload: {
          round_id: round.id,
          winning_option_index,
          winning_option: {
            id: shown_option.id,
            code: shown_option.code,
            name: shown_option.name,
            image_url: shown_option.image_url,
            payout_numerator: shown_option.payout_numerator.toString(),
            payout_denominator: shown_option.payout_denominator.toString(),
          },
          special,
          top_winners: top_winners_by_round.get(round.id) ?? [],
          revealed_at: revealed_at.toISOString(),
        },
      },
    });
  });
  await cacheRound(round_id);
};

const startSettlement = async (round_id: string): Promise<void> => {
  const database_now_rows = await prisma.$queryRaw<Array<{ database_now: Date }>>(
    Prisma.sql`SELECT CURRENT_TIMESTAMP AS database_now`,
  );
  const database_now = database_now_rows[0]?.database_now;
  if (!database_now) return;
  await prisma.greedyClassicRound.updateMany({
    where: { id: round_id, status: GreedyClassicRoundStatus.result_revealed },
    data: { status: GreedyClassicRoundStatus.settling, settlement_started_at: database_now },
  });
};

const pendingSettlementUsers = async (round_id: string): Promise<string[]> => {
  const rows = await prisma.$queryRaw<Array<{ user_id: string }>>(Prisma.sql`
    SELECT DISTINCT b.user_id
    FROM greedy_classic_bets b
    LEFT JOIN greedy_classic_bet_settlements s ON s.bet_id = b.id
    WHERE b.round_id = ${round_id} AND s.id IS NULL
    LIMIT ${SETTLEMENT_BATCH_USERS}
  `);
  return rows.map((row) => row.user_id);
};

const settleUser = async (round_id: string, user_id: string): Promise<void> => {
  await withSerializableRetry(async (tx) => {
    const result = await tx.greedyClassicRoundResult.findUnique({
      where: { round_id },
      include: {
        winning_option: {
          select: { payout_numerator: true, payout_denominator: true },
        },
      },
    });
    if (!result) throw new Error('Cannot settle a round without a result');

    const bets = await tx.greedyClassicBet.findMany({
      where: { round_id, user_id, settlement: null },
      orderBy: [{ accepted_at: 'asc' }, { id: 'asc' }],
    });
    if (!bets.length) return;

    // Normal round: one winning option. Special round: every option of the
    // winning group, each at its own multiplier. Same allocation either way.
    const winners = await resultWinners(result, tx);
    const {
      winning_bet_ids,
      total_winning_stake,
      total_payout,
      payout_by_bet,
    } = allocateSpecialRoundPayouts(bets, winners);
    const winning_bet_count = winning_bet_ids.size;

    const settlement_rows = bets.map((bet) => {
      const is_win = winning_bet_ids.has(bet.id);
      return {
        round_id,
        bet_id: bet.id,
        result_id: result.id,
        outcome: is_win ? SettlementOutcome.win : SettlementOutcome.loss,
        payout_amount: payout_by_bet.get(bet.id) ?? 0n,
      };
    });

    await tx.greedyClassicBetSettlement.createMany({ data: settlement_rows, skipDuplicates: true });

    if (total_payout > 0n && !isBotUserIdSync(user_id)) {
      const existing_payout = await tx.greedyClassicUserPayout.findUnique({
        where: { round_id_user_id: { round_id, user_id } },
      });
      if (!existing_payout) {
        const wallet = await ensureWallet(user_id, tx);
        const updated_wallet = await tx.wallet.update({
          where: { id: wallet.id },
          data: { balance: { increment: total_payout }, version: { increment: 1 } },
        });
        const ledger = await tx.walletLedger.create({
          data: {
            wallet_id: wallet.id,
            user_id,
            game_id: (await tx.greedyClassicRound.findUniqueOrThrow({ where: { id: round_id }, select: { game_id: true } })).game_id,
            type: WalletLedgerType.win_credit,
            amount: total_payout,
            balance_before: wallet.balance,
            balance_after: updated_wallet.balance,
            reference_type: 'greedy_classic_round_payout',
            reference_id: round_id,
          },
        });
        // Seamless players: pay the win into the host wallet. Queued in this
        // same transaction, delivered after commit, retried until acknowledged.
        await queueSeamlessCreditIfNeeded(tx, {
          userId: user_id,
          amount: total_payout,
          type: 'game_payout',
          idempotencyKey: seamlessKeys.roundPayout(round_id, user_id),
          gameCode: GREEDY_CLASSIC_GAME_CODE,
          roundId: round_id,
        });
        await tx.greedyClassicUserPayout.create({
          data: {
            round_id,
            user_id,
            wallet_id: wallet.id,
            winning_bet_count,
            total_winning_stake,
            total_payout,
            wallet_ledger_id: ledger.id,
          },
        });
        await tx.outboxEvent.create({
          data: {
            aggregate_type: 'wallet', aggregate_id: wallet.id,
            event_type: 'wallet.balance.updated', socket_room: `user:${user_id}`,
            payload: {
              wallet_id: wallet.id,
              balance: updated_wallet.balance.toString(),
              wallet_version: updated_wallet.version,
              reason: 'greedy_classic_win',
              round_id,
              payout: total_payout.toString(),
            } satisfies WalletBalanceUpdatedPayload,
          },
        });
      }
    }

    if (!isBotUserIdSync(user_id) && result.special_type) {
      // Reports count the special round as usual; the steering leaves it out.
      await recordSpecialRoundMoney(tx, {
        game_code: 'greedy-classic',
        stat_date: getTodayDateString(),
        special_type: result.special_type,
        wagered: bets.reduce((sum, b) => sum + b.amount, 0n),
        paid_out: total_payout,
      });
    }

    if (!isBotUserIdSync(user_id)) {
      const policy = await getGameBotPolicy('greedy-classic');
      // A special win never puts a player into cooling or a jackpot lock.
      if (result.winning_option) await applyPlayerRiskAfterRound(
        {
          user_id,
          won: total_payout > 0n,
          payout: total_payout,
          multiplier: optionMultiplier(
            result.winning_option.payout_numerator,
            result.winning_option.payout_denominator,
          ),
          policy,
        },
        tx,
      );

      const user_stake = bets.reduce((sum, b) => sum + b.amount, 0n);
      await recordSettledRoundFinancials(
        {
          game_code: 'greedy-classic',
          round_id,
          human_bets: [
            {
              user_id,
              stake: user_stake,
              bet_count: bets.length,
              payout: total_payout,
            },
          ],
        },
        tx,
      );
    }
  });
};

const settleRoundBatch = async (round_id: string): Promise<void> => {
  const users = await pendingSettlementUsers(round_id);
  if (!users.length) {
    const settled_at = new Date();
    const transitioned = await withSerializableRetry(async (tx) => {
      const updated = await tx.greedyClassicRound.updateMany({
        where: { id: round_id, status: GreedyClassicRoundStatus.settling },
        data: { status: GreedyClassicRoundStatus.settled, settled_at },
      });
      if (!updated.count) return false;
      await finishPlanRound(tx, 'greedy-classic', round_id);
      const settled_result = await tx.greedyClassicRoundResult.findUnique({ where: { round_id }, select: { special_type: true } });
      if (settled_result?.special_type) {
        await recordSpecialRoundSettled(tx, { game_code: 'greedy-classic', stat_date: getTodayDateString(), special_type: settled_result.special_type });
      }

      await tx.outboxEvent.create({
        data: {
          aggregate_type: 'greedy_classic_round',
          aggregate_id: round_id,
          event_type: 'greedy_classic.round.settled',
          socket_room: GREEDY_CLASSIC_SOCKET_ROOM,
          payload: { round_id, settled_at: settled_at.toISOString() },
        },
      });
      return true;
    });

    if (transitioned) await cacheRound(round_id);
    return;
  }

  for (const user_id of users) await settleUser(round_id, user_id);
};

const closeSettledRound = async (round_id: string): Promise<void> => {
  const round = await prisma.greedyClassicRound.findUnique({
    where: { id: round_id },
    include: { config_version: true, result: { select: { revealed_at: true } } },
  });
  if (!round || round.status !== GreedyClassicRoundStatus.settled || !round.result_reveal_at) return;
  const close_at = resultEndsAt(
    round.result_reveal_at,
    round.result?.revealed_at,
    round.config_version.result_duration_ms,
  ).getTime();
  const database_now_rows = await prisma.$queryRaw<Array<{ database_now: Date }>>(
    Prisma.sql`SELECT CURRENT_TIMESTAMP AS database_now`,
  );
  const database_now = database_now_rows[0]?.database_now;
  if (!database_now || database_now.getTime() < close_at) return;

  const now = database_now;
  await withSerializableRetry(async (tx) => {
    const updated = await tx.greedyClassicRound.updateMany({
      where: { id: round_id, status: GreedyClassicRoundStatus.settled },
      data: { status: GreedyClassicRoundStatus.closed, closed_at: now },
    });
    if (!updated.count) return;
    await tx.greedyClassicRuntimeState.updateMany({
      where: { current_round_id: round_id },
      data: { current_round_id: null, revision: { increment: 1 } },
    });
    await tx.outboxEvent.create({
      data: {
        aggregate_type: 'greedy_classic_round', aggregate_id: round_id,
        event_type: 'greedy_classic.round.closed', socket_room: GREEDY_CLASSIC_SOCKET_ROOM,
        payload: { round_id, closed_at: now.toISOString() },
      },
    });
  });
  await cacheRound(null);
};

const pendingRefundUsers = async (round_id: string): Promise<string[]> => {
  const rows = await prisma.$queryRaw<Array<{ user_id: string }>>(Prisma.sql`
    SELECT DISTINCT b.user_id
    FROM greedy_classic_bets b
    LEFT JOIN greedy_classic_user_refunds r ON r.round_id = b.round_id AND r.user_id = b.user_id
    WHERE b.round_id = ${round_id} AND r.id IS NULL
    LIMIT ${REFUND_BATCH_USERS}
  `);
  return rows.map((row) => row.user_id);
};

const refundUser = async (round_id: string, user_id: string): Promise<void> => {
  await withSerializableRetry(async (tx) => {
    const existing = await tx.greedyClassicUserRefund.findUnique({ where: { round_id_user_id: { round_id, user_id } } });
    if (existing) return;
    const bets = await tx.greedyClassicBet.findMany({ where: { round_id, user_id } });
    if (!bets.length) return;
    const total_bet_amount = bets.reduce((sum, bet) => sum + bet.amount, 0n);
    const wallet = await ensureWallet(user_id, tx);
    const updated_wallet = await tx.wallet.update({
      where: { id: wallet.id },
      data: { balance: { increment: total_bet_amount }, version: { increment: 1 } },
    });
    const round = await tx.greedyClassicRound.findUniqueOrThrow({ where: { id: round_id }, select: { game_id: true } });
    const ledger = await tx.walletLedger.create({
      data: {
        wallet_id: wallet.id, user_id, game_id: round.game_id,
        type: WalletLedgerType.bet_refund, amount: total_bet_amount,
        balance_before: wallet.balance, balance_after: updated_wallet.balance,
        reference_type: 'greedy_classic_round_refund', reference_id: round_id,
      },
    });
    // Cancelled round: return the stake to the host wallet for seamless players.
    await queueSeamlessCreditIfNeeded(tx, {
      userId: user_id,
      amount: total_bet_amount,
      type: 'game_refund',
      idempotencyKey: seamlessKeys.roundRefund(round_id, user_id),
      gameCode: GREEDY_CLASSIC_GAME_CODE,
      roundId: round_id,
    });
    await tx.greedyClassicUserRefund.create({
      data: { round_id, user_id, wallet_id: wallet.id, total_bet_amount, wallet_ledger_id: ledger.id },
    });
    await tx.greedyClassicBetSettlement.createMany({
      data: bets.map((bet) => ({
        round_id, bet_id: bet.id, result_id: null,
        outcome: SettlementOutcome.refunded, payout_amount: 0n,
      })),
      skipDuplicates: true,
    });
    await tx.outboxEvent.create({
      data: {
        aggregate_type: 'wallet', aggregate_id: wallet.id,
        event_type: 'wallet.balance.updated', socket_room: `user:${user_id}`,
        payload: {
          wallet_id: wallet.id,
          balance: updated_wallet.balance.toString(),
          wallet_version: updated_wallet.version,
          reason: 'greedy_classic_refund',
          round_id,
          refund: total_bet_amount.toString(),
        } satisfies WalletBalanceUpdatedPayload,
      },
    });
  });
};

const refundCancelledRound = async (round_id: string): Promise<void> => {
  const users = await pendingRefundUsers(round_id);
  if (users.length) {
    for (const user_id of users) await refundUser(round_id, user_id);
    return;
  }

  await withSerializableRetry(async (tx) => {
    const runtime = await tx.greedyClassicRuntimeState.findFirst({ where: { current_round_id: round_id } });
    if (!runtime) return;
    await tx.greedyClassicRuntimeState.update({
      where: { id: runtime.id },
      data: { current_round_id: null, revision: { increment: 1 } },
    });
    await tx.outboxEvent.create({
      data: {
        aggregate_type: 'greedy_classic_round', aggregate_id: round_id,
        event_type: 'greedy_classic.round.refunded', socket_room: GREEDY_CLASSIC_SOCKET_ROOM,
        payload: { round_id },
      },
    });
  });
  await cacheRound(null);
};

const processCurrentRound = async (round_id: string): Promise<void> => {
  const round = await prisma.greedyClassicRound.findUnique({ where: { id: round_id } });
  if (!round) return;

  switch (round.status) {
    case GreedyClassicRoundStatus.betting_open:
      await lockRound(round.id);
      break;
    case GreedyClassicRoundStatus.betting_locked:
      await withFreshPlanDecision(() => generateResult(round.id));
      break;
    case GreedyClassicRoundStatus.result_ready:
      await startDrawing(round.id);
      break;
    case GreedyClassicRoundStatus.drawing:
      await revealResult(round.id);
      break;
    case GreedyClassicRoundStatus.result_revealed:
      await startSettlement(round.id);
      break;
    case GreedyClassicRoundStatus.settling:
      await settleRoundBatch(round.id);
      break;
    case GreedyClassicRoundStatus.settled:
      await closeSettledRound(round.id);
      break;
    case GreedyClassicRoundStatus.cancelled:
      await refundCancelledRound(round.id);
      break;
    default:
      break;
  }
};

export const runGreedyClassicTick = async (): Promise<void> => {
  const game = await prisma.game.findUnique({
    where: { code: GREEDY_CLASSIC_GAME_CODE },
    include: { greedy_classic_runtime_state: true },
  });
  if (!game?.greedy_classic_runtime_state) return;

  const current_round_id = game.greedy_classic_runtime_state.current_round_id;
  if (current_round_id) {
    await processCurrentRound(current_round_id);
    return;
  }

  if (
    game.status === GameStatus.active &&
    game.greedy_classic_runtime_state.status === GreedyClassicRuntimeStatus.running
  ) {
    await createRoundIfNeeded();
  }
};

export const recoverGreedyClassicRuntime = async (): Promise<void> => {
  const game = await prisma.game.findUnique({ where: { code: GREEDY_CLASSIC_GAME_CODE }, include: { greedy_classic_runtime_state: true } });
  if (!game?.greedy_classic_runtime_state) return;
  if (game.greedy_classic_runtime_state.current_round_id) {
    await cacheRound(game.greedy_classic_runtime_state.current_round_id);
    logger.info('greedy_classic_worker_recovered_round', { round_id: game.greedy_classic_runtime_state.current_round_id });
  }
};
