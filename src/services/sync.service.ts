import fs from 'fs/promises';
import path from 'path';
import { config } from '../config';
import { logger } from '../utils/logger';
import { prisma } from '../db/prisma';
import { parsePdfFile, NotABatchReportError, PARSER_VERSION } from '../parsers';
import { upsertBatchReport, removeRunsFromFile } from '../repositories/batch.repository';

interface SyncStats {
  scanned: number;
  parsed: number;
  skipped: number;
  ignored: number;
  pending: number;
  errors: number;
  durationMs: number;
}

let lastSyncStats: SyncStats | null = null;
let lastSyncAt: Date | null = null;

export function getLastSyncInfo(): {
  stats: SyncStats | null;
  at: Date | null;
} {
  return { stats: lastSyncStats, at: lastSyncAt };
}

/**
 * Quét toàn bộ file .pdf trong REPORT_ROOT_DIR (đệ quy), parse SONG SONG
 * theo batch size = SYNC_CONCURRENCY, ghi vào DB.
 *
 * Kết quả xử lý mỗi file:
 *  - parsed: parse thành công, lưu DB
 *  - skipped: đã xử lý trước (thành công / bỏ qua / lỗi), size không đổi, cùng PARSER_VERSION
 *  - ignored: không phải batch report → đánh dấu, không xử lý lại
 *  - pending: file vừa thay đổi (có thể đang copy dở) → để lượt sau
 *  - error: parse thất bại thật sự → không thử lại cho đến khi file đổi hoặc parser được nâng cấp
 *
 * Nâng PARSER_VERSION → mọi file (kể cả ignored / error) được xử lý lại 1 lần.
 *
 * Khóa của file = đường dẫn tương đối so với REPORT_ROOT_DIR (VD "CMI400-01/abc.pdf"),
 * để 2 máy sinh file trùng tên trong 2 thư mục con khác nhau không bị lẫn.
 * File nằm ngay thư mục gốc có khóa = tên file, trùng dữ liệu cũ → không parse lại.
 */
export async function syncReports(): Promise<SyncStats> {
  const startedAt = Date.now();
  const stats: SyncStats = {
    scanned: 0,
    parsed: 0,
    skipped: 0,
    ignored: 0,
    pending: 0,
    errors: 0,
    durationMs: 0,
  };

  logger.info(`Starting sync from ${config.REPORT_ROOT_DIR}`);

  let pdfFiles: string[];
  try {
    pdfFiles = await findPdfFiles(config.REPORT_ROOT_DIR);
  } catch (e) {
    logger.error(`Cannot read report directory: ${(e as Error).message}`);
    stats.durationMs = Date.now() - startedAt;
    lastSyncStats = stats;
    lastSyncAt = new Date();
    return stats;
  }

  stats.scanned = pdfFiles.length;
  logger.info(
    `Found ${pdfFiles.length} PDF file(s), processing ${config.SYNC_CONCURRENCY} in parallel`
  );

  // File đã xử lý bằng đúng phiên bản parser hiện tại → skip (nếu size không đổi)
  const alreadyProcessed = new Map<string, { size: number; status: string }>(
    (
      await prisma.parsedFile.findMany({
        where: { parserVersion: PARSER_VERSION },
        select: { fileName: true, fileSize: true, status: true },
      })
    ).map((p) => [p.fileName, { size: p.fileSize, status: p.status }])
  );

  // Chia files thành các batch để parse song song
  const concurrency = config.SYNC_CONCURRENCY;
  for (let i = 0; i < pdfFiles.length; i += concurrency) {
    const batch = pdfFiles.slice(i, i + concurrency);
    await Promise.all(batch.map((f) => processFile(f, alreadyProcessed, stats)));
  }

  stats.durationMs = Date.now() - startedAt;
  lastSyncStats = stats;
  lastSyncAt = new Date();
  logger.info(
    `Sync done: scanned=${stats.scanned} parsed=${stats.parsed} skipped=${stats.skipped} ignored=${stats.ignored} pending=${stats.pending} errors=${stats.errors} (${stats.durationMs}ms)`
  );
  return stats;
}

async function processFile(
  filePath: string,
  alreadyProcessed: Map<string, { size: number; status: string }>,
  stats: SyncStats
): Promise<void> {
  const fileName = toFileKey(filePath);
  try {
    const stat = await fs.stat(filePath);
    const prev = alreadyProcessed.get(fileName);

    if (prev !== undefined && prev.size === stat.size) {
      stats.skipped++;
      return;
    }

    // Robocopy tạo file đích và ghi dữ liệu trước, cuối cùng mới set lại giờ gốc.
    // mtime quá mới = có thể đang copy dở → bỏ qua, lượt sync sau sẽ xử lý.
    if (Date.now() - stat.mtimeMs < config.FILE_MIN_AGE_SECONDS * 1000) {
      stats.pending++;
      return;
    }

    const parsed = await parsePdfFile(filePath);
    try {
      await upsertBatchReport(parsed, fileName);
    } catch (dbError) {
      // Lỗi ghi DB (mất kết nối, tranh chấp...) không phải lỗi của file → lượt sau thử lại
      throw Object.assign(dbError as Error, { retryable: true });
    }

    await prisma.parsedFile.upsert({
      where: { fileName },
      create: { fileName, fileSize: stat.size, status: 'success', parserVersion: PARSER_VERSION },
      update: {
        fileSize: stat.size,
        status: 'success',
        errorMsg: null,
        parserVersion: PARSER_VERSION,
        parsedAt: new Date(),
      },
    });

    stats.parsed++;
    logger.info(
      `Parsed ${fileName} → batch=${parsed.batchNumber}, machine=${parsed.machineId} (${parsed.machineType})`
    );
  } catch (e) {
    const err = e as Error;
    const stat = await fs.stat(filePath).catch(() => null);

    if (err instanceof NotABatchReportError) {
      stats.ignored++;
      logger.debug(`Ignored non-batch-report file: ${fileName}`);
      try {
        await removeRunsFromFile(fileName);
        await prisma.parsedFile.upsert({
          where: { fileName },
          create: { fileName, fileSize: stat?.size ?? 0, status: 'ignored', parserVersion: PARSER_VERSION },
          update: {
            fileSize: stat?.size ?? 0,
            status: 'ignored',
            errorMsg: null,
            parserVersion: PARSER_VERSION,
            parsedAt: new Date(),
          },
        });
      } catch {}
      return;
    }

    stats.errors++;
    logger.error(`Failed to parse ${fileName}: ${err.message}`);
    // Lỗi đọc file: ghi phiên bản hiện tại → không thử lại cho đến khi file đổi / parser nâng cấp.
    // Lỗi ghi DB: phiên bản 0 → lượt sync sau thử lại.
    const parserVersion = (err as { retryable?: boolean }).retryable ? 0 : PARSER_VERSION;
    try {
      await prisma.parsedFile.upsert({
        where: { fileName },
        create: {
          fileName,
          fileSize: stat?.size ?? 0,
          status: 'error',
          errorMsg: err.message,
          parserVersion,
        },
        update: {
          fileSize: stat?.size ?? 0,
          status: 'error',
          errorMsg: err.message,
          parserVersion,
          parsedAt: new Date(),
        },
      });
    } catch {}
  }
}

function toFileKey(filePath: string): string {
  return path.relative(config.REPORT_ROOT_DIR, filePath).split(path.sep).join('/');
}

async function findPdfFiles(dir: string): Promise<string[]> {
  const result: string[] = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = await findPdfFiles(full);
      result.push(...nested);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.pdf')) {
      result.push(full);
    }
  }
  return result;
}
