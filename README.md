# Batch Report System

API + Worker đọc file PDF report của các máy sản xuất và cung cấp REST API cho phần mềm quản lý sản xuất (MES).

## Kiến trúc

```
Máy sản xuất → PDF report → NAS/local folder
                                  │
                                  ▼
                  Worker (cron mỗi 20p) → PostgreSQL
                                  │
                                  ▼
                  REST API (Express + Swagger) → Phần mềm QLSX/MES
```

## Máy hỗ trợ

| Vendor | Máy | Parser |
|---|---|---|
| GEA | CMi 400, CMi 1200, HSG PRO 200, GFB PRO 30, và mọi máy khác cùng format | GeaBatchReportParser (generic) |
| Fette | P2020 | FetteP2020Parser |
| FREMED | Blister CP-250 | BlisterCP250Parser |

**Thêm máy GEA mới cùng format = KHÔNG cần sửa code**, chỉ cần copy file PDF vào folder NAS.

## Tech stack

- Node.js 20 + TypeScript (strict mode)
- Express.js
- PostgreSQL 16 + Prisma ORM
- node-cron (worker)
- pdf-parse (PDF parser)
- Swagger UI (API docs)
- Winston (logging)
- Docker + Docker Compose

## Cấu trúc source

```
src/
├── config/          # Load & validate env
├── types/           # TypeScript types dùng chung
├── parsers/         # Parser cho từng loại máy
│   ├── base.parser.ts       # Interface chung
│   ├── gea.parser.ts        # Generic cho tất cả máy GEA
│   ├── fette.parser.ts      # Fette P2020
│   ├── blister.parser.ts    # Blister CP-250
│   └── index.ts             # Auto-detect & dispatch
├── db/              # Prisma client
├── repositories/    # Query DB (batch, machine)
├── services/        # Business logic (sync)
├── workers/         # Cron jobs
├── api/             # Express controllers, routes, middlewares, swagger
├── utils/           # Logger, date helpers
├── app.ts           # Express app setup
└── server.ts        # Entry point
```

---

## Setup Dev (Windows local)

Xem chi tiết trong PRODUCTION.md cho Ubuntu server.

### Yêu cầu
Docker Desktop for Windows

### Các bước

**1. Chuẩn bị file PDF**

