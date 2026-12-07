import { Request, Response, NextFunction } from 'express';
import { logger } from '../../utils/logger';
import {
  AuthenticatedClient,
  authenticate,
  isAuthEnabled,
} from '../../services/api-client.service';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      apiClient?: AuthenticatedClient;
    }
  }
}

/** Lấy key từ header "x-api-key" hoặc "Authorization: Bearer <key>". */
function extractKey(req: Request): string | undefined {
  const header = req.header('x-api-key');
  if (header) return header.trim();
  const auth = req.header('authorization');
  const m = auth?.match(/^Bearer\s+(\S+)$/i);
  return m?.[1];
}

/**
 * Xác thực API key cho các route /api/* (trừ /api/health, gắn trước middleware này).
 *
 * Bật khi .env có API_KEY hoặc đã tạo ít nhất 1 client (scripts/api-client.ts).
 * Chưa có key nào → cho qua (dev / LAN nội bộ), server có cảnh báo lúc khởi động.
 */
export async function apiKeyAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!(await isAuthEnabled())) return next();

    const key = extractKey(req);
    const client = key ? await authenticate(key) : null;
    if (!client) {
      logger.warn(
        `Unauthorized access to ${req.originalUrl} from ${req.ip} (${key ? 'invalid' : 'missing'} API key)`
      );
      res.setHeader('WWW-Authenticate', 'Bearer');
      res.status(401).json({ error: { message: 'Missing or invalid API key' } });
      return;
    }
    req.apiClient = client;
    next();
  } catch (e) {
    next(e); // lỗi DB → 500, không cho qua
  }
}

/** Ghi trạng thái xác thực lúc khởi động; cảnh báo nếu API đang mở không cần key. */
export async function logAuthStatus(): Promise<void> {
  try {
    if (await isAuthEnabled()) {
      logger.info('API key authentication: ENABLED');
    } else {
      logger.warn(
        'API authentication is DISABLED: no API_KEY in .env and no API client created. ' +
          'Create one: node dist/scripts/api-client.js create <name>'
      );
    }
  } catch {}
}

/**
 * Simple in-memory rate limiter theo IP.
 * Cho hệ thống nội bộ dùng đủ; production public nên dùng Redis.
 */
export function createRateLimiter(maxRequests: number, windowMinutes: number) {
  const windowMs = windowMinutes * 60 * 1000;
  const buckets = new Map<string, { count: number; resetAt: number }>();

  // Cleanup hết hạn định kỳ để tránh memory leak
  setInterval(() => {
    const now = Date.now();
    for (const [ip, b] of buckets.entries()) {
      if (b.resetAt < now) buckets.delete(ip);
    }
  }, windowMs).unref();

  return function rateLimit(req: Request, res: Response, next: NextFunction): void {
    const ip = req.ip || 'unknown';
    const now = Date.now();
    let bucket = buckets.get(ip);
    if (!bucket || bucket.resetAt < now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(ip, bucket);
    }
    bucket.count++;
    if (bucket.count > maxRequests) {
      const retryAfterSec = Math.ceil((bucket.resetAt - now) / 1000);
      res.setHeader('Retry-After', retryAfterSec);
      res.status(429).json({
        error: {
          message: `Too many requests. Try again in ${retryAfterSec}s.`,
        },
      });
      return;
    }
    next();
  };
}

/**
 * Security headers cơ bản (thay thế Helmet cho gọn dependency).
 */
export function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  next();
}
