import { z } from 'zod';

const dateQuery = z.coerce.date().optional();
/** Business day (YYYY-MM-DD, Asia/Dhaka). Preferred over from/to: matches the daily rollups exactly. */
const dayQuery = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').optional();

export const analyticsOverviewSchema = z.object({
  query: z.object({
    from: dateQuery,
    to: dateQuery,
    from_date: dayQuery,
    to_date: dayQuery,
  }),
});

const boolQuery = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
  .optional()
  .transform((value) => {
    if (value === undefined) return undefined;
    if (typeof value === 'boolean') return value;
    return value === 'true' || value === '1';
  });

export const analyticsUsersSchema = z.object({
  query: z.object({
    search: z.string().trim().max(200).optional().default(''),
    platform_app_id: z.string().trim().cuid().optional(),
    from: dateQuery,
    to: dateQuery,
    from_date: dayQuery,
    to_date: dayQuery,
    /** When true (default), only humans who placed bets in the window. */
    players_only: boolQuery.default(true),
    page: z.coerce.number().int().positive().default(1),
    limit: z
      .union([
        z.literal(10),
        z.literal(20),
        z.literal(50),
        z.literal(100),
        z.literal('10'),
        z.literal('20'),
        z.literal('50'),
        z.literal('100'),
      ])
      .transform((value) => Number(value) as 10 | 20 | 50 | 100)
      .default(20),
    sort: z
      .enum(['lost', 'won', 'coins_added', 'net_result', 'balance', 'company_profit'])
      .default('company_profit'),
    sort_dir: z.enum(['asc', 'desc']).default('desc'),
  }),
});

export const analyticsUserDetailSchema = z.object({
  params: z.object({
    user_id: z.string().trim().cuid(),
  }),
  query: z.object({
    from: dateQuery,
    to: dateQuery,
    from_date: dayQuery,
    to_date: dayQuery,
    page: z.coerce.number().int().positive().default(1),
    limit: z
      .union([
        z.literal(10),
        z.literal(20),
        z.literal(50),
        z.literal(100),
        z.literal('10'),
        z.literal('20'),
        z.literal('50'),
        z.literal('100'),
      ])
      .transform((value) => Number(value) as 10 | 20 | 50 | 100)
      .default(50),
  }),
});

export type AnalyticsOverviewQuery = z.infer<typeof analyticsOverviewSchema>['query'];
export type AnalyticsUsersQuery = z.infer<typeof analyticsUsersSchema>['query'];
export type AnalyticsUserDetailQuery = z.infer<typeof analyticsUserDetailSchema>['query'];
