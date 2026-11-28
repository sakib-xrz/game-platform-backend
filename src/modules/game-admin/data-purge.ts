import { randomUUID } from 'node:crypto';
import express, { type Request, type Response } from 'express';
import httpStatus from 'http-status';
import { z } from 'zod';
import { AuditActorType, Prisma, WalletLedgerType } from '@/generated/prisma/client';
import AppError from '@/errors/app-error';
import prisma from '@/lib/prisma';
import { requireAdminPermission } from '@/middlewares/admin-permission';
import { requireAdminIdempotency } from '@/middlewares/admin-idempotency';
import validateRequest from '@/middlewares/validate-request';
import { requestAuditContext } from '@/modules/admin/admin.request';
import type { AdminAuditContext } from '@/modules/admin/admin.services';
import { getRollupStatus } from '@/modules/analytics/analytics.rollup';
import { getUserWalletContext } from '@/modules/platform-integration/seamless-wallet.services';
import {
  ADMIN_ADJUSTMENT_GAME_CODE,
  dispatchSeamlessCreditNow,
  enqueueSeamlessCredit,
  markSeamlessDebitCompleted,
  seamlessKeys,
} from '@/modules/platform-integration/seamless-transfer.services';
import { debitHostForAdjustment } from '@/modules/wallet/wallet.services';
import { businessDateString } from '@/utils/business-date';
import catchAsync from '@/utils/catch-async';
import sendResponse from '@/utils/send-response';

/**
 * Super-admin tool: permanently delete one round (with every bet in it) or a
 * single bet, and take it out of every total that counted it — dashboard
 * rollups, profit-steering daily stats and player risk totals.
 *
 * Two modes:
 *  - records_only: the game records go; player balances stay as they are.
 *  - reverse_coins: each player's net effect is undone first (stake back,
 *    winnings and refunds taken back), on the host app's wallet too for
 *    seamless players. Blocked when a player no longer has the coins.
 *
 * Wallet ledger rows are kept as the money trail; a full snapshot of what
 * was deleted is written to the audit log.
 */

type GameKey = 'greedy' | 'greedy_classic' | 'lucky_77' | 'teen_patti';

const GAMES: Record<GameKey, { name: string; bucket: string; stats_code: string }> = {
  greedy: { name: 'গ্রিডি', bucket: 'GREEDY', stats_code: 'greedy' },
  greedy_classic: { name: 'মাঙ্কি হুইল', bucket: 'GREEDY_CLASSIC', stats_code: 'greedy-classic' },
  lucky_77: { name: 'লাকি 77', bucket: 'LUCKY_77', stats_code: 'lucky-77' },
  teen_patti: { name: 'তিন পাত্তি', bucket: 'TEEN_PATTI', stats_code: 'teen-patti' },
};
const GAME_KEYS = Object.keys(GAMES) as GameKey[];

const table = (game: GameKey, suffix: string) => Prisma.raw(`${game}_${suffix}`);
const FINAL_STATUSES = new Set(['settled', 'closed', 'cancelled']);

export type PurgeKind = 'round' | 'bet';
export type PurgeMode = 'records_only' | 'reverse_coins';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

type RoundRow = {
  id: string;
  round_number: bigint;
  status: string;
  created_at: Date;
  settled_at: Date | null;
  closed_at: Date | null;
  cancelled_at: Date | null;
};
type BetRow = {
  id: string;
  user_id: string;
  amount: bigint;
  created_at: Date;
  wallet_debit_ledger_id: string | null;
  ledger_at: Date | null;
  settlement_id: string | null;
  payout_amount: bigint | null;
  is_bot: boolean;
};
type PayoutRow = {
  id: string;
  user_id: string;
  winning_bet_count: number;
  total_winning_stake: bigint;
  total_payout: bigint;
  created_at: Date;
  ledger_at: Date | null;
  is_bot: boolean;
};
type RefundRow = {
  id: string;
  user_id: string;
  total_bet_amount: bigint;
  created_at: Date;
  ledger_at: Date | null;
  is_bot: boolean;
};

