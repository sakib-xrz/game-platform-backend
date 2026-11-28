# Game Platform REST API Contract

Base path: `/api/v1`

---

## Response envelope

All successful HTTP responses use this shape:

```json
{
  "statusCode": 200,
  "success": true,
  "message": "Human-readable status",
  "data": { },
  "timestamp": "2026-08-23T16:00:00.000Z"
}
```

Errors:

```json
{
  "success": false,
  "statusCode": 400,
  "code": "VALIDATION_FAILED",
  "message": "Validation failed",
  "errors": ["body.config.max_daily_loss_coins: Must be at least 1 coins"],
  "fields": { "config.max_daily_loss_coins": ["Must be at least 1 coins"] },
  "request_id": "6f1c…",
  "timestamp": "2026-08-23T16:00:00.000Z"
}
```

- `code` is stable and machine-readable; clients must branch on it, never on `message`.
  The full list is `ERROR_CODES` in `src/errors/error-codes.ts`; the admin panel maps
  every code to a Bangla explanation in `game-platform-frontend/lib/admin-errors-bn.ts`.
  A test fails if any `AppError` message in `src/` has no code.
- `fields` is present for validation errors: field path (without `body.`/`query.`) → messages.
- `request_id` identifies the request in server logs; show it to users for support.

Amounts and balances are always **integer strings** (no decimals), e.g. `"500"`.

---

## 1. Platform app integration (app backend → game backend)

**Full documentation for the 4 integration endpoints:** [platform-integration-api.md](./platform-integration-api.md)

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/integrations/users/sync` | Register or update user |
| POST | `/integrations/users/coins` | Credit coins app → game |
| GET | `/integrations/users/:external_user_id/coins` | Get balance |
| POST | `/integrations/users/coins/withdraw` | Withdraw coins game → app |

All integration endpoints are **public**. Every request must include `app_name`, `package_name`, and `sha_key`; all three must match an active Platform App. See the linked doc for bodies and responses.

---

## 2. Admin — platform apps (setup)

Requires admin bearer session. Mutations need `Idempotency-Key`.

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/admin/platform-apps` | List apps |
| GET | `/admin/platform-apps/:app_id` | Get one app |
| POST | `/admin/platform-apps` | Create app (returns `signing_secret` once) |
| PATCH | `/admin/platform-apps/:app_id` | Update app name, sha_key, status |
| DELETE | `/admin/platform-apps/:app_id` | Delete app |
| POST | `/admin/platform-apps/:app_id/regenerate-signing-secret` | Rotate signing secret |

**Create body:**

```json
{
  "app_name": "Greedy Live",
  "package_name": "com.example.greedy",
  "sha_key": "AA:BB:CC:DD:EE:FF",
  "status": "active"
}
```

| Field | Purpose |
|-------|---------|
| `app_name` | Display name |
| `package_name` | Android package ID; sent as `package_name` on public integration calls |
| `sha_key` | Android signing certificate fingerprint (attestation metadata) |
| `signing_secret` | Auto-generated on create (legacy field; integration APIs no longer require HMAC) |

---

## 3. Game player APIs (in-game UI)

Use these when the **player is inside a game screen**.  
These are separate from app integration above.

**Auth (dev only today):** `X-User-Id: <internal-wallet-user-id>` when `ALLOW_DEV_IDENTITY_HEADER=true`.  
Production will use platform user identity after player auth is wired.

### Shared bet body (Greedy, Teen Patti, Lucky 77, Greedy Classic)

Used only for **placing bets inside a game round**:

| Field | Description |
|-------|-------------|
| `round_id` | ID of the current open round (from snapshot) |
| `option_id` | ID of the symbol/hand/option the player picks (from snapshot) |
| `amount` | Bet size as positive integer string |
| `client_request_id` | Unique idempotency key per bet attempt (12–128 chars) |

```json
{
  "round_id": "cm12345678901234567890123",
  "option_id": "cm22345678901234567890123",
  "amount": "500",
  "client_request_id": "device-unique-bet-request-id"
}
```

### Greedy

| Method | Path | Auth |
|--------|------|------|
| GET | `/games/greedy/snapshot` | Player |
| POST | `/games/greedy/bets` | Player |
| GET | `/games/greedy/my-bets?page=1&limit=20` | Player |
| GET | `/games/greedy/rounds?page=1&limit=20` | Public |
| GET | `/games/greedy/rounds/:round_id` | Public |

