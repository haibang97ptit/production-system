import { BatchReportParser } from './base.parser';
import { ParsedBatchReport, ParsedStep } from '../types/batch.types';
import {
  parseVnDateTime,
  durationToSeconds,
  detectDateFormatStrict,
  DateFormat,
} from '../utils/date.util';

/** 1 sự kiện trong mục "Alarms & Events" */
interface GeaEvent {
  description: string;
  type: string;
  stamp: string; // chuỗi ngày giờ gốc, VD "11/12/2026  15:52:23"
  user?: string; // người thực hiện, lấy từ đuôi "- by Dang Phat Vinh"
}

const EVENT_STAMP_LINE_RE = /^\s*(\d{1,2}[-./]\d{1,2}[-./]\d{4}\s+\d{1,2}:\d{2}:\d{2})\s*$/;
// Các loại sự kiện trong mục Alarms & Events
const EVENT_TYPES = 'Value changed|Process|Alarm Incoming|Alarm Outgoing|Incoming Conf\\.|Outgoing Conf\\.|Login|Logout';
const EVENT_TYPE_LINE_RE = new RegExp(`^(?:${EVENT_TYPES})$`);
const GLUED_EVENT_TYPE_RE = new RegExp(`^([\\s\\S]*?)(${EVENT_TYPES})\\s*$`);
// Dòng dữ liệu của step: mốc giờ đứng 1 mình, 1 dấu cách (dòng tổng kết dùng 2 dấu cách)
const SAMPLE_STAMP_LINE_RE = /^(\d{1,2}[-./]\d{1,2}[-./]\d{4} \d{1,2}:\d{2}:\d{2})$/gm;
const PRINT_DATE_RE =/Print Date\/Time:\s*\n\s*(\d{1,2}[-./]\d{1,2}[-./]\d{4}\s+\d{1,2}:\d{2}:\d{2})/g;
// "Recipe started in operation 3 (Soaking HSG)", "Change of a operation to operation 4 (Washing HSG)",
// "Manual change of a operation to operation 2 (NGAM)"
const OPERATION_EVENT_RE =
  /(?:Recipe (started|stopped) in|(?:Manual )?change of a operation to) operation (\d+) \(([^)]+)\)/i;

