import { Request, Response, NextFunction } from 'express';
import { findBatchByNumber, listBatches } from '../../repositories/batch.repository';
import { computeRunEnergy, sumEnergyKwh } from '../../services/energy.service';
import { z } from 'zod';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export async function getBatch(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const { batchNumber } = req.params as { batchNumber: string };
    const batch = await findBatchByNumber(batchNumber);
    if (!batch) {
      res.status(404).json({ error: { message: `Batch ${batchNumber} not found` } });
      return;
    }
    const machineRuns = batch.machineRuns.map((run) => ({ ...run, energy: computeRunEnergy(run) }));
    res.json({
      ...batch,
      totalEnergyKwh: sumEnergyKwh(machineRuns.map((r) => r.energy)),
      machineRuns,
    });
  } catch (e) {
    next(e);
  }
}

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/, 'ISO 8601 date/time')
  .transform((s) => new Date(s))
  .refine((d) => !isNaN(d.getTime()), 'invalid date');

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  offset: z.coerce.number().int().min(0).default(0),
  from: isoDate.optional(),
  to: isoDate.optional(),
  updatedSince: isoDate.optional(),
  productCode: z.string().trim().min(1).optional(),
});

export async function getBatches(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const parsed = listQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({
      error: {
        message: 'Invalid query parameters',
        details: parsed.error.issues.map((i) => ({ param: i.path.join('.'), message: i.message })),
      },
    });
    return;
  }
  try {
    const q = parsed.data;
    const { items, total } = await listBatches(q);
    const nextOffset = q.offset + items.length;
    res.json({
      data: items,
      pagination: {
        total,
        limit: q.limit,
        offset: q.offset,
        hasMore: nextOffset < total,
        nextOffset: nextOffset < total ? nextOffset : null,
      },
    });
  } catch (e) {
    next(e);
  }
}