/** What a purge would remove, and what it means for each real player. */
type Plan = {
  game: GameKey;
  kind: PurgeKind;
  target_id: string;
  round: RoundRow;
  bets: BetRow[];
  /** Whole payout / refund rows that disappear (round purge). */
  payouts: PayoutRow[];
  refunds: RefundRow[];
  /** Single-bet purge: how much of the player's payout / refund row belongs to this bet. */
  bet_payout_share: { row: PayoutRow; payout: bigint; stake: bigint } | null;
  bet_refund_share: { row: RefundRow; amount: bigint } | null;
  /** Real (non-bot) players: stake, payout, refund and the reversal delta (stake − payout − refund). */
  players: Map<string, { stake: bigint; payout: bigint; refund: bigint; bets: number; delta: bigint }>;
  newest_at: Date;
};

const isoMax = (dates: Array<Date | null | undefined>): Date =>
  new Date(Math.max(0, ...dates.filter((d): d is Date => Boolean(d)).map((d) => d.getTime())));

const locate = async (kind: PurgeKind, id: string): Promise<{ game: GameKey; round_id: string } | null> => {
  // Primary-key lookups in all four games at once.
  const hits = await Promise.all(
    GAME_KEYS.map(async (game) => {
      const rows = kind === 'round'
        ? await prisma.$queryRaw<Array<{ round_id: string }>>`SELECT id AS round_id FROM ${table(game, 'rounds')} WHERE id = ${id}`
        : await prisma.$queryRaw<Array<{ round_id: string }>>`SELECT round_id FROM ${table(game, 'bets')} WHERE id = ${id}`;
      return rows[0] ? { game, round_id: rows[0].round_id } : null;
    }),
  );
  return hits.find(Boolean) ?? null;
};

