import { z } from 'zod';

export const HOUSE_PROFIT_GAME_CODES = [
  'default',
  'greedy',
  'greedy-classic',
  'lucky-77',
  'teen-patti',
] as const;

export type HouseProfitGameCode = (typeof HOUSE_PROFIT_GAME_CODES)[number];

/** Real games (everything except the shared 'default' config). */
export const HOUSE_PROFIT_PLAYABLE_GAMES = HOUSE_PROFIT_GAME_CODES.filter(
  (code): code is Exclude<HouseProfitGameCode, 'default'> => code !== 'default',
);

const pct = (min = 0, max = 100) => z.number().finite().min(min).max(max);

const coins = (min: bigint) =>
  z
    .union([
      z.bigint().nonnegative(),
      z.string().trim().regex(/^\d+$/, 'Must be a whole number of coins'),
      z.number().int().nonnegative(),
    ])
    .transform((value) => BigInt(value))
    .refine((value) => value >= min, { message: `Must be at least ${min.toString()} coins` });

/** Every editable house-profit setting, with its allowed range. */
export const houseProfitFieldsSchema = z
  .object({
    target_house_profit_pct: pct(),
    target_player_rtp_pct: pct(),
    max_daily_loss_coins: coins(1n),
    give_back_lost_pct: pct(0, 50),
    give_back_window_days: z.number().int().min(1).max(90),
    big_wins_mode: z.enum(['careful', 'balanced', 'open']),
    weekly_guarantee_enabled: z.boolean(),
    min_weekly_profit_pct: pct(),
    anti_profit_exit_enabled: z.boolean(),
    round_payout_cap_pct_of_daily_loss: pct(0.01, 100),
    weekly_recovery_payout_cap_pct: pct(),
    weekly_min_wagered_coins: coins(0n),
    rtp_floor_pct: pct(),
    rtp_ceiling_pct: pct(),
    give_back_rtp_ceiling_pct: pct(),
    outcome_mode: z.enum(['fair', 'steered']),
  })
  .strict();

/** Cross-field rules checked on the complete config after a patch is merged. */
export const houseProfitConfigSchema = houseProfitFieldsSchema.superRefine((value, ctx) => {
  if (Math.abs(value.target_house_profit_pct + value.target_player_rtp_pct - 100) > 0.01) {
    ctx.addIssue({
      code: 'custom',
      path: ['target_player_rtp_pct'],
      message: 'target_house_profit_pct + target_player_rtp_pct must equal 100',
    });
  }
  if (value.outcome_mode === 'fair' && (value.target_player_rtp_pct < 50 || value.target_player_rtp_pct > 100)) {
    ctx.addIssue({
      code: 'custom',
      path: ['target_player_rtp_pct'],
      message: 'In fair mode target_player_rtp_pct must be between 50 and 100',
    });
  }
  // The rules below only tune the steered engine; fair mode ignores them.
  if (value.outcome_mode === 'fair') return;
  if (value.rtp_floor_pct > value.rtp_ceiling_pct) {
    ctx.addIssue({
      code: 'custom',
      path: ['rtp_floor_pct'],
      message: 'rtp_floor_pct must not be greater than rtp_ceiling_pct',
    });
  }
  if (value.give_back_rtp_ceiling_pct < value.target_player_rtp_pct) {
    ctx.addIssue({
      code: 'custom',
      path: ['give_back_rtp_ceiling_pct'],
      message: 'give_back_rtp_ceiling_pct must be at least target_player_rtp_pct',
    });
  }
});

export type HouseProfitConfigInput = z.infer<typeof houseProfitFieldsSchema>;

const gameCodeParams = z.object({ game_code: z.enum(HOUSE_PROFIT_GAME_CODES) });

export const houseProfitConfigParamSchema = z.object({ params: gameCodeParams });

export const houseProfitUpdateSchema = z.object({
  params: gameCodeParams,
  body: z
    .object({
      config: houseProfitFieldsSchema.partial().optional(),
      reset_to_default: z.boolean().optional(),
      reason: z.string().trim().min(3).max(500),
    })
    .strict()
    .superRefine((value, ctx) => {
      const has_changes = value.config && Object.keys(value.config).length > 0;
      if (!has_changes && !value.reset_to_default) {
        ctx.addIssue({ code: 'custom', path: ['config'], message: 'Provide at least one setting to change' });
      }
      if (has_changes && value.reset_to_default) {
        ctx.addIssue({ code: 'custom', path: ['reset_to_default'], message: 'Choose either new settings or reset to default, not both' });
      }
    }),
});

export const houseProfitApplySchema = z.object({
  body: z.object({ approval_id: z.string().trim().min(1).max(128) }).strict(),
});

export const houseProfitRestoreSchema = z.object({
  params: gameCodeParams,
  body: z
    .object({
      audit_log_id: z.string().trim().min(1).max(128),
      reason: z.string().trim().min(3).max(500),
    })
    .strict(),
});

export const houseProfitOverviewSchema = z.object({
  query: z.object({ period: z.enum(['daily', 'weekly', 'monthly']).default('daily') }),
});

export type HouseProfitUpdateBody = z.infer<typeof houseProfitUpdateSchema>['body'];