/** Tên file GEA kèm giờ bắt đầu: "CN018150_WIP_110425-01_2025-04-11 130234.pdf" */
function startTimeFromFileName(fileName: string | undefined): Date | null {
  const m = fileName?.match(/_(\d{4})-(\d{2})-(\d{2}) (\d{2})(\d{2})(\d{2})\.pdf$/i);
  if (!m) return null;
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`);
  return isNaN(d.getTime()) ? null : d;
}

/**
 * Phân loại số batch trong report GEA:
 *
 *  - Báo cáo VỆ SINH (tên file có "_CWIP_" (máy bao phim) hoặc "_WIP_" (máy sấy GFB),
 *    hoặc processType chứa "Cleaning"): số batch là NGÀY vệ sinh dạng ddmmyy, VD "260124" =
 *    26/01/2024 — KHÔNG phải lô sản xuất. Lưu thành "CWIP-<số gốc>" để không bao giờ trùng
 *    với lô sản xuất cùng số.
 *  - Báo cáo SẢN XUẤT: số lô = năm + số thứ tự, VD "260124" = năm 2026, lô 0124. Lô chạy
 *    chia nhiều mẻ ("260124-sub01", "260124-sizing-sub01", "260124-01"...) được gộp về lô
 *    "260124"; phần đuôi giữ trong metadata.subLot.
 *
 * Số gốc luôn giữ trong metadata.rawBatchNumber khi khác số lưu.
 */
export function classifyBatchNumber(
  raw: string,
  fileName: string | undefined,
  processType: string | undefined
): { batchNumber: string; metadata: Record<string, unknown> } {
  const isCleaning =
    /_C?WIP_/i.test(fileName ?? '') || /cleaning/i.test(processType ?? '');
  if (isCleaning) {
    return { batchNumber: `CWIP-${raw}`, metadata: { cleaning: true, rawBatchNumber: raw } };
  }

  const m = raw.match(/^(\d{6})-+(.*?)-*$/);
  if (m) {
    const metadata: Record<string, unknown> = { rawBatchNumber: raw };
    if (m[2]) metadata.subLot = m[2];
    return { batchNumber: m[1], metadata };
  }
  return { batchNumber: raw, metadata: {} };
}

function tryParseTime(stamp: string, fmt: DateFormat): number | null {
  try {
    return parseVnDateTime(stamp, fmt).getTime();
  } catch {
    return null;
  }
}

/**
 * Giờ của 1 sự kiện: mốc tự nói rõ định dạng (ngày hoặc tháng > 12) thì theo mốc đó,
 * không thì theo định dạng chung của file. Alarm cũ có thể theo định dạng khác phần còn lại.
 */
function parseEventTime(stamp: string, fileFormat: DateFormat): number | null {
  return tryParseTime(stamp, detectDateFormatStrict(stamp) ?? fileFormat);
}

/**
 * Parser GENERIC cho tất cả máy vendor GEA (dùng chung format báo cáo).
 * Hỗ trợ: CMi 400, CMi 1200, HSG PRO 200/600, GFB PRO 30/60, GCSi 350, và mọi máy khác cùng format.
 *
 * Không hardcode model — tự động extract machineType/processType/dateFormat từ file.
 * Thêm máy GEA mới cùng format = KHÔNG phải sửa code.
 *
 * LƯU Ý ngày tháng: trong CÙNG 1 file, phần header/recipe và phần giờ step/sự kiện có thể
 * dùng 2 định dạng khác nhau (VD GFB PRO 60: header "12/11/2026" = ngày/tháng, step
 * "11/12/2026" = tháng/ngày). → Định dạng của giờ step/sự kiện được xác định riêng.
 *
 * Người thực hiện từng step: lấy từ các sự kiện "... - by <tên>" trong Alarms & Events,
 * gán vào step theo thời gian.
 */
export class GeaBatchReportParser implements BatchReportParser {
  readonly machineType = 'GEA (generic)';

  private readonly DATE_PATTERN =
    '\\d{1,2}[-./]\\d{1,2}[-./]\\d{4}\\s+\\d{1,2}:\\d{2}:\\d{2}';

  private timingRegex(): RegExp {
    return new RegExp(
      // Report in lại (VD GFB PRO 30 "230039 fatalmed 60.pdf") dồn 3 giá trị và 3 nhãn lên 1 dòng:
      //   "07/03/2023  08:51:0407/03/2023  10:17:24 1:26:20\n Step Start Time: Step End Time: Step Duration:"
      `(${this.DATE_PATTERN})\\n?(${this.DATE_PATTERN})\\s*(\\d+:\\d{2}:\\d{2}|N/A)\\n\\s*Step Start Time:\\s*Step End Time:\\s*Step Duration:`,
      'g'
    );
  }

  canParse(pdfText: string): boolean {
    return (
      /General Batch Information/i.test(pdfText) &&
      /Batch Number:/i.test(pdfText) &&
      /Recipe Report/i.test(pdfText) &&
      // Có bảng step (Process Variables), hoặc không có nhưng còn sự kiện chuyển công đoạn
      (/Step Counter:/i.test(pdfText) || OPERATION_EVENT_RE.test(pdfText))
    );
  }

  parse(pdfText: string, fileName?: string): ParsedBatchReport {
    const general = this.parseGeneralInfo(pdfText);
    const events = this.extractEvents(pdfText);
    const stepStamps = [...pdfText.matchAll(this.timingRegex())].flatMap((m) => [m[1], m[2]]);
    // Định dạng chỉ suy từ giờ step (hoặc sự kiện chuyển công đoạn nếu không có bảng step):
    // alarm cũ trong cùng file có thể theo định dạng khác (VD step "10/01/2026" = tháng/ngày
    // nhưng alarm tối hôm trước "30/09/2026" = ngày/tháng).
    const primaryStamps =
      stepStamps.length > 0
        ? stepStamps
        : events.filter((e) => OPERATION_EVENT_RE.test(e.description)).map((e) => e.stamp);
    const stampFormat = this.detectStampFormat(
      pdfText,
      primaryStamps,
      [...stepStamps, ...events.map((e) => e.stamp)],
      general,
      startTimeFromFileName(fileName)
    );

    // Một số report (VD GFB PRO 60 vệ sinh WIP) xuất không kèm Process Variables, hoặc có mục đó
    // nhưng ghi "No Data Found!" → không có bảng step. Khi đó dựng step từ sự kiện chuyển công
    // đoạn trong Alarms & Events.
    let steps = /Step Counter:/i.test(pdfText) ? this.parseSteps(pdfText, stampFormat) : [];
    if (steps.length === 0) steps = this.stepsFromOperationEvents(events, stampFormat);
    this.assignStepOperators(steps, events, stampFormat, general.operator);

    const metadata: Record<string, unknown> = {};
    if (general.batchEndUser) metadata.batchEndUser = general.batchEndUser;

    let startTime: Date;
    let endTime: Date;
    if (steps.length > 0) {
      startTime = steps[0].startTime;
      endTime = steps[steps.length - 1].endTime;
    } else {
      // Không có dữ liệu step nào → vẫn lưu lần chạy theo giờ trên header (batch vẫn đi qua máy)
      [startTime, endTime] = this.headerWindow(pdfText, general, startTimeFromFileName(fileName));
      metadata.noProcessData = true;
    }

    const batch = classifyBatchNumber(general.batchNumber, fileName, general.processType);
    Object.assign(metadata, batch.metadata);

    return {
      batchNumber: batch.batchNumber,
      productCode: general.productCode,
      productName: general.productName,
      machineId: general.machineId,
      machineType: general.machineType,
      processType: general.processType,
      operator: general.operator,
      startTime,
      endTime,
      durationSeconds: Math.round((endTime.getTime() - startTime.getTime()) / 1000),
      steps,
      metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    };
  }

  /**
   * Giờ bắt đầu / kết thúc trên header. Định dạng: tự suy từ các mốc header nếu rõ, không thì
   * chọn cách đọc gần giờ trong tên file nhất, cuối cùng mặc định ngày/tháng.
   */
  private headerWindow(
    text: string,
    header: { headerStart: string; headerEnd: string },
    fileNameStart: Date | null
  ): [Date, Date] {
    const headerStamps = [
      header.headerStart,
      header.headerEnd,
      ...[...text.matchAll(PRINT_DATE_RE)].map((m) => m[1]),
    ];
    let fmt: DateFormat = detectDateFormatStrict(headerStamps.join('\n')) ?? 'dd/mm';
    if (!detectDateFormatStrict(headerStamps.join('\n')) && fileNameStart) {
      const gap = (f: DateFormat) => {
        const t = tryParseTime(header.headerStart, f);
        return t === null ? Infinity : Math.abs(t - fileNameStart.getTime());
      };
      fmt = gap('mm/dd') < gap('dd/mm') ? 'mm/dd' : 'dd/mm';
    }
    const start = parseVnDateTime(header.headerStart, fmt);
    const end = parseVnDateTime(header.headerEnd, fmt);
    if (end.getTime() < start.getTime()) {
      throw new Error('GEA parser: no step data and header end is before start');
    }
    return [start, end];
  }

  private parseGeneralInfo(text: string): {
    batchNumber: string;
    productCode?: string;
    productName?: string;
    machineId: string;
    machineType: string;
    processType?: string;
    operator?: string; // Batch Start User
    batchEndUser?: string;
    headerStart: string; // "Start Date/Time" trên header (chuỗi gốc)
    headerEnd: string; // "End Date/Time" trên header (chuỗi gốc)
  } {
    const machineMatch = text.match(
      /\n([A-Z][A-Za-z0-9 ]+?)\n?([A-Z]{2}\d{6,8})\nType:/
    );
    if (!machineMatch) {
      throw new Error('Cannot parse machine header (Model + ProjectNumber)');
    }
    const machineType = machineMatch[1].trim();
    const machineId = machineMatch[2];

    // Batch header có 2 layout PDF:
    //   KIỂU A (CMi 400, HSG cũ): batch và recipe CÙNG dòng
    //     "21-08-2026 17:52:0021-08-2026 18:01:38EN2603501MIDITEL 80 - R.GR..."
    //   KIỂU B (CMi 1200 mới): batch cuối dòng, recipe DÒNG RIÊNG bên dưới
    //     "24/03/2025 16:21:1424/03/2025 21:10:15250045-01\n"
    //     "FREMEDOL FLU - R.GR0046 - V01"
    //
    // Batch: alphanumeric + dấu "-" (VD: EN2603501, 250826, 001-02032022, 250045-01)
    // Lookahead:
    //   - Kiểu A: [A-Z][A-Za-z] (2 chữ cái đầu recipe name, VD "MI", "Fr", "PL")
    //   - Kiểu B: $ với flag 'm' (cuối dòng)
    const headerRegex = new RegExp(
      `(${this.DATE_PATTERN})(${this.DATE_PATTERN})([A-Za-z0-9-]+?)(?=[A-Z][A-Za-z]|$)`,
      'm'
    );
    //   KIỂU C (report in lại, VD GFB PRO 30 "230039 fatalmed 60.pdf"): mỗi giá trị 1 dòng
    //     "07/03/2023 08:50:55\n07/03/2023 15:07:08\n230039\n"
    const headerRegexC = new RegExp(
      `^(${this.DATE_PATTERN})\\n(${this.DATE_PATTERN})\\n([A-Za-z0-9][A-Za-z0-9.-]*)$`,
      'm'
    );
    const headerMatch = text.match(headerRegex) ?? text.match(headerRegexC);
    if (!headerMatch) {
      throw new Error('Cannot parse batch header line');
    }
    const batchNumber = headerMatch[3];

    let processType: string | undefined;
    const ptSameLine = text.match(/Process Type:[ \t]+([^\n]+)/);
    if (ptSameLine) {
      processType = ptSameLine[1].trim();
    } else {
      const ptPrevLine = text.match(/\n([^\n]+?)\nProcess Type:/);
      if (ptPrevLine) processType = ptPrevLine[1].trim();
      // Report in lại: "Fluid BedProcess Type:"
      else processType = text.match(/\n([^\n]+?)Process Type:/)?.[1].trim();
    }

    const productCodeMatch = text.match(/([A-Za-z0-9_-]+)\nProduct Code -:/);
    const productNameMatch = text.match(/([A-Za-z0-9 _-]+)\nProduct Name -:/);

    // Dòng trước "Batch Start User:" là tên người bắt đầu + người kết thúc batch DÍNH LIỀN nhau:
    //   "Dang Phat VinhDang Phat Vinh"   → bắt đầu = kết thúc = Dang Phat Vinh
    //   "Mai Hoang ThoaiDang Phat Vinh"  → bắt đầu Mai Hoang Thoai, kết thúc Dang Phat Vinh
    // Chỗ nối = chữ thường đứng liền chữ hoa (trong 1 tên các chữ luôn cách nhau dấu cách).
    const usersMatch = text.match(/([A-Za-z ]+)\nBatch Start User:/);
    // Report in lại: người bắt đầu và kết thúc nằm 2 dòng riêng "Le Thanh Loc\nLe Thanh Loc\nBatch Start User:"
    const usersTwoLines = text.match(/\n([A-Z][A-Za-z ]+)\n([A-Z][A-Za-z ]+)\nBatch Start User:/);
    let operator: string | undefined;
    let batchEndUser: string | undefined;
    // Bố cục thường: dòng trước tên là tiêu đề "Batch Report" → không phải tên người
    if (usersTwoLines && usersTwoLines[1].trim() !== 'Batch Report') {
      operator = usersTwoLines[1].trim();
      batchEndUser = usersTwoLines[2].trim();
    } else if (usersMatch) {
      const full = usersMatch[1].trim();
      const parts = full.split(/(?<=[a-z])(?=[A-Z])/).map((p) => p.trim());
      if (parts.length === 2) {
        [operator, batchEndUser] = parts;
      } else {
        operator = full;
      }
    }

    return {
      batchNumber,
      productCode: productCodeMatch?.[1],
      productName: productNameMatch?.[1]?.trim(),
      machineId,
      machineType,
      processType,
      operator,
      batchEndUser,
      headerStart: headerMatch[1],
      headerEnd: headerMatch[2],
    };
  }

  /**
   * Xác định định dạng ngày của giờ step / sự kiện:
   *  1. Trong chính các mốc đó có ngày > 12 hoặc tháng > 12 → biết chắc.
   *  2. Tên file có giờ bắt đầu dạng "_2025-04-11 130234" (không nhầm được) → chọn cách đọc
   *     cho mốc đầu tiên GẦN giờ đó nhất.
   *  3. Không thì so với giờ bắt đầu trên header. Định dạng header chỉ suy từ chính các mốc
   *     header (Start/End/Print Date) — KHÔNG dùng ngày tạo recipe vì phần đó có thể theo
   *     định dạng khác. VD header "11/04/2025" (ngày/tháng) nhưng recipe "07/19/2023" (tháng/ngày).
   */
  private detectStampFormat(
    text: string,
    stamps: string[],
    allStamps: string[],
    header: { headerStart: string; headerEnd: string },
    fileNameStart: Date | null
  ): DateFormat {
    const strict = detectDateFormatStrict(stamps.join('\n'));
    if (strict) return strict;
    const firstStamp = stamps[0];

    const headerStamps = [
      header.headerStart,
      header.headerEnd,
      ...[...text.matchAll(PRINT_DATE_RE)].map((m) => m[1]),
    ];
    let rest = text;
    for (const s of new Set(allStamps)) rest = rest.split(s).join(' ');
    const headerFormat =
      detectDateFormatStrict(headerStamps.join('\n')) ?? detectDateFormatStrict(rest) ?? 'dd/mm';
    if (!firstStamp) return headerFormat;

    const ref = fileNameStart?.getTime() ?? tryParseTime(header.headerStart, headerFormat);
    if (ref === null) return headerFormat;
    const gap = (f: DateFormat) => {
      const t = tryParseTime(firstStamp, f);
      return t === null ? Infinity : Math.abs(t - ref);
    };
    const ddGap = gap('dd/mm');
    const mmGap = gap('mm/dd');
    if (ddGap === mmGap) return headerFormat;
    return ddGap < mmGap ? 'dd/mm' : 'mm/dd';
  }

  /**
   * Dựng step từ sự kiện chuyển công đoạn (dùng khi report không có bảng step):
   *   "Recipe started in operation 3 (Soaking HSG)"          → bắt đầu / chạy lại công đoạn
   *   "Change of a operation to operation 4 (Washing HSG)"   → sang công đoạn mới
   *   "Recipe stopped in operation 13 (Drying HSG)"          → tạm dừng
   * Chạy lại đúng công đoạn đang dở (chưa bị dừng) không tạo step mới.
   * Step cuối chưa đóng kết thúc ở sự kiện cuối cùng (thường là "Process close").
   */
  private stepsFromOperationEvents(events: GeaEvent[], fmt: DateFormat): ParsedStep[] {
    type Open = { op: string; name: string; start: number };
    const steps: { name: string; start: number; end: number }[] = [];
    let open: Open | null = null;
    let lastTime: number | null = null;

    for (const e of events) {
      const time = parseEventTime(e.stamp, fmt);
      if (time === null) continue;
      lastTime = time;
      const m = e.description.match(OPERATION_EVENT_RE);
      if (!m) continue;
      const [, kind, op, name] = m;
      const close = () => {
        if (open) steps.push({ name: open.name, start: open.start, end: time });
        open = null;
      };
      if (kind === 'stopped') {
        close();
      } else if (!(kind === 'started' && open && (open as Open).op === op)) {
        close();
        open = { op, name: name.trim(), start: time };
      }
    }
    if (open && lastTime !== null) {
      const o = open as Open;
      steps.push({ name: o.name, start: o.start, end: Math.max(o.start, lastTime) });
    }

    return steps.map((s, i) => ({
      stepCounter: i + 1,
      stepName: s.name,
      startTime: new Date(s.start),
      endTime: new Date(s.end),
      durationSeconds: Math.round((s.end - s.start) / 1000),
    }));
  }

  /**
   * Đọc mục "Alarms & Events". Mỗi sự kiện trong text PDF có dạng:
   *   <nội dung, có thể xuống nhiều dòng — bị cắt giữa chữ, VD "by D" + "ang Phat Vinh">
   *   <loại sự kiện>            VD "Incoming Conf."
   *   <ngày giờ>                VD "11/12/2026  15:52:23"
   */
  private extractEvents(text: string): GeaEvent[] {
    const events: GeaEvent[] = [];
    const sectionRe = /Alarms & Events\n([\s\S]*?)(?=Print Date\/Time:|$)/g;
    for (const section of text.matchAll(sectionRe)) {
      let buffer: string[] = [];
      for (const line of section[1].split('\n')) {
        const stamp = line.match(EVENT_STAMP_LINE_RE);
        if (!stamp) {
          buffer.push(line);
          continue;
        }
        let type = (buffer[buffer.length - 1] ?? '').trim();
        let rawDescription = buffer.slice(0, -1).join('');
        // Report in lại: loại sự kiện dính liền cuối nội dung, VD "...(Say bon)Process"
        if (!EVENT_TYPE_LINE_RE.test(type)) {
          const glued = buffer.join('').match(GLUED_EVENT_TYPE_RE);
          if (glued) [, rawDescription, type] = glued;
        }
        // Nối thẳng, không thêm dấu cách: PDF cắt dòng giữa chữ nhưng giữ nguyên dấu cách gốc
        const description = rawDescription.replace(/\s+/g, ' ').trim();
        buffer = [];
        if (!description) continue;
        const user = description.match(/\s-\s*by\s+(.+?)\s*$/)?.[1];
        events.push({ description, type, stamp: stamp[1], user });
      }
    }
    return events;
  }

  /**
   * operators của step = những người có sự kiện "- by <tên>" trong khoảng thời gian của step,
   * theo thứ tự thời gian. Step không có sự kiện nào ghi tên → lấy người thao tác gần nhất
   * ở step trước; step đầu tiên → người bắt đầu batch (Batch Start User).
   * Sự kiện trước khi batch bắt đầu (VD xác nhận alarm từ sáng) không tính vào step nào.
   */
  private assignStepOperators(
    steps: ParsedStep[],
    events: GeaEvent[],
    fmt: DateFormat,
    batchStartUser?: string
  ): void {
    const userEvents = events
      .filter((e) => e.user)
      .map((e) => {
        try {
          const time = parseEventTime(e.stamp, fmt);
          return time === null ? null : { time, user: e.user as string };
        } catch {
          return null;
        }
      })
      .filter((e): e is { time: number; user: string } => e !== null)
      .sort((a, b) => a.time - b.time);

    let lastKnown: string | undefined = batchStartUser;
    steps.forEach((step, i) => {
      const start = step.startTime.getTime();
      const end = step.endTime.getTime();
      const isLast = i === steps.length - 1;
      const users = [
        ...new Set(
          userEvents
            .filter((e) => e.time >= start && (e.time < end || (isLast && e.time === end)))
            .map((e) => e.user)
        ),
      ];
      step.operators = users.length > 0 ? users : lastKnown ? [lastKnown] : [];
      if (users.length > 0) lastKnown = users[users.length - 1];
    });
  }

  private parseSteps(text: string, dateFormat: DateFormat): ParsedStep[] {
    const stepDefRegex = /Step Counter:\n(\d+)\nStep Name:\n([^\n]+)/g;
    const stepDefs: { counter: number; name: string; index: number }[] = [];
    const seen = new Set<number>();
    let m: RegExpExecArray | null;

    while ((m = stepDefRegex.exec(text)) !== null) {
      const counter = parseInt(m[1], 10);
      if (!seen.has(counter)) {
        seen.add(counter);
        stepDefs.push({ counter, name: m[2].trim(), index: m.index + m[0].length });
      }
    }

    const timingRegex = this.timingRegex();
    const timings: { startTime: Date; endTime: Date; duration: string }[] = [];
    while ((m = timingRegex.exec(text)) !== null) {
      timings.push({
        startTime: parseVnDateTime(m[1], dateFormat),
        endTime: parseVnDateTime(m[2], dateFormat),
        duration: m[3].trim(),
      });
    }

    const dataPointsRegex = /\n(\d+)\nMin\nMax\n/g;
    const dataPointsList: number[] = [];
    while ((m = dataPointsRegex.exec(text)) !== null) {
      dataPointsList.push(parseInt(m[1], 10));
    }

    return stepDefs.map((def, i) => {
      // Các step CUỐI có thể thiếu dòng tổng kết (report xuất khi step chưa xong / bị cắt)
      // → lấy giờ từ các dòng dữ liệu (mốc 30 giây) của chính step đó.
      if (!timings[i] && i >= timings.length) {
        const fromSamples = this.stepFromSamples(text, def, stepDefs[i + 1]?.index, dateFormat);
        if (fromSamples) return fromSamples;
      }
      const t = timings[i];
      if (!t) throw new Error(`Missing timing data for step ${def.counter}`);
      const durationSeconds =
        t.duration === 'N/A'
          ? Math.round((t.endTime.getTime() - t.startTime.getTime()) / 1000)
          : durationToSeconds(t.duration);
      return {
        stepCounter: def.counter,
        stepName: def.name,
        startTime: t.startTime,
        endTime: t.endTime,
        durationSeconds,
        dataPoints: dataPointsList[i],
      };
    });
  }

  /** Step không có dòng tổng kết: giờ đầu/cuối = mốc dữ liệu đầu/cuối nằm sau tên step. */
  private stepFromSamples(
    text: string,
    def: { counter: number; name: string; index: number },
    nextDefIndex: number | undefined,
    dateFormat: DateFormat
  ): ParsedStep | null {
    const segment = text.slice(def.index, nextDefIndex);
    const stamps = [...segment.matchAll(SAMPLE_STAMP_LINE_RE)]
      .map((s) => tryParseTime(s[1], dateFormat))
      .filter((t): t is number => t !== null);
    if (stamps.length === 0) return null;
    const start = Math.min(...stamps);
    const end = Math.max(...stamps);
    return {
      stepCounter: def.counter,
      stepName: def.name,
      startTime: new Date(start),
      endTime: new Date(end),
      durationSeconds: Math.round((end - start) / 1000),
      dataPoints: stamps.length,
    };
  }
}