const buildPlan = async (db: Db, kind: PurgeKind, target_id: string): Promise<Plan> => {
  const found = await locate(kind, target_id);
  if (!found) throw new AppError(httpStatus.NOT_FOUND, 'No round or bet exists with this ID');
  const { game, round_id } = found;

  const [round] = await db.$queryRaw<RoundRow[]>`
    SELECT id, round_number, status::text AS status, created_at, settled_at, closed_at, cancelled_at
    FROM ${table(game, 'rounds')} WHERE id = ${round_id}`;
  if (!round) throw new AppError(httpStatus.NOT_FOUND, 'No round or bet exists with this ID');
  const [runtime] = await db.$queryRaw<Array<{ current_round_id: string | null }>>`
    SELECT current_round_id FROM ${table(game, 'runtime_state')} LIMIT 1`;
  if (!FINAL_STATUSES.has(round.status) || runtime?.current_round_id === round.id) {
    throw new AppError(httpStatus.CONFLICT, 'This round is still running; only finished rounds can be deleted');
  }

  const bet_filter = kind === 'bet' ? Prisma.sql`AND b.id = ${target_id}` : Prisma.empty;
  const bets = await db.$queryRaw<BetRow[]>`
    SELECT b.id, b.user_id, b.amount, b.created_at, b.wallet_debit_ledger_id,
           wl.created_at AS ledger_at, s.id AS settlement_id, s.payout_amount,
           EXISTS (SELECT 1 FROM game_bots gb WHERE gb.id = b.user_id) AS is_bot
    FROM ${table(game, 'bets')} b
    LEFT JOIN ${table(game, 'bet_settlements')} s ON s.bet_id = b.id
    LEFT JOIN wallet_ledger wl ON wl.id = b.wallet_debit_ledger_id
    WHERE b.round_id = ${round.id} ${bet_filter}`;

  const user_filter = kind === 'bet' && bets[0] ? Prisma.sql`AND p.user_id = ${bets[0].user_id}` : Prisma.empty;
  const payouts = await db.$queryRaw<PayoutRow[]>`
    SELECT p.id, p.user_id, p.winning_bet_count, p.total_winning_stake, p.total_payout, p.created_at,
           wl.created_at AS ledger_at,
           EXISTS (SELECT 1 FROM game_bots gb WHERE gb.id = p.user_id) AS is_bot
    FROM ${table(game, 'user_payouts')} p
    LEFT JOIN wallet_ledger wl ON wl.id = p.wallet_ledger_id
    WHERE p.round_id = ${round.id} ${user_filter}`;
  const refunds = await db.$queryRaw<RefundRow[]>`
    SELECT p.id, p.user_id, p.total_bet_amount, p.created_at, wl.created_at AS ledger_at,
           EXISTS (SELECT 1 FROM game_bots gb WHERE gb.id = p.user_id) AS is_bot
    FROM ${table(game, 'user_refunds')} p
    LEFT JOIN wallet_ledger wl ON wl.id = p.wallet_ledger_id
    WHERE p.round_id = ${round.id} ${user_filter}`;

  const players: Plan['players'] = new Map();
  const touch = (user_id: string) => {
    const current = players.get(user_id) ?? { stake: 0n, payout: 0n, refund: 0n, bets: 0, delta: 0n };
    players.set(user_id, current);
    return current;
  };

  let bet_payout_share: Plan['bet_payout_share'] = null;
  let bet_refund_share: Plan['bet_refund_share'] = null;

  if (kind === 'round') {
    for (const bet of bets) if (!bet.is_bot) { const p = touch(bet.user_id); p.stake += bet.amount; p.bets += 1; }
    for (const row of payouts) if (!row.is_bot) touch(row.user_id).payout += row.total_payout;
    for (const row of refunds) if (!row.is_bot) touch(row.user_id).refund += row.total_bet_amount;
  } else {
    const bet = bets[0];
    if (!bet) throw new AppError(httpStatus.NOT_FOUND, 'No round or bet exists with this ID');
    const payout = bet.payout_amount ?? 0n;
    if (payouts[0] && payout > 0n) bet_payout_share = { row: payouts[0], payout, stake: bet.amount };
    if (refunds[0]) bet_refund_share = { row: refunds[0], amount: bet.amount };
    if (!bet.is_bot) {
      const p = touch(bet.user_id);
      p.stake = bet.amount;
      p.bets = 1;
      p.payout = bet_payout_share?.payout ?? 0n;
      p.refund = bet_refund_share?.amount ?? 0n;
    }
  }
  for (const p of players.values()) p.delta = p.stake - p.payout - p.refund;

  return {
    game,
    kind,
    target_id,
    round,
    bets,
    payouts: kind === 'round' ? payouts : [],
    refunds: kind === 'round' ? refunds : [],
    bet_payout_share,
    bet_refund_share,
    players,
    newest_at: isoMax([
      ...bets.flatMap((b) => [b.created_at, b.ledger_at]),
      ...payouts.flatMap((p) => [p.created_at, p.ledger_at]),
      ...refunds.flatMap((p) => [p.created_at, p.ledger_at]),
    ]),
  };
};

/* ------------------------------------------------------------------ */
/* Preview                                                             */
/* ------------------------------------------------------------------ */

