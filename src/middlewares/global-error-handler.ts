import { ErrorRequestHandler } from 'express';
import multer from 'multer';
import { Prisma } from '@/generated/prisma/client';
import { ZodError } from 'zod';
import config from '@/config';
import AppError from '@/errors/app-error';
import { resolveErrorCode, type ErrorCode } from '@/errors/error-codes';
import { logger } from '@/utils/logger';

/** "body.config.max_daily_loss_coins" -> "config.max_daily_loss_coins" */
const fieldPath = (path: PropertyKey[]): string => {
  const parts = path.map(String);
  if (['body', 'query', 'params'].includes(parts[0] ?? '')) parts.shift();
  return parts.join('.') || '_';
};

const globalErrorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  let statusCode = 500;
  let message = config.node_env === 'production' ? 'Unexpected server error' : String(err?.message || err);
  let errors: string[] | Record<string, string[]> | undefined;
  let fields: Record<string, string[]> | undefined;
  let code: ErrorCode | undefined;

  if (err instanceof ZodError) {
    statusCode = 400;
    message = 'Validation failed';
    code = 'VALIDATION_FAILED';
    errors = err.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
    fields = {};
    for (const issue of err.issues) {
      const key = fieldPath(issue.path);
      (fields[key] ??= []).push(issue.message);
    }
  } else if (err instanceof AppError) {
    statusCode = err.statusCode;
    message = err.message;
    errors = err.errors;
    code = err.code;
  } else if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
    statusCode = 409;
    message = 'A unique constraint was violated';
    code = 'DUPLICATE';
  } else if (err instanceof multer.MulterError) {
    statusCode = 400;
    message = err.message;
    code = err.code === 'LIMIT_FILE_SIZE' ? 'ASSET_TOO_LARGE' : 'ASSET_MISSING';
  } else if (err?.type === 'entity.parse.failed') {
    statusCode = 400;
    message = 'Request body is not valid JSON';
    code = 'INVALID_JSON';
  } else if (err?.type === 'entity.too.large') {
    statusCode = 413;
    message = 'Request body is too large';
    code = 'PAYLOAD_TOO_LARGE';
  }

  code = resolveErrorCode(statusCode, message, code);
  if (res.locals?.playerStarted !== undefined) res.locals.playerErrorCode = code;

  logger.error('request_failed', {
    method: req.method,
    path: req.originalUrl,
    statusCode,
    code,
    request_id: req.request_id,
    error: err instanceof Error ? err.stack : err,
  });

  res.status(statusCode).json({
    success: false,
    statusCode,
    code,
    message,
    ...(errors ? { errors } : {}),
    ...(fields ? { fields } : {}),
    ...(req.request_id ? { request_id: req.request_id } : {}),
    ...(config.node_env !== 'production' && err instanceof Error
      ? { stack: err.stack }
      : {}),
    timestamp: new Date().toISOString(),
  });
};

export default globalErrorHandler;
