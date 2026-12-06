import { ParsedBatchReport } from '../types/batch.types';

/**
 * Mọi parser cụ thể (CMi 400, Fette, v.v.) đều implement interface này.
 * Nhờ vậy hệ thống có thể auto-detect và gọi parser phù hợp mà không
 * cần biết chi tiết bên trong.
 */
export interface BatchReportParser {
  /** Tên định danh loại máy (dùng cho log/debug) */
  readonly machineType: string;

  /**
   * Xem text đã trích xuất từ PDF có đúng định dạng của máy này không.
   * Trả true nếu parser này có thể xử lý.
   */
  canParse(pdfText: string): boolean;

  /**
   * Trích xuất dữ liệu batch từ text.
   * fileName (tên file, không kèm thư mục) chỉ dùng làm thông tin phụ, VD máy GEA đặt tên file
   * kèm giờ bắt đầu "..._2025-04-11 130234.pdf" → giúp xác định định dạng ngày.
   */
  parse(pdfText: string, fileName?: string): ParsedBatchReport;
}