const summarize = async (plan: Plan) => {
  const user_ids = [...plan.players.keys()];
  const names = user_ids.length
    ? await prisma.$queryRaw<Array<{ id: string; display_name: string; external_user_id: string; app_name: string | null }>>`
        SELECT pu.id, pu.display_name, pu.external_user_id, pa.app_name
        FROM platform_users pu LEFT JOIN platform_apps pa ON pa.id = pu.platform_app_id
        WHERE pu.id IN (${Prisma.join(user_ids)})`
    : [];
  const by_id = new Map(names.map((n) => [n.id, n]));
  const wallets = user_ids.length
    ? await prisma.wallet.findMany({ where: { user_id: { in: user_ids } }, select: { user_id: true, balance: true } })
    : [];
  const balance_of = new Map(wallets.map((w) => [w.user_id, w.balance]));

  let stake = 0n;
  let payout = 0n;
  let refund = 0n;
  const players = [...plan.players.entries()].map(([user_id, p]) => {
    stake += p.stake;
    payout += p.payout;
    refund += p.refund;
    const balance = balance_of.get(user_id) ?? 0n;
    const who = by_id.get(user_id);
    return {
      user_id,
      display_name: who?.display_name ?? null,
      external_user_id: who?.external_user_id ?? null,
      app_name: who?.app_name ?? null,
      bets: p.bets,
      stake: p.stake.toString(),
      payout: p.payout.toString(),
      refund: p.refund.toString(),
      reversal: p.delta.toString(),
      balance: balance.toString(),
      balance_after_reversal: (balance + p.delta).toString(),
    };
  });
  players.sort((a, b) => Number(BigInt(b.stake) - BigInt(a.stake)));

  const rollup = await getRollupStatus();
  return {
    kind: plan.kind,
    target_id: plan.target_id,
    game: plan.game,
    game_name: GAMES[plan.game].name,
    round_id: plan.round.id,
    round_number: plan.round.round_number.toString(),
    round_status: plan.round.status,
    round_started_at: plan.round.created_at,
    bet_count: plan.bets.length,
    bot_bet_count: plan.bets.filter((b) => b.is_bot).length,
    totals: {
      stake: stake.toString(),
      payout: payout.toString(),
      refund: refund.toString(),
      /** Company profit from these records that disappears from every report. */
      company_profit: (stake - payout - refund).toString(),
    },
    players,
    /** Players whose balance would go below zero if coins were reversed (local balance). */
    blocked_players: players.filter((p) => BigInt(p.balance_after_reversal) < 0n).map((p) => p.user_id),
    ready: Boolean(rollup.watermark && plan.newest_at <= rollup.watermark),
  };
};

const preview = async (kind: PurgeKind, id: string) => summarize(await buildPlan(prisma, kind, id.trim()));

/* ------------------------------------------------------------------ */
/* Totals                                                              */
/* ------------------------------------------------------------------ */

const day = (date: Date | null | undefined) => businessDateString(date ?? new Date());

const subtractDailyTotals = async (tx: Tx, bucket: string, stat_date: string, values: { bet_amount?: bigint; bet_count?: bigint; payout_amount?: bigint; refund_amount?: bigint }) => {
  await tx.$executeRaw`
    UPDATE analytics_daily_totals SET
      bet_amount = bet_amount - ${values.bet_amount ?? 0n},
      bet_count = bet_count - ${values.bet_count ?? 0n},
      payout_amount = payout_amount - ${values.payout_amount ?? 0n},
      refund_amount = refund_amount - ${values.refund_amount ?? 0n},
      updated_at = CURRENT_TIMESTAMP
    WHERE stat_date = ${stat_date} AND bucket = ${bucket}`;
};

const subtractDailyUser = async (tx: Tx, user_id: string, stat_date: string, values: { bet_total?: bigint; bet_count?: bigint; won?: bigint; refunded?: bigint }) => {
  await tx.$executeRaw`
    UPDATE analytics_daily_users SET
      bet_total = bet_total - ${values.bet_total ?? 0n},
      bet_count = bet_count - ${values.bet_count ?? 0n},
      won = won - ${values.won ?? 0n},
      refunded = refunded - ${values.refunded ?? 0n}
    WHERE stat_date = ${stat_date} AND user_id = ${user_id}`;
};