### Teen Patti

| Method | Path | Auth |
|--------|------|------|
| GET | `/games/teen-patti/snapshot` | Player |
| POST | `/games/teen-patti/bets` | Player |
| GET | `/games/teen-patti/my-bets?page=1&limit=20` | Player |
| GET | `/games/teen-patti/rounds?page=1&limit=20` | Public |
| GET | `/games/teen-patti/rounds/:round_id` | Public |

### Lucky 77

| Method | Path | Auth |
|--------|------|------|
| GET | `/games/lucky-77/snapshot` | Player |
| POST | `/games/lucky-77/bets` | Player |
| GET | `/games/lucky-77/my-bets?page=1&limit=20` | Player |
| GET | `/games/lucky-77/rounds?page=1&limit=20` | Public |
| GET | `/games/lucky-77/rounds/:round_id` | Public |

### Greedy Classic

| Method | Path | Auth |
|--------|------|------|
| GET | `/games/greedy-classic/snapshot` | Player |
| POST | `/games/greedy-classic/bets` | Player |
| GET | `/games/greedy-classic/my-bets?page=1&limit=20` | Player |
| GET | `/games/greedy-classic/rounds?page=1&limit=20` | Public |
| GET | `/games/greedy-classic/rounds/:round_id` | Public |

Greedy Classic is at feature parity with Greedy: the snapshot round includes a live `bettors` aggregate (per round/option/user) and revealed results (snapshot, history, and single-round endpoints) include a `top_winners` podium of up to three real users. A user may back multiple options in the same round (the previous one-option-per-round restriction has been removed).

### Wallet (player)

| Method | Path | Auth |
|--------|------|------|
| GET | `/wallets/me` | Player |
| GET | `/wallets/me/transactions?page=1&limit=20` | Player |

---

## 4. Admin — games, wallet, auth

Admin uses `Authorization: Bearer <session_token>`. Mutations require `Idempotency-Key`.

### Auth

| Method | Path |
|--------|------|
| POST | `/admin/auth/login` |
| GET | `/admin/auth/me` |
| POST | `/admin/auth/logout` |
| POST | `/admin/auth/password/change` |
| GET | `/admin/auth/sessions` |
| POST | `/admin/auth/sessions/:session_id/revoke` |

### Admin users & policy

| Method | Path |
|--------|------|
| GET/POST/PATCH | `/admin/admin-users`, `/admin/admin-users/:admin_id` |
| GET/PATCH | `/admin/policy` |
| GET/POST | `/admin/approvals`, `/admin/approvals/:approval_id/approve|reject` |

### Wallet admin

| Method | Path |
|--------|------|
| GET | `/admin/wallets?search=&page=1&limit=20` |
| POST | `/admin/wallets/adjust` |

**Adjust body:**

```json
{
  "user_id": "internal-platform-user-id",
  "direction": "credit",
  "amount": "10000",
  "reason": "support adjustment",
  "ticket_reference": "SUP-12345"
}
```

### Game admin (per game: `greedy`, `teen-patti`, `lucky-77`, `greedy-classic`)

Under `/admin/games/{game}/`:

| Method | Path pattern |
|--------|--------------|
| GET | `runtime`, `config-versions`, `overview`, `health`, `metrics`, `audit-logs`, `alerts`, `rounds`, `rounds/:round_id`, … |
| POST | `config-versions`, `config-versions/validate`, `resume`, `pause`, `cancel-current-round`, `availability`, … |

Greedy config create requires 8 options. Teen Patti requires 3 decks + `rake_bps`. Lucky 77 requires 3 options.

High-risk actions (publish config, large wallet adjust, round cancel) use the approval workflow.

Teen Patti configs also take `winner_payout_bps` (10001–30000, default 20000 = 2.00x);
settlement, leaderboard and profit steering all use it.

### House profit control (`/admin/games/house-profit`)

