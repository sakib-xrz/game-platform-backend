import type { ErrorCode } from './error-codes';

class AppError extends Error {
  statusCode: number;
  errors?: string[] | Record<string, string[]>;
  /** Optional explicit code; otherwise derived from the message. */
  code?: ErrorCode;

  constructor(
    statusCode: number,
    message: string,
    errors?: string[] | Record<string, string[]>,
    code?: ErrorCode,
  ) {
    super(message);
    this.statusCode = statusCode;
    this.errors = errors;
    this.code = code;
    Error.captureStackTrace(this, this.constructor);
  }
}

export default AppError;
