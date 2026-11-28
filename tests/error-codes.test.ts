import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import AppError from '@/errors/app-error';
import { ERROR_CODES, codeForMessage, resolveErrorCode } from '@/errors/error-codes';
import globalErrorHandler from '@/middlewares/global-error-handler';

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === 'generated') return [];
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });

/** Every message literal passed to `new AppError(status, message)` in src/. */
const appErrorMessages = (): string[] => {
  const pattern = /new AppError\(\s*[^,]+?,\s*('(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)/g;
  const messages = new Set<string>();
  for (const file of sourceFiles(join(__dirname, '..', 'src'))) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(pattern)) {
      const literal = match[1]!;
      // Template parts become a sample value so the pattern can still match.
      messages.add(literal.slice(1, -1).replace(/\$\{[^}]*\}/g, 'x').replace(/\\'/g, "'"));
    }
  }
  return [...messages];
};

describe('error codes', () => {
  it('gives every AppError message in src a specific code', () => {
    const messages = appErrorMessages();
    expect(messages.length).toBeGreaterThan(100);
    const missing = messages.filter((message) => !codeForMessage(message));
    expect(missing).toEqual([]);
  });

  it('only resolves to declared codes and falls back by status', () => {
    expect(ERROR_CODES).toContain(resolveErrorCode(400, 'Betting is closed for this round'));
    expect(resolveErrorCode(400, 'Betting is closed for this round')).toBe('BET_CLOSED');
    expect(resolveErrorCode(500, 'something new')).toBe('SERVER_ERROR');
    expect(resolveErrorCode(504, 'something new')).toBe('UPSTREAM_TIMEOUT');
    expect(resolveErrorCode(409, 'x', 'DUPLICATE')).toBe('DUPLICATE');
  });
});

const run = (err: unknown) => {
  const res: any = {};
  res.status = vi.fn(() => res);
  res.json = vi.fn(() => res);
  globalErrorHandler(err, { method: 'GET', originalUrl: '/x', request_id: 'req-1' } as any, res, vi.fn());
  return { status: res.status.mock.calls[0][0], body: res.json.mock.calls[0][0] };
};

describe('global error handler', () => {
  it('adds the code and request id to AppError responses', () => {
    const { status, body } = run(new AppError(409, 'Betting is closed for this round'));
    expect(status).toBe(409);
    expect(body).toMatchObject({ success: false, code: 'BET_CLOSED', request_id: 'req-1' });
  });

  it('returns per-field messages for validation errors without the body/query prefix', () => {
    const schema = z.object({ body: z.object({ config: z.object({ max_daily_loss_coins: z.number().min(1) }) }) });
    const parsed = schema.safeParse({ body: { config: { max_daily_loss_coins: 0 } } });
    const { status, body } = run(parsed.success ? null : parsed.error);
    expect(status).toBe(400);
    expect(body.code).toBe('VALIDATION_FAILED');
    expect(Object.keys(body.fields)).toEqual(['config.max_daily_loss_coins']);
  });

  it('maps malformed JSON bodies to INVALID_JSON', () => {
    const { status, body } = run(Object.assign(new SyntaxError('Unexpected token'), { type: 'entity.parse.failed', status: 400 }));
    expect(status).toBe(400);
    expect(body.code).toBe('INVALID_JSON');
  });
});