/** Take the records out of the dashboard rollups and the profit-steering stats. */
const subtractFromTotals = async (tx: Tx, plan: Plan) => {
  const { bucket, stats_code } = GAMES[plan.game];
  for (const bet of plan.bets) {
    if (bet.is_bot) continue;
    await subtractDailyTotals(tx, bucket, day(bet.created_at), { bet_amount: bet.amount, bet_count: 1n });
    if (bet.wallet_debit_ledger_id) await subtractDailyUser(tx, bet.user_id, day(bet.ledger_at), { bet_total: bet.amount, bet_count: 1n });
  }
  for (const row of plan.payouts) {
    if (row.is_bot) continue;
    await subtractDailyTotals(tx, bucket, day(row.created_at), { payout_amount: row.total_payout });
    await subtractDailyUser(tx, row.user_id, day(row.ledger_at), { won: row.total_payout });
  }
  for (const row of plan.refunds) {
    if (row.is_bot) continue;
    await subtractDailyTotals(tx, bucket, day(row.created_at), { refund_amount: row.total_bet_amount });
    await subtractDailyUser(tx, row.user_id, day(row.ledger_at), { refunded: row.total_bet_amount });
  }
  const share_user = plan.bets[0]?.is_bot ? null : plan.bets[0]?.user_id;
  if (plan.bet_payout_share && share_user) {
    const { row, payout } = plan.bet_payout_share;
    await subtractDailyTotals(tx, bucket, day(row.created_at), { payout_amount: payout });
    await subtractDailyUser(tx, share_user, day(row.ledger_at), { won: payout });
  }
  if (plan.bet_refund_share && share_user) {
    const { row, amount } = plan.bet_refund_share;
    await subtractDailyTotals(tx, bucket, day(row.created_at), { refund_amount: amount });
    await subtractDailyUser(tx, share_user, day(row.ledger_at), { refunded: amount });
  }

  // Profit-steering stats only ever counted settled rounds, on the settlement day.
  if (plan.round.status === 'cancelled') return;
  const stat_date = day(plan.round.settled_at ?? plan.round.closed_at ?? plan.round.created_at);
  let wagered = 0n;
  let paid = 0n;
  let count = 0;
  for (const [user_id, p] of plan.players) {
    wagered += p.stake;
    paid += p.payout;
    count += p.bets;
    await tx.$executeRaw`
      UPDATE daily_player_game_stats SET
        total_wagered = GREATEST(0, total_wagered - ${p.stake}),
        total_paid_out = GREATEST(0, total_paid_out - ${p.payout}),
        total_bets = GREATEST(0, total_bets - ${p.bets}),
        updated_at = CURRENT_TIMESTAMP
      WHERE user_id = ${user_id} AND game_code = ${stats_code} AND stat_date = ${stat_date}`;
    await tx.$executeRaw`
      UPDATE game_player_risk_states SET
        lifetime_wagered = lifetime_wagered - ${p.stake},
        lifetime_payout = lifetime_payout - ${p.payout},
        lifetime_net_profit = lifetime_net_profit - ${p.payout - p.stake},
        updated_at = CURRENT_TIMESTAMP
      WHERE user_id = ${user_id}`;
  }
  if (!count) return;
  await tx.$executeRaw`
    UPDATE daily_game_house_stats SET
      total_wagered = GREATEST(0, total_wagered - ${wagered}),
      total_paid_out = GREATEST(0, total_paid_out - ${paid}),
      house_profit = GREATEST(0, total_wagered - ${wagered}) - GREATEST(0, total_paid_out - ${paid}),
      house_kept_pct = CASE WHEN total_wagered - ${wagered} > 0
        THEN ((total_wagered - ${wagered}) - (total_paid_out - ${paid}))::float8 / (total_wagered - ${wagered})::float8 * 100
        ELSE 0 END,
      total_bets = GREATEST(0, total_bets - ${count}),
      updated_at = CURRENT_TIMESTAMP
    WHERE game_code = ${stats_code} AND stat_date = ${stat_date}`;
};

