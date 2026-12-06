import { BatchReportParser } from './base.parser';
import { ParsedBatchReport, ParsedStep } from '../types/batch.types';
import { detectDateFormatStrict, parseVnDateTime, DateFormat } from '../utils/date.util';

/**
 * Parser cho máy ép vỉ BMAX.
 *
 * Máy xuất 4 loại report cho mỗi batch, tất cả được copy lên NAS:
 *   - BATCH REPORT              (bộ đếm vỉ + bảng nhiệt độ — số bị dính nhau, không tách chắc chắn được)
 *   - ALARM REPORT              (đã nằm trong batch audit)
 *   - AUDIT TRAIL REPORT        (nhật ký chung của máy, KHÔNG có số batch)
 *   - BATCH AUDIT TRAIL REPORT  ← CHỈ parse loại này
 * Ba loại còn lại không khớp canParse → sync đánh dấu "ignored", không lưu DB.
 *
 * Step = 1 lần chạy máy (từ lúc bật / bắt đầu batch đến lúc tắt / kết thúc batch).
 * Lần bật ngắn (< 5 phút, VD homing lỗi, dừng khẩn cấp) rồi bật lại ngay
 * được gộp vào lần chạy kế tiếp để không sinh step vụn.
 */

interface BmaxEvent {
  time: Date;
  text: string;
  user?: string;
}

interface Session {
  start: Date;
  end: Date;
}

const STAMP_LINE_RE = /^(\d{1,2}\/\d{1,2}\/\d{4}\s+\d{1,2}:\d{2}:\d{2})\s*(.*)$/;
const HEADER_DATE_LINE_RE = /^\d{1,2}\.\d{1,2}\.\d{4}\s+\d{1,2}:\d{2}:\d{2}$/;
const TABLE_HEADER_RE = /^Event Occurance/;
const PAGE_END_RE = /^(BATCH AUDIT TRAIL REPORT|\d+\s+OF\s+\d+)$/;

const BATCH_FLAG_RE = /Batch Start\/Stop.*Old:\s*\((\d)\)\s*New:\s*\((\d)\)/;
const SYSTEM_STARTED_RE = /System was started/;
const SYSTEM_STOPPED_RE = /System was stopped/;

const SYSTEM_USER = 'SYSTEM';
const SHORT_SESSION_MS = 5 * 60 * 1000;
const RESTART_GAP_MS = 15 * 60 * 1000;

export class BmaxParser implements BatchReportParser {
  readonly machineType = 'Blister BMAX';

  canParse(pdfText: string): boolean {
    return /BATCH AUDIT TRAIL REPORT/.test(pdfText) && /Machine Model:\s*BMAX/i.test(pdfText);
  }

  parse(pdfText: string): ParsedBatchReport {
    const lines = pdfText.split('\n').map((l) => l.trim());

    const rawBatch = valueAfter(lines, 'Batch Number');
    if (!rawBatch) throw new Error('BMAX parser: cannot find Batch Number');
    // Giống máy ép vỉ CP-250: hậu tố A/B là quy ước nội bộ → bỏ để JOIN với các máy khác
    const batchNumber = rawBatch.replace(/[AB]$/i, '');

    const model = pdfText.match(/Machine Model:\s*(\S+)/i)?.[1] ?? 'BMAX';
    const machineId = valueAfter(lines, 'Machine ID') ?? model;
    const productName = valueAfter(lines, 'Product Name');
    const customerName = valueAfter(lines, 'Customer Name');
    const recipeName = valueAfter(lines, 'Recipe Name');
    const batchSize = pdfText.match(/Batch Size\s*:?\s*(\d+)/)?.[1];

    const events = this.extractEvents(lines);
    if (events.length === 0) throw new Error('BMAX parser: no audit events found');

    // Header: giờ bắt đầu / kết thúc batch (dd.mm.yyyy). Thiếu → lấy từ sự kiện.
    const headerDates = lines.filter((l) => HEADER_DATE_LINE_RE.test(l));
    const startTime = headerDates[0] ? parseVnDateTime(headerDates[0], 'dd/mm') : events[0].time;
    const endTime = headerDates[1]
      ? parseVnDateTime(headerDates[1], 'dd/mm')
      : events[events.length - 1].time;

    const startEvent = events.find((e) => isBatchFlag(e.text, '0', '1') && isPerson(e.user));
    const stopEvent = [...events].reverse().find((e) => isBatchFlag(e.text, '1', '0'));
    const operator = startEvent?.user ?? firstPerson(events);
    const batchEndUser = isPerson(stopEvent?.user) ? stopEvent!.user : undefined;

    const sessions = mergeShortSessions(this.buildSessions(events, startTime, endTime));
    const steps = this.buildSteps(sessions, events, operator);

    return {
      batchNumber,
      productName,
      machineId,
      machineType: `Blister ${model.toUpperCase()}`,
      processType: 'Blister Packaging',
      operator,
      startTime,
      endTime,
      durationSeconds: seconds(startTime, endTime),
      steps,
      metadata: {
        rawBatchNumber: rawBatch,
        blisterSide: /[AB]$/i.test(rawBatch) ? rawBatch.slice(-1).toUpperCase() : null,
        customerName,
        recipeName,
        batchSize: batchSize ? parseInt(batchSize, 10) : undefined,
        batchEndUser,
      },
    };
  }

