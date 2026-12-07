import { Prisma } from '@prisma/client';
import { prisma } from '../db/prisma';
import { ParsedBatchReport } from '../types/batch.types';

/**
 * Prisma error code cho unique constraint violation.
 * Xảy ra khi 2 request song song cùng INSERT batch mới.
 */
const UNIQUE_CONSTRAINT_ERROR = 'P2002';
const MAX_RETRIES = 3;

/**
 * Upsert 1 batch report vào DB.
 * Có retry tự động khi gặp race condition (unique constraint) do parse song song.
 */
export async function upsertBatchReport(
  data: ParsedBatchReport,
  sourceFile: string
): Promise<void> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      await doUpsert(data, sourceFile);
      return;
    } catch (e: any) {
      const isUniqueConstraint = e?.code === UNIQUE_CONSTRAINT_ERROR;
      const isLastAttempt = attempt === MAX_RETRIES - 1;
      if (isUniqueConstraint && !isLastAttempt) {
        // Backoff nhẹ: 50ms, 150ms, 300ms — cho request đang thắng có time commit
        const delayMs = 50 * Math.pow(2, attempt);
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      throw e;
    }
  }
}

async function doUpsert(
  data: ParsedBatchReport,
  sourceFile: string
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    // File được đọc lại (parser nâng cấp) có thể cho kết quả khác lần trước, VD sửa ngày bị đảo
    // → giờ bắt đầu khác → khóa lần chạy khác. Xóa kết quả cũ của CHÍNH file này nếu không còn
    // khớp, để không sinh bản trùng (1 bản ngày sai + 1 bản ngày đúng).
    const stale = await tx.machineRun.findMany({
      where: {
        sourceFile,
        NOT: { machineId: data.machineId, batchNumber: data.batchNumber, startTime: data.startTime },
      },
      select: { id: true, batchNumber: true },
    });
    if (stale.length > 0) {
      await tx.machineRun.deleteMany({ where: { id: { in: stale.map((r) => r.id) } } });
    }

    // Đảm bảo batch tồn tại
    await tx.batch.upsert({
      where: { batchNumber: data.batchNumber },
      create: {
        batchNumber: data.batchNumber,
        productCode: data.productCode,
        productName: data.productName,
      },
      update: {
        ...(data.productCode ? { productCode: data.productCode } : {}),
        ...(data.productName ? { productName: data.productName } : {}),
      },
    });

    // Upsert machine run
    const existingRun = await tx.machineRun.findUnique({
      where: {
        machineId_batchNumber_startTime: {
          machineId: data.machineId,
          batchNumber: data.batchNumber,
          startTime: data.startTime,
        },
      },
    });

    // Cùng 1 lần chạy có thể được export nhiều lần (VD export khi đang chạy dở, rồi export lại
    // khi xong). Chỉ giữ bản đầy đủ hơn = bản có giờ kết thúc muộn hơn (hoặc bằng: export lại y hệt).
    // Bản cũ hơn đến sau (thứ tự đọc file không cố định) sẽ không ghi đè được.
    const runFields = {
      machineType: data.machineType,
      processType: data.processType,
      operator: data.operator,
      endTime: data.endTime,
      durationSeconds: data.durationSeconds,
      sourceFile,
      metadata: data.metadata as object | undefined,
    };

    let runId: number;
    let writeSteps = true;
    if (!existingRun) {
      runId = (
        await tx.machineRun.create({
          data: {
            batchNumber: data.batchNumber,
            machineId: data.machineId,
            startTime: data.startTime,
            ...runFields,
          },
        })
      ).id;
    } else {
      runId = existingRun.id;
      if (data.endTime.getTime() < existingRun.endTime.getTime()) {
        writeSteps = false; // bản cũ hơn → giữ bản đang có
      } else {
        await tx.machineRun.update({ where: { id: runId }, data: runFields });
      }
    }

    if (writeSteps && data.steps.length > 0) {
      await tx.step.deleteMany({ where: { machineRunId: runId } });
      await tx.step.createMany({
        data: data.steps.map((s) => ({
          machineRunId: runId,
          stepCounter: s.stepCounter,
          stepName: s.stepName,
          startTime: s.startTime,
          endTime: s.endTime,
          durationSeconds: s.durationSeconds,
          dataPoints: s.dataPoints,
          operators: s.operators ?? [],
        })),
      });
    }

    const touched = new Set([data.batchNumber, ...stale.map((r) => r.batchNumber)]);
    for (const batchNumber of touched) await refreshBatchTotals(tx, batchNumber);
  });
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/** Tính lại giờ đầu/cuối của batch từ các lần chạy. Batch không còn lần chạy nào → xóa. */
async function refreshBatchTotals(tx: Tx, batchNumber: string): Promise<void> {
  const runs = await tx.machineRun.findMany({
    where: { batchNumber },
    select: { startTime: true, endTime: true },
  });
  if (runs.length === 0) {
    await tx.batch.deleteMany({ where: { batchNumber } });
    return;
  }
  const overallStart = new Date(Math.min(...runs.map((r) => r.startTime.getTime())));
  const overallEnd = new Date(Math.max(...runs.map((r) => r.endTime.getTime())));
  await tx.batch.update({
    where: { batchNumber },
    data: {
      overallStartTime: overallStart,
      overallEndTime: overallEnd,
      totalDurationSeconds: Math.round((overallEnd.getTime() - overallStart.getTime()) / 1000),
    },
  });
}