/** Delete the game records themselves, children first. */
const deleteRecords = async (tx: Tx, plan: Plan) => {
  const { game } = plan;
  const bet_ids = plan.bets.map((b) => b.id);
  if (plan.kind === 'round') {
    await tx.$executeRaw`DELETE FROM ${table(game, 'bet_settlements')} WHERE round_id = ${plan.round.id}`;
    await tx.$executeRaw`DELETE FROM ${table(game, 'bets')} WHERE round_id = ${plan.round.id}`;
    await tx.$executeRaw`DELETE FROM ${table(game, 'user_payouts')} WHERE round_id = ${plan.round.id}`;
    await tx.$executeRaw`DELETE FROM ${table(game, 'user_refunds')} WHERE round_id = ${plan.round.id}`;
    await tx.$executeRaw`DELETE FROM ${table(game, 'round_results')} WHERE round_id = ${plan.round.id}`;
    await tx.$executeRaw`DELETE FROM ${table(game, 'rounds')} WHERE id = ${plan.round.id}`;
    return;
  }
  await tx.$executeRaw`DELETE FROM ${table(game, 'bet_settlements')} WHERE bet_id IN (${Prisma.join(bet_ids)})`;
  await tx.$executeRaw`DELETE FROM ${table(game, 'bets')} WHERE id IN (${Prisma.join(bet_ids)})`;
  if (plan.bet_payout_share) {
    const { row, payout, stake } = plan.bet_payout_share;
    if (row.winning_bet_count <= 1 || row.total_payout <= payout) {
      await tx.$executeRaw`DELETE FROM ${table(game, 'user_payouts')} WHERE id = ${row.id}`;
    } else {
      await tx.$executeRaw`
        UPDATE ${table(game, 'user_payouts')} SET
          winning_bet_count = winning_bet_count - 1,
          total_winning_stake = total_winning_stake - ${stake},
          total_payout = total_payout - ${payout}
        WHERE id = ${row.id}`;
    }
  }
  if (plan.bet_refund_share) {
    const { row, amount } = plan.bet_refund_share;
    if (row.total_bet_amount <= amount) {
      await tx.$executeRaw`DELETE FROM ${table(game, 'user_refunds')} WHERE id = ${row.id}`;
    } else {
      await tx.$executeRaw`UPDATE ${table(game, 'user_refunds')} SET total_bet_amount = total_bet_amount - ${amount} WHERE id = ${row.id}`;
    }
  }
};

const snapshot = (plan: Plan) =>
  JSON.parse(
    JSON.stringify(
      { round: plan.round, bets: plan.bets, payouts: plan.payouts, refunds: plan.refunds, bet_payout_share: plan.bet_payout_share, bet_refund_share: plan.bet_refund_share },
      (_key, value) => (typeof value === 'bigint' ? value.toString() : value),
    ),
  ) as Prisma.JsonObject;

/* ------------------------------------------------------------------ */
/* Execute                                                             */
/* ------------------------------------------------------------------ */

type Reversal = {
  user_id: string;
  delta: bigint;
  ledger_id: string;
  host: { app: NonNullable<Awaited<ReturnType<typeof getUserWalletContext>>['platformApp']>; external_user_id: string } | null;
  host_debit: { balanceAfter?: bigint; txId?: string } | null;
};

