import { z } from 'zod';
import { HOUSE_PROFIT_GAME_CODES } from './house-profit.validation';

const rate = z.number().finite().min(0).max(1);
const rounds = (max: number) => z.number().int().min(0).max(max);

export const botPolicyFieldsSchema = z
  .object({
    enabled: z.boolean(),
    target_human_win_rate: rate,
    min_bots_per_round: z.number().int().min(0).max(50),
    max_bots_per_round: z.number().int().min(0).max(50),
    min_human_bets_before_bias: z.number().int().min(1).max(100),
    max_human_payout_per_round: z
      .union([z.bigint().positive(), z.string().trim().regex(/^\d+$/), z.number().int().positive()])
      .transform((value) => BigInt(value))
      .refine((value) => value >= 1n, { message: 'Must be at least 1 coin' }),
    win_streak_trigger: z.number().int().min(1).max(100),
    cooling_rounds_after_streak: rounds(10_000),
    cooling_rounds_after_big_win: rounds(10_000),
    cooling_rounds_after_jackpot: rounds(10_000),
    jackpot_cooldown_rounds: rounds(100_000),
    jackpot_multiplier_threshold: z.number().finite().min(2).max(1000),
    high_jackpot_allow_rate: rate,
    mid_jackpot_allow_rate: rate,
  })
  .strict();

export const botPolicySchema = botPolicyFieldsSchema.superRefine((value, ctx) => {
  if (value.min_bots_per_round > value.max_bots_per_round) {
    ctx.addIssue({ code: 'custom', path: ['min_bots_per_round'], message: 'min_bots_per_round must not exceed max_bots_per_round' });
  }
});

export type BotPolicyInput = z.infer<typeof botPolicyFieldsSchema>;

const params = z.object({ game_code: z.enum(HOUSE_PROFIT_GAME_CODES) });

export const botPolicyParamSchema = z.object({ params });

export const botPolicyUpdateSchema = z.object({
  params,
  body: z
    .object({
      policy: botPolicyFieldsSchema.partial().optional(),
      reset_to_default: z.boolean().optional(),
      reason: z.string().trim().min(3).max(500),
    })
    .strict()
    .superRefine((value, ctx) => {
      const has_changes = value.policy && Object.keys(value.policy).length > 0;
      if (!has_changes && !value.reset_to_default) {
        ctx.addIssue({ code: 'custom', path: ['policy'], message: 'Provide at least one setting to change' });
      }
      if (has_changes && value.reset_to_default) {
        ctx.addIssue({ code: 'custom', path: ['reset_to_default'], message: 'Choose either new settings or reset to default, not both' });
      }
    }),
});

export type BotPolicyUpdateBody = z.infer<typeof botPolicyUpdateSchema>['body'];
