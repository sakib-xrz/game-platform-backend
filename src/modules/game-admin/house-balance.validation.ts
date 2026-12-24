import { z } from 'zod';
import { MARGIN_LIMITS, PACING_MODES, RTP_LIMITS, TARGET_DAY_LIMITS, WIN_STYLES } from '@/modules/game-bot/house-balance';

const signedCoins = z
  .union([z.bigint(), z.string().trim().regex(/^-?\d+$/, 'Must be a whole number of coins'), z.number().int()])
  .transform((value) => BigInt(value));
const coins = signedCoins.refine((value) => value >= 0n, { message: 'Must not be negative' });
const rtp = z.number().finite().min(RTP_LIMITS.min).max(RTP_LIMITS.max);

export const houseBalanceFieldsSchema = z
  .object({
    enabled: z.boolean(),
    pacing_mode: z.enum(PACING_MODES),
    target_margin_pct: z.number().finite().min(MARGIN_LIMITS.min).max(MARGIN_LIMITS.max),
    use_round_cap: z.boolean(),
    monthly_profit_target_coins: coins,
    monthly_target_day: z.number().int().min(TARGET_DAY_LIMITS.min).max(TARGET_DAY_LIMITS.max),
    max_user_monthly_profit_coins: coins,
    rtp_min_pct: rtp,
    rtp_max_pct: rtp,
    rtp_override_pct: rtp.nullable(),
    global_daily_loss_limit_coins: coins,
    month_floor_coins: signedCoins,
    win_style: z.enum(WIN_STYLES),
  })
  .strict();

export const houseBalanceConfigSchema = houseBalanceFieldsSchema.superRefine((value, ctx) => {
  if (value.rtp_min_pct > value.rtp_max_pct) {
    ctx.addIssue({ code: 'custom', path: ['rtp_min_pct'], message: 'Minimum RTP must not be above the maximum' });
  }
});

export type HouseBalanceInput = z.infer<typeof houseBalanceFieldsSchema>;

export const houseBalanceUpdateSchema = z.object({
  body: z
    .object({
      config: houseBalanceFieldsSchema.partial(),
      reason: z.string().trim().min(3).max(500),
    })
    .strict()
    .refine((value) => Object.keys(value.config).length > 0, { path: ['config'], message: 'Provide at least one setting to change' }),
});

export type HouseBalanceUpdateBody = z.infer<typeof houseBalanceUpdateSchema>['body'];

export const playerSmallWinsToggleSchema = z.object({
  params: z.object({
    user_id: z.string().trim().min(1).max(128),
  }),
  body: z
    .object({
      small_wins_only: z.boolean(),
      reason: z.string().trim().min(3).max(500).optional(),
    })
    .strict(),
});

export type PlayerSmallWinsToggleBody = z.infer<typeof playerSmallWinsToggleSchema>['body'];