| Method | Path | Permission | Notes |
|--------|------|------------|-------|
| GET | `overview?period=daily\|weekly\|monthly` | `game.read` | Per-game status `meeting_target`/`below_target`/`losing`/`no_bets`, `config_source`, chart. Business day = `BUSINESS_TIMEZONE` (default Asia/Dhaka). |
| GET | `live` | `game.read` | Latest steering mode per game + mode counts today (Redis). |
| GET | `config/:game_code` | `game.read` | `game_code` ∈ `default, greedy, greedy-classic, lucky-77, teen-patti`. Returns `{ source, inherited, updated_at, config }`. |
| GET | `config/:game_code/history` | `game.read` | Audit entries of requested/applied changes. |
| PUT | `config/:game_code` | `house_profit.manage` | Body `{ config?: Partial<settings>, reset_to_default?: true, reason }`. Validates the merged config and creates an approval (`house_profit.update`). Returns 202 `pending_approval`. |
| POST | `config/apply-approved` | `house_profit.manage` | Body `{ approval_id }`. Requester only, after another admin approved. Rejected with `CONFIG_CHANGED_SINCE_REQUEST` if the config changed meanwhile. |
| POST | `config/:game_code/restore` | `house_profit.manage` | Body `{ audit_log_id, reason }`. Requests (approval) the settings that were live before that change. |

Settings: `target_house_profit_pct` + `target_player_rtp_pct` (must sum to 100), `max_daily_loss_coins` (≥1),
`give_back_lost_pct`, `give_back_window_days`, `big_wins_mode` (`careful`=½, `balanced`, `open`=2× jackpot rates and round cap),
`weekly_guarantee_enabled`, `min_weekly_profit_pct`, `anti_profit_exit_enabled`, `round_payout_cap_pct_of_daily_loss`,
`weekly_recovery_payout_cap_pct`, `weekly_min_wagered_coins`, `rtp_floor_pct`, `rtp_ceiling_pct`, `give_back_rtp_ceiling_pct`.
When the daily loss limit freezes payouts a critical ops alert `HOUSE_DAILY_LOSS_LIMIT_HIT` is raised once per game per day.

### Bot policy (`/admin/games/bot-policy`)

| Method | Path | Permission | Notes |
|--------|------|------------|-------|
| GET | `:game_code`, `:game_code/history` | `game.read` | Effective policy (game row → `default` row → built-in). |
| PUT | `:game_code` | `house_profit.manage` | Body `{ policy?: Partial<policy>, reset_to_default?: true, reason }`. Applies within ~5s. |

`enabled: false` disables bots **and** profit steering for that game (results become purely random).

### Player risk (`/admin/games/player-risk`)

| Method | Path | Permission | Notes |
|--------|------|------------|-------|
| GET | `:user_id` | `game.read` | Cooling, win streak, jackpot lock, lifetime totals, give-back window net. |
| POST | `:user_id/reset` | `game.runtime.control` | Body `{ reset_cooling?, reset_win_streak?, reset_jackpot_lock?, reset_lifetime_net?, reason }`. |

### Deploying these changes

Run `npm run prisma:deploy` **before** starting the new API/worker build. New migrations:
`20261128120000_daily_player_game_stats`, `20261128130000_house_profit_configurable_limits`,
`20261128140000_teen_patti_winner_payout`.

---

## 5. Health

| Method | Path |
|--------|------|
| GET | `/health/live` |
| GET | `/health/ready` |

---

## Game bots (internal)

Live game rooms may include **synthetic bot players** that:

- Appear in public game snapshots with display names and avatars
- Do **not** use wallets or write coin ledger entries
- Are **excluded** from admin metrics, round bet lists, and player summary APIs

When human players participate, round outcomes may use an internal biased selector so bot-favored results occur roughly 85% of the time. Admin audit fields remain integrity hashes for stored results, not proof of neutral odds.

---

## Quick reference: which API for what?

| Your task | Doc |
|-----------|-----|
| Register user from app | [platform-integration-api.md](./platform-integration-api.md) → sync |
| Send coins to game | [platform-integration-api.md](./platform-integration-api.md) → credit |
| Check coin balance | [platform-integration-api.md](./platform-integration-api.md) → get balance |
| Pull coins back to app | [platform-integration-api.md](./platform-integration-api.md) → withdraw |
| Place bet in Greedy UI | `POST /games/greedy/bets` (needs `round_id`, `option_id`) |
| Register app + get signing secret | Admin `POST /admin/platform-apps` |