  /**
   * Đọc các dòng trong bảng sự kiện (từ tiêu đề "Event Occurance" đến cuối trang).
   * Dòng không có mốc giờ = phần bị xuống dòng hoặc sự kiện cùng mốc giờ → gắn mốc giờ trước đó.
   */
  private extractEvents(lines: string[]): BmaxEvent[] {
    const stamps = lines.map((l) => l.match(STAMP_LINE_RE)?.[1]).filter((s): s is string => !!s);
    const format: DateFormat = detectDateFormatStrict(stamps.join('\n')) ?? 'dd/mm';

    const events: BmaxEvent[] = [];
    let inTable = false;
    let currentTime: Date | null = null;
    for (const line of lines) {
      if (TABLE_HEADER_RE.test(line)) {
        inTable = true;
        continue;
      }
      if (!inTable) continue;
      if (PAGE_END_RE.test(line)) {
        inTable = false;
        continue;
      }
      if (!line) continue;

      const m = line.match(STAMP_LINE_RE);
      let text = line;
      if (m) {
        currentTime = parseVnDateTime(m[1], format);
        text = m[2];
      }
      if (!currentTime) continue;
      events.push({ time: currentTime, text, user: extractUser(text) });
    }
    return events.sort((a, b) => a.time.getTime() - b.time.getTime());
  }

  /** Lần chạy = từ "System was started"/bắt đầu batch đến "System was stopped"/kết thúc batch. */
  private buildSessions(events: BmaxEvent[], runStart: Date, runEnd: Date): Session[] {
    const sessions: Session[] = [];
    let openAt: Date | null = null;
    for (const e of events) {
      const opens = SYSTEM_STARTED_RE.test(e.text) || isBatchFlag(e.text, '0', '1');
      const closes = SYSTEM_STOPPED_RE.test(e.text) || isBatchFlag(e.text, '1', '0');
      if (opens && !openAt) openAt = e.time;
      else if (closes && openAt) {
        sessions.push({ start: openAt, end: e.time });
        openAt = null;
      }
    }
    if (openAt) sessions.push({ start: openAt, end: runEnd });

    return sessions
      .map((s) => ({
        start: new Date(Math.max(s.start.getTime(), runStart.getTime())),
        end: new Date(Math.min(s.end.getTime(), runEnd.getTime())),
      }))
      .filter((s) => s.end.getTime() > s.start.getTime());
  }

  private buildSteps(sessions: Session[], events: BmaxEvent[], batchStartUser?: string): ParsedStep[] {
    let lastUser = batchStartUser;
    return sessions.map((s, i) => {
      const inside = events.filter(
        (e) => e.time.getTime() >= s.start.getTime() && e.time.getTime() <= s.end.getTime()
      );
      let operators = uniqueInOrder(inside.map((e) => e.user).filter(isPerson));
      if (operators.length === 0 && lastUser) operators = [lastUser];
      if (operators.length > 0) lastUser = operators[operators.length - 1];

      return {
        stepCounter: i + 1,
        stepName: `Run ${i + 1}`,
        startTime: s.start,
        endTime: s.end,
        durationSeconds: seconds(s.start, s.end),
        dataPoints: new Set(inside.map((e) => e.time.getTime())).size,
        operators,
      };
    });
  }
}

/** Gộp lần bật máy ngắn (lỗi homing, dừng khẩn cấp...) vào lần chạy ngay sau đó. */
function mergeShortSessions(sessions: Session[]): Session[] {
  const result: Session[] = [];
  let pendingStart: Date | null = null;
  sessions.forEach((s, i) => {
    const start = pendingStart ?? s.start;
    const next = sessions[i + 1];
    const isShort = s.end.getTime() - s.start.getTime() < SHORT_SESSION_MS;
    if (isShort && next && next.start.getTime() - s.end.getTime() <= RESTART_GAP_MS) {
      pendingStart = start;
      return;
    }
    result.push({ start, end: s.end });
    pendingStart = null;
  });
  return result;
}

/** Dòng ngay sau nhãn, bỏ qua dòng chỉ có dấu ":" */
function valueAfter(lines: string[], label: string): string | undefined {
  const i = lines.indexOf(label);
  if (i < 0) return undefined;
  return lines.slice(i + 1).find((l) => l && l !== ':');
}

/** Tên người dính ở cuối dòng: "...New: (1)le hoa", "...logged inle hoa", "Signature - le hoa" */
function extractUser(text: string): string | undefined {
  if (/Invalid password!/.test(text)) return undefined; // đăng nhập sai, không phải thao tác
  const sig = text.match(/Signature\s*-\s*(.+)$/);
  if (sig) return sig[1].trim();
  const afterAction = text.match(/(?:logged in|logged out|was started|was stopped)\s*(.+)$/);
  if (afterAction) return afterAction[1].trim();
  const afterParen = text.match(/\)\s*([^()]+?)\s*$/);
  return afterParen ? afterParen[1] : undefined;
}

function isBatchFlag(text: string, from: string, to: string): boolean {
  const m = text.match(BATCH_FLAG_RE);
  return !!m && m[1] === from && m[2] === to;
}

function isPerson(user: string | undefined): user is string {
  return !!user && user !== SYSTEM_USER;
}

function firstPerson(events: BmaxEvent[]): string | undefined {
  return events.map((e) => e.user).find(isPerson);
}

function uniqueInOrder(items: string[]): string[] {
  return [...new Set(items)];
}

function seconds(start: Date, end: Date): number {
  return Math.round((end.getTime() - start.getTime()) / 1000);
}
