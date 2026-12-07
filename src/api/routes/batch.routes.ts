import { Router } from 'express';
import { getBatch, getBatches } from '../controllers/batch.controller';

const router = Router();

/**
 * @openapi
 * /api/batches:
 *   get:
 *     tags: [Batches]
 *     summary: Danh sách batch (có phân trang)
 *     description: |
 *       Sắp xếp mới nhất trước (overallStartTime giảm dần, batch chưa có giờ xếp cuối).
 *       Khi có `updatedSince`: sắp theo updatedAt tăng dần — dùng để đồng bộ tăng dần:
 *       lưu updatedAt lớn nhất đã nhận, lần sau gọi lại với updatedSince = giá trị đó
 *       (bao gồm cả mốc đó → có thể nhận lại vài batch, dùng batchNumber để khử trùng).
 *     parameters:
 *       - in: query
 *         name: from
 *         schema: { type: string, format: date-time }
 *         description: "overallStartTime >= from. ISO 8601, VD: 2026-08-01T00:00:00Z"
 *       - in: query
 *         name: to
 *         schema: { type: string, format: date-time }
 *         description: "overallStartTime <= to"
 *       - in: query
 *         name: updatedSince
 *         schema: { type: string, format: date-time }
 *         description: "Chỉ lấy batch tạo mới / thay đổi từ thời điểm này (updatedAt >= updatedSince)"
 *       - in: query
 *         name: productCode
 *         schema: { type: string }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 50, minimum: 1, maximum: 200 }
 *       - in: query
 *         name: offset
 *         schema: { type: integer, default: 0, minimum: 0 }
 *     responses:
 *       200:
 *         description: Một trang batch
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: array
 *                   items: { type: object }
 *                 pagination:
 *                   type: object
 *                   properties:
 *                     total: { type: integer, example: 1175 }
 *                     limit: { type: integer, example: 50 }
 *                     offset: { type: integer, example: 0 }
 *                     hasMore: { type: boolean, example: true }
 *                     nextOffset: { type: integer, nullable: true, example: 50 }
 *       400:
 *         description: Tham số không hợp lệ (error.details liệt kê từng tham số sai)
 *       401:
 *         description: Thiếu hoặc sai API key
 */
router.get('/', getBatches);

/**
 * @openapi
 * /api/batches/{batchNumber}:
 *   get:
 *     tags: [Batches]
 *     summary: Chi tiết 1 batch, gồm toàn bộ machine runs và steps
 *     parameters:
 *       - in: path
 *         name: batchNumber
 *         required: true
 *         schema: { type: string }
 *         example: EN2603501
 *     responses:
 *       200:
 *         description: Chi tiết batch
 *       404:
 *         description: Không tìm thấy batch
 */
router.get('/:batchNumber', getBatch);

export default router;
