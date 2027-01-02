import { config } from 'dotenv';
import { createClient } from 'redis';
import { betTimingKey, type collectBetTimings } from '../utils/bet-timing';

config({ quiet: true });
const args = process.argv.slice(2);
const count = Number(args.find(arg => arg !== '--json') ?? 10);
if (!process.env.REDIS_URL || !Number.isInteger(count) || count < 1 || count > 120) {
  console.error('Set REDIS_URL and use npm run --silent metrics:bets -- [1..120] [--json]');
  process.exit(1);
}

const client = createClient({
  url: process.env.REDIS_URL,
  socket: { reconnectStrategy: false, connectTimeout: 6000 },
});
client.on('error', () => {});
type Window = { at: string; bets: ReturnType<typeof collectBetTimings> };
try {
  await client.connect();
  const entries = await client.lRange(betTimingKey, 0, count - 1);
  const windows: Window[] = entries.map(entry => JSON.parse(entry));
  if (args.includes('--json')) {
    console.log(JSON.stringify(windows));
  } else {
    if (!windows.length) console.log('No bet windows available.');
    for (const { at, bets } of windows) {
      console.log(at, 'UTC • milliseconds • p50/p95/p99');
      for (const [label, { count, ms }] of Object.entries(bets)) {
        const summary = Object.entries(ms).map(([k, v]) =>
          `${k}[${v.n}]=${v.p50}/${v.p95}/${v.p99}`);
        console.log(`  ${label} (${count}) ${summary.join(' ')}`);
      }
    }
  }
} catch {
  console.error('Could not read bet timing windows. Check Redis connectivity and access.');
  process.exitCode = 1;
} finally {
  if (client.isOpen) client.destroy();
}