Có 2 cách:
- **Cách A:** Copy file vào folder local (VD: `C:\BatchReports\`)
- **Cách B:** Mount CIFS trực tiếp từ NAS (khuyến nghị)

**2. Tạo `.env`**

```
copy .env.example .env
```

Sửa:
- Cách A: `REPORT_HOST_DIR=C:\BatchReports`
- Cách B: điền các biến `NAS_HOST`, `NAS_SHARE`, `NAS_USER`, `NAS_PASS`

**3. Build & chạy**

Cách A (folder local):
```
docker compose -f docker-compose.yml -f docker-compose.dev-nas.yml up --build
```

*Lưu ý: file `docker-compose.dev-nas.yml` mount CIFS trực tiếp, hoạt động cho cả 2 cách.*

**4. Kiểm tra**

- Swagger UI: http://localhost:3000/docs
- Health: http://localhost:3000/api/health

---

## Deploy Production (Ubuntu)

Xem **[PRODUCTION.md](PRODUCTION.md)** — hướng dẫn đầy đủ với security checklist.

Tóm tắt:
```bash
# 1. Cài Docker + cifs-utils
sudo apt install docker.io docker-compose-plugin cifs-utils

# 2. Copy source, cấu hình .env (đổi POSTGRES_PASSWORD, API_KEY, CORS_ORIGINS, NAS_*)
cp .env.example .env && nano .env && chmod 600 .env

# 3. Build & chạy
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build

# 4. Verify
curl http://localhost:3000/api/health
```

---

## API endpoints

Full docs tại `/docs` (Swagger).

| Method | Endpoint | Mô tả |
|---|---|---|
| GET | `/api/health` | Health check + DB stats + sync status |
| GET | `/api/batches` | Danh sách batch, phân trang (filter from/to/updatedSince/productCode) |
| GET | `/api/batches/:batchNumber` | Chi tiết 1 batch |
| GET | `/api/machines` | Danh sách máy đã ghi nhận |

### Authentication — API key riêng cho từng phần mềm

Mỗi phần mềm tích hợp được cấp 1 key riêng → biết bên nào gọi (log ghi `[tên]`), thu hồi
từng bên mà không ảnh hưởng bên khác. DB chỉ lưu SHA-256 của key, key gốc chỉ hiện 1 lần.

**Quản lý key** (chạy trên server):
```bash
APP="docker compose -f docker-compose.yml -f docker-compose.prod.yml exec app node dist/scripts/api-client.js"
$APP create mes      # tạo key cho phần mềm "mes" → copy key gửi cho bên tích hợp
$APP list            # danh sách, trạng thái, lần gọi gần nhất
$APP rotate mes      # cấp key mới, key cũ hết hiệu lực
$APP revoke mes      # thu hồi quyền
```
Thu hồi / đổi key có hiệu lực trong tối đa 1 phút.

**Bên tích hợp gửi key** bằng 1 trong 2 header:
```
x-api-key: brk_xxxxxxxx
Authorization: Bearer brk_xxxxxxxx
```
Sai / thiếu key → `401 {"error":{"message":"Missing or invalid API key"}}`.

- Xác thực **bật** khi đã tạo ít nhất 1 client hoặc `.env` có `API_KEY` (cơ chế cũ, vẫn
  dùng được, tên client = `env`). Chưa có key nào → API mở, log khởi động có cảnh báo.
- `/api/health` và `/docs` luôn public.
- Key gửi dạng chữ thường qua HTTP: trong LAN nội bộ chấp nhận được; nếu gọi qua mạng
  ngoài / Internet thì phải đặt sau reverse proxy có HTTPS.

### Phân trang `/api/batches`

```
GET /api/batches?limit=50&offset=0
{
  "data": [ ... ],
  "pagination": { "total": 1175, "limit": 50, "offset": 0, "hasMore": true, "nextOffset": 50 }
}
```
- `limit` mặc định 50, tối đa 200. Trang tiếp: gọi lại với `offset = nextOffset` đến khi `hasMore = false`.
- Thứ tự cố định: mới nhất trước (`overallStartTime` giảm dần, rồi `batchNumber`).
- Tham số sai → `400`, `error.details` liệt kê từng tham số.
- **Đồng bộ tăng dần**: `updatedSince=<ISO time>` chỉ trả batch tạo mới / thay đổi từ mốc đó, sắp theo
  `updatedAt` tăng dần. Bên tích hợp lưu `updatedAt` lớn nhất đã nhận, lần sau gọi lại với mốc đó
  (bao gồm mốc → có thể nhận lại vài batch, khử trùng theo `batchNumber`), rồi gọi
  `/api/batches/{batchNumber}` để lấy chi tiết.
- `/api/machines/{machineId}/summary` đang TẠM ẨN (chưa phân trang).

### Rate limit

Mặc định 300 requests / 15 phút / IP. Sửa qua `RATE_LIMIT_MAX` và `RATE_LIMIT_WINDOW_MINUTES` trong `.env`.

### Số lô sản xuất và báo cáo vệ sinh

- **Lô sản xuất**: số lô = năm + số thứ tự, VD `260124` = năm 2026, lô 0124. Các mẻ con
  (`260124-sub01`, `260124-sizing-sub01`, `260124-01`...) được gộp về lô `260124`; số gốc nằm
  trong `metadata.rawBatchNumber`, phần đuôi trong `metadata.subLot`.
- **Báo cáo vệ sinh** (tên file có `_CWIP_` của máy bao phim, `_WIP_` của máy sấy GFB): số batch
  trong file là NGÀY vệ sinh (`260124` = 26/01/2024), không phải lô. Lưu thành batch
  `CWIP-260124`, `metadata.cleaning = true` → không bao giờ lẫn vào lô sản xuất cùng số.

### Ví dụ response `/api/batches/EN2603501`

```json
{
  "batchNumber": "EN2603501",
  "productCode": "EN2603501",
  "productName": "MIDITEL 80",
  "overallStartTime": "2026-08-21T17:52:08.000Z",
  "overallEndTime":   "2026-08-21T18:01:21.000Z",
  "totalDurationSeconds": 553,
  "machineRuns": [
    {
      "machineId": "CN018153",
      "machineType": "CMi 400",
      "processType": "Container Blending",
      "operator": "Dang Phat Vinh",
      "startTime": "2026-08-21T17:52:08.000Z",
      "endTime":   "2026-08-21T18:01:21.000Z",
      "durationSeconds": 553,
      "steps": [
        { "stepCounter": 1, "stepName": "Nang bon tron", "durationSeconds": 49 },
        { "stepCounter": 2, "stepName": "Tron so bo",    "durationSeconds": 483 },
        { "stepCounter": 3, "stepName": "Ha bon tron",   "durationSeconds": 21 }
      ]
    }
  ]
}
```

---

## Vận hành

### Xem log
```bash
docker compose logs -f app
```

### Restart app (không đụng DB)
```bash
docker compose restart app
```

### Trigger sync ngay (không đợi cron)
Set tạm `SYNC_ON_STARTUP=true` trong .env → `docker compose restart app`.

### Backup DB
```bash
./scripts/backup-db.sh /var/backups/batch-reports
```

### Restore DB
```bash
./scripts/restore-db.sh /var/backups/batch-reports/batch_reports_20260101_020000.sql.gz
```

### Xem/sửa DB bằng GUI (Prisma Studio)
```bash
docker compose exec app npx prisma studio
# → mở http://localhost:5555
```

---

## Thêm máy mới

### Nếu là máy GEA cùng format hiện tại
Không cần làm gì. Copy file PDF vào folder NAS, worker tự nhận.

### Nếu là máy VENDOR KHÁC

1. Tạo `src/parsers/<vendor>.parser.ts`, implement `BatchReportParser`:
   ```ts
   export class VendorXParser implements BatchReportParser {
     readonly machineType = 'Vendor X';
     canParse(text: string) { return /keyword/i.test(text); }
     parse(text: string): ParsedBatchReport { ... }
   }
   ```

2. Đăng ký trong `src/parsers/index.ts`:
   ```ts
   const parsers: BatchReportParser[] = [
     new GeaBatchReportParser(),
     new FetteP2020Parser(),
     new BlisterCP250Parser(),
     new VendorXParser(),   // ← thêm
   ];
   ```

3. Tăng `PARSER_VERSION` trong `src/parsers/index.ts` (để các file trước đây bị bỏ qua được đọc lại).

4. Thêm công suất máy vào `src/config/machine-power.ts` (để API tính điện năng).

5. Rebuild:
   ```
   docker compose up -d --build
   ```

## Sửa parser

Mỗi khi sửa parser làm thay đổi kết quả của file đã đọc (sửa ngày, thêm step...): **tăng `PARSER_VERSION`**
trong `src/parsers/index.ts`. Khi khởi động, mọi file đọc bằng phiên bản cũ được đọc lại và kết quả cũ
của chính file đó bị thay thế → **không cần xóa database**.

## Điện năng

API trả thêm `energy` cho mỗi lần chạy và `totalEnergyKwh` cho batch:
`energyKwh = công suất danh định (kW) × thời gian máy chạy (giờ)`, thời gian chạy = tổng thời gian các step.
Công suất lấy từ `src/config/machine-power.ts` (theo file `power consumption/Power consumption (Main Eq).xlsx`).

---

## Ghi chú

- Parser dựa vào **cấu trúc PDF cố định**. Nếu vendor nâng cấp phần mềm và đổi layout, cần chỉnh parser — nên lưu vài file mẫu cũ để regression test.
- File đã xử lý **không đọc lại** nếu kích thước không đổi và cùng `PARSER_VERSION` (theo dõi qua `parsed_files`). Muốn đọc lại 1 file: `DELETE FROM parsed_files WHERE file_name = '...';`
- Worker skip lần chạy tiếp theo nếu lần trước còn đang chạy → tránh chồng chéo.
- Sync xử lý SONG SONG theo `SYNC_CONCURRENCY` (mặc định 5) — tăng số này nếu server mạnh, giảm nếu OOM.
