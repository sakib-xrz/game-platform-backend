export type ApiErrorResponse = {
  success: false;
  statusCode: number;
  /** Stable machine-readable code, see src/errors/error-codes.ts */
  code: string;
  message: string;
  errors?: string[];
  /** Validation messages per field, e.g. { 'config.max_daily_loss_coins': [...] } */
  fields?: Record<string, string[]>;
  request_id?: string;
  path?: string;
  stack?: string;
  timestamp: string;
};