const execute = async (
  input: { kind: PurgeKind; id: string; mode: PurgeMode; confirm_id: string; reason: string },
  context: AdminAuditContext,
) => {
  const target_id = input.id.trim();
  if (input.confirm_id.trim() !== target_id) {
    throw new AppError(httpStatus.BAD_REQUEST, 'The confirmation ID does not match the ID being deleted');
  }

  const plan = await buildPlan(prisma, input.kind, target_id);
  const rollup = await getRollupStatus();
  if (!rollup.watermark || plan.newest_at > rollup.watermark) {
    throw new AppError(httpStatus.CONFLICT, 'Dashboard totals have not reached this round yet; try again in a minute');
  }
  const pending = await prisma.seamlessWalletTransfer.count({
    where: { round_id: plan.round.id, status: { in: ['pending', 'processing'] } },
  });
  if (pending) throw new AppError(httpStatus.CONFLICT, 'Coins for this round are still being sent to the host app; try again later');

  // Coin reversals, worked out before anything is written.
  const reversals: Reversal[] = [];
  if (input.mode === 'reverse_coins') {
    for (const [user_id, p] of plan.players) {
      if (p.delta === 0n) continue;
      const wallet = await getUserWalletContext(user_id);
      const host = wallet.isSeamless && wallet.platformApp && wallet.externalUserId
        ? { app: wallet.platformApp, external_user_id: wallet.externalUserId }
        : null;
      if (!host && p.delta < 0n) {
        const local = await prisma.wallet.findFirst({ where: { user_id }, select: { balance: true } });
        if ((local?.balance ?? 0n) + p.delta < 0n) {
          throw new AppError(httpStatus.CONFLICT, 'A player has already spent the coins that would be taken back');
        }
      }
      reversals.push({ user_id, delta: p.delta, ledger_id: randomUUID(), host, host_debit: null });
    }
    // Take coins back from host wallets first: the host may refuse. A debit
    // whose ledger row never commits is reversed by the reconciler.
    for (const r of reversals) {
      if (!r.host || r.delta >= 0n) continue;
      r.host_debit = await debitHostForAdjustment(r.host, {
        key: seamlessKeys.adminAdjustment(r.ledger_id),
        adjustment_id: r.ledger_id,
        user_id: r.user_id,
        amount: -r.delta,
        reason: `data purge ${input.kind} ${target_id}: ${input.reason}`,
      });
    }
  }

  await prisma.$transaction(async (tx) => {
    // Opens the append-only guard on game wagering tables for this transaction
    // only (see migration 20261128210000_admin_data_purge).
    await tx.$queryRaw`SELECT set_config('app.data_purge', 'on', true)`;
    // Lock the round, then re-read: nothing may have changed since the plan.
    await tx.$queryRaw`SELECT id FROM ${table(plan.game, 'rounds')} WHERE id = ${plan.round.id} FOR UPDATE`;
    const fresh = await buildPlan(tx, input.kind, target_id);
    if (fresh.bets.length !== plan.bets.length || [...fresh.players].some(([u, p]) => plan.players.get(u)?.delta !== p.delta)) {
      throw new AppError(httpStatus.CONFLICT, 'Wallet balance changed; retry the adjustment');
    }

    for (const r of reversals) {
      const wallet = await tx.wallet.findFirst({ where: { user_id: r.user_id } });
      if (!wallet) continue;
      const balance_after = r.host_debit
        ? (r.host_debit.balanceAfter ?? (wallet.balance + r.delta < 0n ? 0n : wallet.balance + r.delta))
        : wallet.balance + r.delta;
      if (balance_after < 0n) throw new AppError(httpStatus.CONFLICT, 'A player has already spent the coins that would be taken back');
      const updated = await tx.wallet.update({ where: { id: wallet.id }, data: { balance: balance_after, version: { increment: 1 } } });
      await tx.walletLedger.create({
        data: {
          id: r.ledger_id,
          wallet_id: wallet.id,
          user_id: r.user_id,
          type: r.delta > 0n ? WalletLedgerType.reversal_credit : WalletLedgerType.reversal_debit,
          amount: r.delta,
          balance_before: wallet.balance,
          balance_after,
          reference_type: 'data_purge',
          reference_id: target_id,
          metadata: { kind: input.kind, game: plan.game, round_id: plan.round.id, reason: input.reason, host_tx_id: r.host_debit?.txId ?? null },
        },
      });
      if (r.host && r.delta > 0n) {
        await enqueueSeamlessCredit(
          tx,
          { platform_app_id: r.host.app.id, external_user_id: r.host.external_user_id },
          { idempotency_key: seamlessKeys.adminAdjustment(r.ledger_id), type: 'admin_adjustment', user_id: r.user_id, amount: r.delta, game_code: ADMIN_ADJUSTMENT_GAME_CODE, round_id: null, reference_id: r.ledger_id },
        );
      }
      await tx.outboxEvent.create({
        data: {
          aggregate_type: 'wallet',
          aggregate_id: wallet.id,
          event_type: 'wallet.balance.updated',
          socket_room: `user:${r.user_id}`,
          payload: { wallet_id: wallet.id, balance: balance_after.toString(), wallet_version: updated.version, reason: 'admin_adjustment' },
        },
      });
    }

    await subtractFromTotals(tx, fresh);
    await deleteRecords(tx, fresh);

    await tx.auditLog.create({
      data: {
        actor_type: AuditActorType.admin,
        actor_id: context.admin_user_id,
        admin_user_id: context.admin_user_id,
        actor_role: context.actor_role,
        request_id: context.request_id,
        ip_address: context.ip_address,
        user_agent: context.user_agent,
        outcome: 'success',
        action: input.kind === 'round' ? 'game.round.purged' : 'game.bet.purged',
        entity_type: input.kind === 'round' ? `${plan.game}_round` : `${plan.game}_bet`,
        entity_id: target_id,
        old_values: snapshot(fresh),
        new_values: {
          mode: input.mode,
          reason: input.reason,
          reversals: reversals.map((r) => ({ user_id: r.user_id, delta: r.delta.toString(), ledger_id: r.ledger_id })),
        },
      },
    });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30_000 });

  let host_pending = 0;
  for (const r of reversals) {
    if (!r.host) continue;
    const key = seamlessKeys.adminAdjustment(r.ledger_id);
    if (r.delta < 0n) {
      await markSeamlessDebitCompleted(key);
    } else {
      await dispatchSeamlessCreditNow(key);
      const transfer = await prisma.seamlessWalletTransfer.findUnique({ where: { idempotency_key: key }, select: { status: true } });
      if (transfer?.status !== 'completed') host_pending += 1;
    }
  }

  return {
    status: 'deleted' as const,
    kind: input.kind,
    target_id,
    game: plan.game,
    round_number: plan.round.round_number.toString(),
    bet_count: plan.bets.length,
    reversed_players: reversals.length,
    host_pending,
  };
};

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

