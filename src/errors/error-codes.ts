/**
 * Stable, machine-readable error codes sent with every error response.
 *
 * The admin panel maps each code to a plain-Bangla explanation and the next
 * step for the user, so codes must never be renamed once released. Add new
 * codes instead.
 */
export const ERROR_CODES = [
  // auth & session
  'ADMIN_AUTH_REQUIRED',
  'ADMIN_SESSION_EXPIRED',
  'ADMIN_INVALID_CREDENTIALS',
  'ADMIN_ACCOUNT_LOCKED',
  'ADMIN_ACCOUNT_INACTIVE',
  'ADMIN_PASSWORD_CHANGE_REQUIRED',
  'PASSWORD_TOO_WEAK',
  'PASSWORD_REUSED',
  'PERMISSION_DENIED',
  'ADMIN_EMAIL_TAKEN',
  'LAST_SUPER_ADMIN',
  'ADMIN_NOT_FOUND',
  // request handling
  'IDEMPOTENCY_KEY_REQUIRED',
  'IDEMPOTENCY_KEY_REUSED',
  'REQUEST_IN_PROGRESS',
  'VALIDATION_FAILED',
  'INVALID_JSON',
  'PAYLOAD_TOO_LARGE',
  'DATE_RANGE_INVALID',
  'RATE_LIMITED',
  'ENDPOINT_NOT_FOUND',
  'DUPLICATE',
  // approvals
  'APPROVAL_SELF_APPROVE',
  'APPROVAL_NOT_REQUESTER',
  'APPROVAL_ROLE_NOT_ALLOWED',
  'APPROVAL_EXPIRED',
  'APPROVAL_ALREADY_DECIDED',
  'APPROVAL_ALREADY_APPLIED',
  'APPROVAL_NOT_READY',
  'APPROVAL_MISMATCH',
  'APPROVAL_NOT_FOUND',
  'CONFIG_CHANGED_SINCE_REQUEST',
  'CONFIG_RESET_INVALID',
  // games & configs
  'GAME_NOT_READY',
  'GAME_CONFIG_NOT_PUBLISHED',
  'GAME_NOT_ACCEPTING_BETS',
  'GAME_ROUND_ACTIVE',
  'CONFIG_NOT_FOUND',
  'CONFIG_LOCKED',
  'CONFIG_INVALID',
  // rounds
  'ROUND_NOT_FOUND',
  'ROUND_NONE_ACTIVE',
  'ROUND_CANCEL_TOO_LATE',
  'ROUND_RESULT_UNAVAILABLE',
  // bets & wallets
  'BET_CLOSED',
  'BET_INVALID',
  'BET_AMOUNT_OUT_OF_RANGE',
  'BET_ROUND_LIMIT',
  'WALLET_BUSY_RETRY',
  'INSUFFICIENT_BALANCE',
  'WALLET_NEGATIVE',
  'AMOUNT_ZERO',
  'WALLET_NOT_FOUND',
  // host app wallet
  'HOST_WALLET_NOT_CONFIGURED',
  'HOST_WALLET_TIMEOUT',
  'HOST_WALLET_LOCKED',
  'HOST_WALLET_ERROR',
  // players & platform apps
  'PLAYER_AUTH_REQUIRED',
  'APP_AUTH_FAILED',
  'APP_DISABLED',
  'APP_REQUIRED',
  'APP_DUPLICATE',
  'APP_NOT_FOUND',
  'PLAYER_NOT_FOUND',
  // player win targets
  'WIN_TARGET_EXISTS',
  'WIN_TARGET_NOT_FOUND',
  // company profit/loss plans
  'OUTCOME_PLAN_OUTDATED',
  'OUTCOME_PLAN_BLOCKED',
  'OUTCOME_PLAN_BUDGET_MISMATCH',
  'OUTCOME_PLAN_RUNNING',
  'OUTCOME_PLAN_NOT_FOUND',
  'OUTCOME_PLAN_NEEDS_POLICY',
  // data purge
  'PURGE_NOT_FOUND',
  'PURGE_ROUND_RUNNING',
  'PURGE_TOO_RECENT',
  'PURGE_HOST_PENDING',
  'PURGE_PLAYER_SPENT',
  'PURGE_CONFIRM_MISMATCH',
  // assets
  'ASSET_STORAGE_UNAVAILABLE',
  'ASSET_BAD_FORMAT',
  'ASSET_TOO_LARGE',
  'ASSET_BAD_SIZE',
  'ASSET_MISSING',
  'ASSET_UPLOAD_MISMATCH',
  'ASSET_NOT_FOUND',
  'ASSET_IN_USE',
  'ASSET_NOT_READY',
  // ops
  'ALERT_ALREADY_HANDLED',
  // generic status fallbacks
  'BAD_REQUEST',
  'NOT_FOUND',
  'CONFLICT',
  'UPSTREAM_ERROR',
  'UPSTREAM_TIMEOUT',
  'SERVICE_UNAVAILABLE',
  'SERVER_ERROR',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** Message patterns of known AppErrors, most specific first. */
const MESSAGE_RULES: Array<[RegExp, ErrorCode]> = [
  [/^Admin session is invalid or expired$/, 'ADMIN_SESSION_EXPIRED'],
  [/^(Admin authentication is required|Admin identity is required|Authenticated admin and Idempotency-Key are required|Admin identity and Idempotency-Key are required)$/, 'ADMIN_AUTH_REQUIRED'],
  [/^Invalid admin credentials$/, 'ADMIN_INVALID_CREDENTIALS'],
  [/^Admin account is temporarily locked$/, 'ADMIN_ACCOUNT_LOCKED'],
  [/^Admin account is not active$/, 'ADMIN_ACCOUNT_INACTIVE'],
  [/^Change the temporary admin password/, 'ADMIN_PASSWORD_CHANGE_REQUIRED'],
  [/^Password must be between/, 'PASSWORD_TOO_WEAK'],
  [/^New password must differ/, 'PASSWORD_REUSED'],
  [/^(Insufficient admin permission|You do not have permission to manage admin accounts|You cannot assign that admin role|You cannot manage this admin account|Only a super admin can manage policy|Only a game admin can .*|Your role cannot start or stop profit\/loss plans)$/, 'PERMISSION_DENIED'],
  [/^(An admin with this email already exists|This email is already registered to another admin account.*)$/, 'ADMIN_EMAIL_TAKEN'],
  [/^The last active (dev )?super admin cannot be disabled or demoted$/, 'LAST_SUPER_ADMIN'],
  [/^Admin user not found$/, 'ADMIN_NOT_FOUND'],

  [/^Idempotency-Key header is required$/, 'IDEMPOTENCY_KEY_REQUIRED'],
  [/^(Idempotency key was already used for another request|client_request_id belongs to another user)$/, 'IDEMPOTENCY_KEY_REUSED'],
  [/already being processed$/, 'REQUEST_IN_PROGRESS'],
  [/must be before to$/, 'DATE_RANGE_INVALID'],

  [/^The requesting admin cannot approve their own request$/, 'APPROVAL_SELF_APPROVE'],
  [/^Only the requesting admin can apply this approval$/, 'APPROVAL_NOT_REQUESTER'],
  [/^(This admin role cannot approve the requested action|This approval request is outside your role scope|Approver account is unavailable)$/, 'APPROVAL_ROLE_NOT_ALLOWED'],
  [/^Approval request has expired$/, 'APPROVAL_EXPIRED'],
  [/^This admin has already decided on the request$/, 'APPROVAL_ALREADY_DECIDED'],
  [/^Approval request was already applied$/, 'APPROVAL_ALREADY_APPLIED'],
  [/(approval is not ready|^Approval request is not approved|^Approval request is not ready to apply|^Approval request is no longer pending|^Config is no longer awaiting approval)$/, 'APPROVAL_NOT_READY'],
  [/(^Approval payload integrity check failed$|does not match the approved request$|no longer matches the approved snapshot$)/, 'APPROVAL_MISMATCH'],
  [/(approval not found|^Approval request not found)$/, 'APPROVAL_NOT_FOUND'],
  [/^House profit config changed after this request was made/, 'CONFIG_CHANGED_SINCE_REQUEST'],
  [/^The default config cannot be reset to itself$/, 'CONFIG_RESET_INVALID'],

  [/(game not initialized|game not found|runtime is not initialized|game is not fully initialized|game configuration is unavailable|^Game currency is unavailable)$/, 'GAME_NOT_READY'],
  [/^Publish a .+ config before (activating|starting) the game$/, 'GAME_CONFIG_NOT_PUBLISHED'],
  [/is not accepting bets$/, 'GAME_NOT_ACCEPTING_BETS'],
  [/^The game can only be disabled when no round is active$/, 'GAME_ROUND_ACTIVE'],
  [/^Config version not found$/, 'CONFIG_NOT_FOUND'],
  [/^(Publish a new config version to change round timing|Only draft or published configs can be edited|Only draft configs can be edited|Only draft configs can be submitted for approval|A config referenced by a round cannot be edited|Option codes cannot be changed on a config referenced by rounds|Option .+ not found)$/, 'CONFIG_LOCKED'],
  [/(config cannot be published:|^Config must contain|failed the expected-payout safety check$)/, 'CONFIG_INVALID'],

  [/^Round not found$/, 'ROUND_NOT_FOUND'],
  [/^There is no active round to cancel$/, 'ROUND_NONE_ACTIVE'],
  [/^Round can only be cancelled before/, 'ROUND_CANCEL_TOO_LATE'],
  [/^(Round result is hidden until public reveal|Round has no immutable result to verify)$/, 'ROUND_RESULT_UNAVAILABLE'],

  [/^Betting is closed for this round$/, 'BET_CLOSED'],
  [/^(Invalid betting option|Invalid betting deck|Bet amount is not an enabled chip denomination|You can back only one option per round)$/, 'BET_INVALID'],
  [/^Bet must be between /, 'BET_AMOUNT_OUT_OF_RANGE'],
  // Explicitly retain the existing HTTP 400 code for this admin-only error.
  [/^Bots do not have player profit limits$/, 'BAD_REQUEST'],
  [/^No matching confirmed wallet debit$/, 'CONFLICT'],
  [/^Maximum round bet limit exceeded$/, 'BET_ROUND_LIMIT'],
  [/^Wallet balance changed; retry the (bet|adjustment)$/, 'WALLET_BUSY_RETRY'],
  [/^Insufficient wallet balance/, 'INSUFFICIENT_BALANCE'],
  [/^Wallet balance cannot become negative$/, 'WALLET_NEGATIVE'],
  [/^amount cannot be zero$/, 'AMOUNT_ZERO'],
  [/^Player wallet not (found for user ID|initialized)$/, 'WALLET_NOT_FOUND'],

  [/^This bet attempt was already closed without a bet/, 'DUPLICATE'],
  [/^Remote wallet_base_url is not configured/, 'HOST_WALLET_NOT_CONFIGURED'],
  [/^(Host wallet did not respond to bet debit|Host wallet balance check failed)/, 'HOST_WALLET_TIMEOUT'],
  [/^(Your wallet is temporarily locked by host app|Your wallet is locked in the host app)/, 'HOST_WALLET_LOCKED'],
  [/^(Host wallet |Failed to read balance from host wallet)/, 'HOST_WALLET_ERROR'],

  [/^(Player token is required for host app players|Authenticated player identity is required|Player identity missing|Player token has no app claim|appKey is required or must be present in token app claim|Invalid or expired player token: .*|Invalid player token: .*)$/, 'PLAYER_AUTH_REQUIRED'],
  [/^(Platform integration requires .*|Invalid app credentials)$/, 'APP_AUTH_FAILED'],
  [/^(Platform app is disabled|Platform user is disabled|Betting is disabled for this account)/, 'APP_DISABLED'],
  [/^(Platform app is mandatory|Selected platform app does not exist)$/, 'APP_REQUIRED'],
  [/^A platform app with this package name already exists$/, 'APP_DUPLICATE'],
  [/^Platform app not found/, 'APP_NOT_FOUND'],
  [/^(Platform user not found|Platform user not found for this app|User not found|Player has no risk history yet)$/, 'PLAYER_NOT_FOUND'],
  [/^House profit history entry not found$/, 'NOT_FOUND'],

  [/^S3-compatible asset storage/, 'ASSET_STORAGE_UNAVAILABLE'],
  [/^(Only PNG, JPEG, and WebP assets are supported|Asset is not a valid decodable image|Asset signature does not match its declared MIME type)$/, 'ASSET_BAD_FORMAT'],
  [/(2 MB or smaller|exceeds 2 MB)$/, 'ASSET_TOO_LARGE'],
  [/must be square and between/, 'ASSET_BAD_SIZE'],
  [/^(A file is required|Uploaded asset body is missing)$/, 'ASSET_MISSING'],
  [/checksum or size does not match/, 'ASSET_UPLOAD_MISMATCH'],
  [/^(Pending asset not found|Asset not found)$/, 'ASSET_NOT_FOUND'],
  [/cannot be deleted$/, 'ASSET_IN_USE'],
  [/^(Every referenced option asset must be uploaded and ready|Option artwork must come from a managed asset|Referenced option asset has no published CDN URL)$/, 'ASSET_NOT_READY'],

  [/^(Alert is no longer open|Alert is already resolved)$/, 'ALERT_ALREADY_HANDLED'],

  [/^This player already has a running win target$/, 'WIN_TARGET_EXISTS'],
  [/^Win target not found or already ended$/, 'WIN_TARGET_NOT_FOUND'],
  [/^Settings changed after the plan was checked/, 'OUTCOME_PLAN_OUTDATED'],
  [/^Fix the blocking reminders before starting the plan$/, 'OUTCOME_PLAN_BLOCKED'],
  [/^The confirmed total budget does not match the plan budget$/, 'OUTCOME_PLAN_BUDGET_MISMATCH'],
  [/^A profit\/loss plan is already running for this game$/, 'OUTCOME_PLAN_RUNNING'],
  [/^Profit\/loss plan not found or already ended$/, 'OUTCOME_PLAN_NOT_FOUND'],
  [/^Stop the running profit\/loss plan before turning off the bot policy$/, 'OUTCOME_PLAN_NEEDS_POLICY'],
  [/^No round or bet exists with this ID$/, 'PURGE_NOT_FOUND'],
  [/^This round is still running; only finished rounds can be deleted$/, 'PURGE_ROUND_RUNNING'],
  [/^Dashboard totals have not reached this round yet/, 'PURGE_TOO_RECENT'],
  [/^Coins for this round are still being sent to the host app/, 'PURGE_HOST_PENDING'],
  [/^A player has already spent the coins that would be taken back$/, 'PURGE_PLAYER_SPENT'],

  [/^(Approval threshold cannot be negative|Invalid launch path|Query param "app" is required)$/, 'VALIDATION_FAILED'],
  [/^(Unknown special type for this game)$/, 'VALIDATION_FAILED'],
  [/^(Only a super admin can trigger a special round|Manual special rounds are switched off on this server)$/, 'PERMISSION_DENIED'],
];

/** Code for a known message, or undefined. */
export const codeForMessage = (message: string): ErrorCode | undefined =>
  MESSAGE_RULES.find(([pattern]) => pattern.test(message))?.[1];

/** Last-resort code from the HTTP status. */
export const codeForStatus = (status: number): ErrorCode => {
  if (status === 400) return 'BAD_REQUEST';
  if (status === 401) return 'ADMIN_AUTH_REQUIRED';
  if (status === 403) return 'PERMISSION_DENIED';
  if (status === 404) return 'NOT_FOUND';
  if (status === 409) return 'CONFLICT';
  if (status === 413) return 'PAYLOAD_TOO_LARGE';
  if (status === 423) return 'ADMIN_ACCOUNT_LOCKED';
  if (status === 429) return 'RATE_LIMITED';
  if (status === 502) return 'UPSTREAM_ERROR';
  if (status === 503) return 'SERVICE_UNAVAILABLE';
  if (status === 504) return 'UPSTREAM_TIMEOUT';
  if (status >= 400 && status < 500) return 'BAD_REQUEST';
  return 'SERVER_ERROR';
};

export const resolveErrorCode = (status: number, message: string, explicit?: ErrorCode): ErrorCode =>
  explicit ?? codeForMessage(message) ?? codeForStatus(status);
