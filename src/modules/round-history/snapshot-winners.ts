import { botIdentityVersion } from '@/modules/game-bot/bot-identity';

// One entry per game, only for already published results. A new result,
// winning option, payout multiplier or identity refresh changes the key.
// Never include live standings, balances or caller data here.
export function snapshotWinners<T extends { round_id: string }, R>(
  load: (targets: T[]) => Promise<R>,
) {
  let entry: { key: string; expires: number; value: Promise<R> } | undefined;
  return (targets: T[]): Promise<R> => {
    const key = JSON.stringify([botIdentityVersion(), targets], (_, value) =>
      typeof value === 'bigint' ? value.toString() : value,
    );
    const now = Date.now();
    if (entry && entry.key === key && entry.expires > now) return entry.value;
    const value = load(targets).catch((error) => {
      if (entry?.value === value) entry = undefined;
      throw error;
    });
    entry = { key, expires: now + 5_000, value };
    return value;
  };
}