const idSchema = z.string().trim().min(5).max(64);
const previewSchema = z.object({ body: z.object({ kind: z.enum(['round', 'bet']), id: idSchema }) });
const executeSchema = z.object({
  body: z.object({
    kind: z.enum(['round', 'bet']),
    id: idSchema,
    mode: z.enum(['records_only', 'reverse_coins']),
    confirm_id: z.string().trim().min(1).max(64),
    reason: z.string().trim().min(3).max(250),
  }),
});

const toJson = (value: unknown) => JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));

export const DataPurgeRoutes = express.Router();
// adminAuth + adminPasswordGate already run in GameAdminRoutes.
DataPurgeRoutes.post(
  '/preview',
  requireAdminPermission('data.purge'),
  validateRequest(previewSchema),
  catchAsync(async (req: Request, res: Response) => {
    const data = await preview(req.body.kind, req.body.id);
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Purge preview', data: toJson(data) });
  }),
);
DataPurgeRoutes.post(
  '/execute',
  requireAdminPermission('data.purge'),
  requireAdminIdempotency('game.data.purge'),
  validateRequest(executeSchema),
  catchAsync(async (req: Request, res: Response) => {
    const data = await execute(req.body, requestAuditContext(req));
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Records deleted', data });
  }),
);

export const DataPurgeService = { preview, execute, buildPlan };
export default DataPurgeRoutes;