/**
 * File trước đây đọc được nhưng giờ (parser mới) xác định KHÔNG phải batch report
 * → xóa dữ liệu đã lưu từ file đó.
 */
export async function removeRunsFromFile(sourceFile: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const runs = await tx.machineRun.findMany({
      where: { sourceFile },
      select: { id: true, batchNumber: true },
    });
    if (runs.length === 0) return;
    await tx.machineRun.deleteMany({ where: { id: { in: runs.map((r) => r.id) } } });
    for (const batchNumber of new Set(runs.map((r) => r.batchNumber))) {
      await refreshBatchTotals(tx, batchNumber);
    }
  });
}

export async function findBatchByNumber(batchNumber: string) {
  return prisma.batch.findUnique({
    where: { batchNumber },
    include: {
      machineRuns: {
        include: { steps: { orderBy: { stepCounter: 'asc' } } },
        orderBy: { startTime: 'asc' },
      },
    },
  });
}

/**
 * Danh sách batch có phân trang.
 *
 * Thứ tự luôn ổn định (có khóa phụ batchNumber) → không lặp / sót giữa các trang:
 *  - Có updatedSince (đồng bộ tăng dần): updatedAt tăng dần — batch sửa trong lúc đang
 *    phân trang sẽ dời xuống cuối, vẫn được lấy ở trang sau.
 *  - Không có: overallStartTime giảm dần (mới nhất trước), batch chưa có giờ xếp cuối.
 */
export async function listBatches(params: {
  from?: Date;
  to?: Date;
  updatedSince?: Date;
  productCode?: string;
  limit: number;
  offset: number;
}) {
  const { from, to, updatedSince, productCode, limit, offset } = params;

  const where: Prisma.BatchWhereInput = {};
  if (from || to) where.overallStartTime = { gte: from, lte: to };
  if (updatedSince) where.updatedAt = { gte: updatedSince };
  if (productCode) where.productCode = productCode;

  const orderBy: Prisma.BatchOrderByWithRelationInput[] = updatedSince
    ? [{ updatedAt: 'asc' }, { batchNumber: 'asc' }]
    : [{ overallStartTime: { sort: 'desc', nulls: 'last' } }, { batchNumber: 'asc' }];

  const [items, total] = await Promise.all([
    prisma.batch.findMany({
      where,
      include: { machineRuns: { select: { machineId: true, machineType: true } } },
      orderBy,
      take: limit,
      skip: offset,
    }),
    prisma.batch.count({ where }),
  ]);

  return { items, total };
}
