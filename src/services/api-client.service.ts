import crypto from 'crypto';
import { prisma } from '../db/prisma';
import { config } from '../config';

/**
 * API key riêng cho từng phần mềm tích hợp.
 *
 *  - Key dạng "brk_<43 ký tự ngẫu nhiên>" (256 bit), chỉ hiện 1 lần lúc tạo.
 *  - DB chỉ lưu SHA-256 của key (key ngẫu nhiên đủ dài nên không cần bcrypt).
 *  - Kết quả tra cứu được cache CACHE_TTL_MS → thu hồi key có hiệu lực trong tối đa 1 phút.
 *  - API_KEY trong .env (cơ chế cũ) vẫn được chấp nhận, tên client = "env".
 */

const KEY_PREFIX = 'brk_';
const CACHE_TTL_MS = 60_000;
const LAST_USED_UPDATE_MS = 5 * 60_000;

export interface AuthenticatedClient {
  id: number | null; // null = API_KEY trong .env
  name: string;
}

export function hashKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex');
}

function generateKey(): string {
  return KEY_PREFIX + crypto.randomBytes(32).toString('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// ---------------------------------------------------------------------------
// Xác thực (dùng trong middleware)
// ---------------------------------------------------------------------------

const keyCache = new Map<string, { client: AuthenticatedClient | null; expiresAt: number }>();
const lastUsedWritten = new Map<number, number>();
let enabledCache: { value: boolean; expiresAt: number } | null = null;

/** Bật xác thực khi có API_KEY trong .env HOẶC đã tạo ít nhất 1 client còn hiệu lực. */
export async function isAuthEnabled(): Promise<boolean> {
  if (config.API_KEY) return true;
  const now = Date.now();
  if (enabledCache && enabledCache.expiresAt > now) return enabledCache.value;
  const value = (await prisma.apiClient.count({ where: { active: true } })) > 0;
  enabledCache = { value, expiresAt: now + CACHE_TTL_MS };
  return value;
}

export async function authenticate(key: string): Promise<AuthenticatedClient | null> {
  if (config.API_KEY && safeEqual(key, config.API_KEY)) return { id: null, name: 'env' };
  if (!key.startsWith(KEY_PREFIX)) return null;

  const hash = hashKey(key);
  const now = Date.now();
  const cached = keyCache.get(hash);
  let client: AuthenticatedClient | null;
  if (cached && cached.expiresAt > now) {
    client = cached.client;
  } else {
    const row = await prisma.apiClient.findUnique({ where: { keyHash: hash } });
    client = row && row.active ? { id: row.id, name: row.name } : null;
    if (keyCache.size > 1000) keyCache.clear(); // chặn phình bộ nhớ khi bị dò key
    keyCache.set(hash, { client, expiresAt: now + CACHE_TTL_MS });
  }

  if (client?.id != null && now - (lastUsedWritten.get(client.id) ?? 0) > LAST_USED_UPDATE_MS) {
    lastUsedWritten.set(client.id, now);
    prisma.apiClient
      .update({ where: { id: client.id }, data: { lastUsedAt: new Date() } })
      .catch(() => {});
  }
  return client;
}

// ---------------------------------------------------------------------------
// Quản lý (dùng trong CLI scripts/api-client.ts)
// ---------------------------------------------------------------------------

export async function createClient(name: string): Promise<string> {
  const existing = await prisma.apiClient.findUnique({ where: { name } });
  if (existing?.active) {
    throw new Error(`Client "${name}" đã tồn tại. Dùng "rotate" để cấp key mới.`);
  }
  const key = generateKey();
  const data = {
    keyHash: hashKey(key),
    keyPrefix: key.slice(0, 10),
    active: true,
    revokedAt: null,
    lastUsedAt: null,
  };
  await prisma.apiClient.upsert({ where: { name }, create: { name, ...data }, update: data });
  return key;
}

/** Cấp key mới, key cũ mất hiệu lực ngay (tối đa 1 phút do cache). */
export async function rotateClient(name: string): Promise<string> {
  const existing = await prisma.apiClient.findUnique({ where: { name } });
  if (!existing) throw new Error(`Không có client "${name}".`);
  const key = generateKey();
  await prisma.apiClient.update({
    where: { name },
    data: { keyHash: hashKey(key), keyPrefix: key.slice(0, 10), active: true, revokedAt: null },
  });
  return key;
}

export async function revokeClient(name: string): Promise<void> {
  const existing = await prisma.apiClient.findUnique({ where: { name } });
  if (!existing) throw new Error(`Không có client "${name}".`);
  await prisma.apiClient.update({
    where: { name },
    data: { active: false, revokedAt: new Date() },
  });
}

export async function listClients() {
  return prisma.apiClient.findMany({
    orderBy: { createdAt: 'asc' },
    select: {
      name: true,
      keyPrefix: true,
      active: true,
      createdAt: true,
      lastUsedAt: true,
      revokedAt: true,
    },
  });
}
