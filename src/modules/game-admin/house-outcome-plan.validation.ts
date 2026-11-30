import { z } from 'zod';
import { HOUSE_PROFIT_PLAYABLE_GAMES } from './house-profit.validation';

export const PLAN_LIMITS = {
  profit: { min_pct: 0, max_pct: 90, max_hours: 24 * 365 },
  loss: { min_pct: 1, max_pct: 30, max_hours: 24 * 7 },
} as const;

const coins = z.string().trim().regex(/^[1-9]\d{0,14}$/, 'Must be a whole number of coins above 0');
const reason = z.string().trim().min(3).max(500);

const planFields = z
  .object({
    direction: z.enum(['profit', 'loss']),
    target_pct: z.number().finite().refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6, {
      message: 'Use at most two decimals',
    }),
    /** How long the plan runs; null = until stopped (profit plans only). */
    duration_hours: z.number().int().min(1).nullable(),
    games: z
      .array(
        z
          .object({
            game_code: z.enum(HOUSE_PROFIT_PLAYABLE_GAMES as [string, ...string[]]),
            loss_budget_coins: coins.nullable(),
          })
          .strict(),
      )
      .min(1)
      .max(HOUSE_PROFIT_PLAYABLE_GAMES.length),
  })
  .strict();

type PlanFields = z.infer<typeof planFields>;

const checkPlan = (value: PlanFields, ctx: z.RefinementCtx) => {
  const limits = PLAN_LIMITS[value.direction];
  if (value.target_pct < limits.min_pct || value.target_pct > limits.max_pct) {
    ctx.addIssue({ code: 'custom', path: ['target_pct'], message: `Must be between ${limits.min_pct} and ${limits.max_pct}` });
  }
  if (value.duration_hours !== null && value.duration_hours > limits.max_hours) {
    ctx.addIssue({ code: 'custom', path: ['duration_hours'], message: `Must be at most ${limits.max_hours} hours` });
  }
  if (new Set(value.games.map((game) => game.game_code)).size !== value.games.length) {
    ctx.addIssue({ code: 'custom', path: ['games'], message: 'Each game can be listed once' });
  }
  if (value.direction !== 'loss') return;
  if (value.duration_hours === null) {
    ctx.addIssue({ code: 'custom', path: ['duration_hours'], message: 'A loss plan needs an end time' });
  }
  value.games.forEach((game, index) => {
    if (game.loss_budget_coins === null) {
      ctx.addIssue({ code: 'custom', path: ['games', index, 'loss_budget_coins'], message: 'A loss plan needs a budget' });
    }
  });
};

export const planPreviewSchema = z.object({ body: planFields.superRefine(checkPlan) });

export const planStartSchema = z.object({
  body: planFields
    .extend({
      fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
      reason,
      /** Loss plans: the total budget, typed again by the admin. */
      confirm_total_budget: coins.nullable(),
    })
    .strict()
    .superRefine(checkPlan),
});

export const planStopSchema = z.object({
  params: z.object({ id: z.string().trim().min(1).max(64) }),
  body: z.object({ reason }).strict(),
});

export const planStopAllSchema = z.object({ body: z.object({ reason }).strict() });

export type PlanPreviewBody = PlanFields;
export type PlanStartBody = z.infer<typeof planStartSchema>['body'];
