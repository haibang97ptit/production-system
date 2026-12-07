import fs from 'fs/promises';
import path from 'path';
import pdfParse from 'pdf-parse';
import { BatchReportParser } from './base.parser';
import { GeaBatchReportParser } from './gea.parser';
import { FetteParser } from './fette.parser';
import { BlisterCP250Parser } from './blister.parser';
import { BmaxParser } from './bmax.parser';
import { ParsedBatchReport } from '../types/batch.types';
import { logger } from '../utils/logger';

/**
 * Error đặc biệt khi file không phải batch report (VD: parameter list, hardcopy).
 * Sync service catch riêng, đánh dấu status='ignored' thay vì 'error'.
 */
export class NotABatchReportError extends Error {
  constructor(fileName: string) {
    super(`Not a batch report: ${fileName}`);
    this.name = 'NotABatchReportError';
  }
}

/**
 * Phiên bản logic đọc report. TĂNG số này mỗi khi sửa parser làm thay đổi kết quả của file
 * đã đọc (sửa ngày, thêm step, thêm máy mới...). Khi khởi động, mọi file đã đọc bằng phiên
 * bản cũ sẽ được tự động đọc lại và ghi đè kết quả cũ → không cần xóa database.
 *
 *  1: (dữ liệu cũ = 0) GEA: đọc ngày theo tên file, ngày sự kiện tách riêng, step từ sự kiện
 *     chuyển công đoạn, step cuối thiếu tổng kết, report in lại, lần chạy không có dữ liệu.
 *     Thêm máy BMAX.
 *  2: Báo cáo vệ sinh (CWIP / WIP) lưu thành batch "CWIP-<ngày>" để không trùng lô sản xuất;
 *     mẻ con "260124-sub01" gộp về lô "260124".
 */
export const PARSER_VERSION = 2;

/**
 * Danh sách parser đã cài đặt.
 * Máy GEA cùng format (CMi 400, CMi 1200, HSG PRO 200, GFB PRO 30, ...) dùng
 * chung GeaBatchReportParser — thêm máy GEA mới KHÔNG cần sửa code.
 * Máy vendor khác cần parser riêng.
 */
const parsers: BatchReportParser[] = [
  new GeaBatchReportParser(),
  new FetteParser(),
  new BlisterCP250Parser(),
  new BmaxParser(),
];

/**
 * Đọc file PDF từ đĩa và trả về ParsedBatchReport.
 * Auto-detect loại máy dựa vào nội dung file.
 * Nếu không parser nào nhận diện → throw NotABatchReportError.
 */
export async function parsePdfFile(filePath: string): Promise<ParsedBatchReport> {
  const buffer = await fs.readFile(filePath);
  const pdfData = await pdfParse(buffer);
  const text = pdfData.text;

  const parser = parsers.find((p) => p.canParse(text));
  if (!parser) {
    throw new NotABatchReportError(filePath);
  }

  logger.debug(`Using ${parser.machineType} parser for ${filePath}`);
  return parser.parse(text, path.basename(filePath));
}

export { parsers };
