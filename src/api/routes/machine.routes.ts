import { Router } from 'express';
import { getMachines } from '../controllers/machine.controller';

const router = Router();

/**
 * @openapi
 * /api/machines:
 *   get:
 *     tags: [Machines]
 *     summary: Danh sách tất cả máy đã ghi nhận
 *     responses:
 *       200:
 *         description: Danh sách máy với tổng số run và thời gian first/last seen
 */
router.get('/', getMachines);

// /api/machines/{machineId}/summary: TẠM ẨN (chưa phân trang, response quá lớn).
// Code vẫn còn ở controllers/machine.controller.ts → getMachineSummaryHandler; bật lại bằng:
// router.get('/:machineId/summary', getMachineSummaryHandler);

export default router;
