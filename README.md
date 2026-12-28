# KMA Hub — Hệ thống Quản lý Sự kiện, Điểm danh & Điểm rèn luyện

**KMA Hub** là hệ thống web quản lý sự kiện, điểm danh chống gian lận và tổng hợp điểm rèn luyện (ĐRL) cho **Học viện Kỹ thuật Mật mã (KMA)**. Hệ thống kết hợp mã QR động tại hội trường (HMAC-SHA256), định vị GPS theo bán kính địa điểm, và nhận diện khuôn mặt AI chạy cục bộ bằng ONNX (`SCRFD 500M`, `ArcFace MobileFaceNet 512-D`, `MiniFASNetV2`).

---

## Tính năng theo phân quyền

### 1. Sinh viên (`/student/*`)
- **Khám phá & Đăng ký sự kiện**: Tìm kiếm, lọc theo danh mục và trạng thái, xem trang chi tiết hoặc liên kết xem trước công khai (`/events/:eventId`), xuất lịch `.ics` / Google Calendar. Hệ thống kiểm tra trùng khung giờ để tránh đăng ký đồng thời 2 sự kiện trùng lịch.
- **Danh sách chờ tự động (Waitlist)**: Khi sự kiện sắp diễn ra đã đủ chỗ, sinh viên không bị trùng lịch có thể vào danh sách chờ, theo dõi vị trí tại mục **Sự kiện của tôi** (tab *Đang chờ*), rời hàng chờ bất cứ lúc nào và được tự động đôn lên danh sách chính thức kèm thông báo khi có chỗ trống.
- **Điểm danh đa lớp (`/student/attendance`)**: Quét mã QR động chiếu tại hội trường (hoặc định vị GPS đối với sự kiện ngoài trời) kèm xác thực khuôn mặt 2 bước (chính diện + quay đầu theo hướng ngẫu nhiên do máy chủ cấp), hỗ trợ sự kiện 2 lượt (*Check-in / Check-out*) hoặc 3 lượt (có *Giữa giờ*).
- **Điểm danh bù, Lịch sử & Hồ sơ**: Gửi đơn điểm danh bù kèm tối đa 3 ảnh minh chứng (tối đa 3 lần/sự kiện, hiển thị sẵn trạng thái từng lượt và tự chọn lượt còn thiếu); tra cứu lịch sử tham gia, tổng ĐRL theo học kỳ, lịch sử đăng nhập và nhật ký hoạt động cá nhân; đổi mật khẩu (tối thiểu 8 ký tự) và đăng xuất mọi thiết bị.

### 2. Ban Tổ Chức (`/btc/*`)
- **Không gian vận hành dùng chung**: Tất cả tài khoản BTC đang hoạt động dùng chung danh mục sự kiện và thông báo vận hành, tự đồng bộ dữ liệu trực tiếp giữa nhiều phiên làm việc; mọi thao tác đều ghi nhật ký riêng theo từng tài khoản.
- **Quản lý sự kiện**: Tạo mới, chỉnh sửa, nhân bản, đóng/mở đăng ký, xóa sự kiện (khi chưa diễn ra và chưa có dữ liệu điểm danh), chọn tọa độ & bán kính GPS trên bản đồ, bật/tắt điểm danh giữa giờ, tải ảnh banner và thiết lập lịch trình.
- **Màn hình chiếu QR hội trường (`/btc/events/:eventId/kiosk`)**: Hiển thị mã QR tự xoay vòng mỗi 7 giây, nút mở/đóng nhanh phiên thủ công (*Check-in*, *Giữa giờ*, *Check-out*) và bộ đếm điểm danh thời gian thực.
- **Danh sách đăng ký, Hàng chờ & Thông báo**: Quản lý song song tab *Đã đăng ký chính thức* và tab *Danh sách chờ* (xem thứ tự, cảnh báo trùng lịch, đôn thủ công, gỡ khỏi hàng chờ), gửi thông báo nhanh đến sinh viên đã đăng ký hoặc đang chờ của sự kiện, xuất CSV/Excel danh sách đăng ký.
- **Giám sát điểm danh, Duyệt bù & Báo cáo Thống kê**: Đối chiếu trực quan ảnh khuôn mặt gốc với ảnh chụp điểm danh (trong giới hạn 90 ngày), duyệt/từ chối đơn lẻ và hàng loạt; xem báo cáo tổng quan sự kiện, tổng hợp ĐRL theo học kỳ và tab **Thống kê** chuyên sâu (xu hướng theo tháng, phân tích theo Khoa/Khóa/Lớp, phân bổ danh mục, top sự kiện và cảnh báo tỷ lệ vắng mặt cao) kèm xuất Excel `.xlsx` nhiều sheet.

### 3. Quản trị viên (`/admin/*`)
- **Quản lý tài khoản & Xuất phiếu bàn giao**: Tạo mới, chỉnh sửa, khóa/mở khóa, đặt lại mật khẩu, phân quyền, xóa tài khoản và nhập hàng loạt từ Excel/CSV (tối đa 2.000 dòng).
  - Mọi tài khoản tạo mới hoặc đặt lại mật khẩu đều tự sinh **mật khẩu dùng 1 lần 12 ký tự dễ đọc** (loại bỏ `0/O/o/1/l/I`), bắt buộc đổi khi đăng nhập lần đầu, mã hóa lưu tạm bằng **AES-256-GCM** và tự xóa vĩnh viễn ngay khi người dùng tự đổi mật khẩu (tài khoản Admin không lưu bản mã hóa).
  - **Xuất tài khoản (Excel `.xlsx` / CSV)** theo bộ lọc Lớp/Khóa/Khoa hoặc danh sách đã tick chọn gồm đúng 7 cột (`STT`, `Họ và tên`, `Mã sinh viên`, `Khoa`, `Lớp`, `Vai trò`, `Mật khẩu`), hỗ trợ chế độ bàn giao mật khẩu hiện có hoặc cấp lại mật khẩu tạm mới (có tùy chọn bỏ qua tài khoản đã tự đổi mật khẩu, luôn chặn Admin và tài khoản đang đăng nhập).
  - Hệ thống luôn bảo vệ nguyên tử ít nhất **1 Quản trị viên** và **1 Ban Tổ Chức** đang hoạt động (không thể khóa, xóa hay đổi vai trò tài khoản cuối cùng).
- **Quản lý ảnh khuôn mặt sinh viên**: Tải ảnh lẻ hoặc tải hàng loạt nhiều ảnh / thư mục / tệp `.zip` (tối đa 500MB, đặt tên `<MSSV>.jpg/.png/.webp`), tự trích xuất đặc trưng nhận diện và đồng bộ ảnh hồ sơ.
- **Giám sát sự kiện & Dữ liệu nền**: Hậu kiểm khóa/mở khóa sự kiện vi phạm, xóa sự kiện (kể cả xóa cưỡng bức kèm xác nhận nghiêm ngặt để dọn sự kiện sai sót), quản lý Danh mục & khung ĐRL, Địa điểm & tọa độ GPS, Banner trang chủ, Cấu hình hệ thống (ngưỡng khuôn mặt 0–100%, bán kính/sai số GPS, khung giờ điểm danh, mốc học kỳ 1 & 2) và tra cứu Nhật ký hệ thống toàn trường.

---

## Công nghệ sử dụng

| Tầng | Công nghệ |
| :--- | :--- |
| **Frontend** | React 19, React Router 7 (`React.lazy`), Vite 6, `maplibre-gl`, `html5-qrcode`, `qrcode`, `fflate` |
| **Backend** | Python 3.12, FastAPI, Uvicorn, SQLAlchemy 2, PyMySQL, Pydantic v2, PyJWT, `bcrypt`, `cryptography` (AES-256-GCM / HKDF) |
| **AI & Tệp tin** | `onnxruntime` (CPU), `opencv-python-headless`, `numpy`, Pillow, `openpyxl` + `defusedxml` |
| **Cơ sở dữ liệu** | MySQL 8.0 (`utf8mb4`), chuẩn hóa 3NF kèm composite & media authorization indexes |

---

## Cấu trúc dự án

```text
KMA Hub/
├── README.md
├── docker-compose.yml                  # Triển khai 3 dịch vụ (MySQL 8.0 + FastAPI + Nginx)
├── package.json                        # Script dev / tunnel / build từ thư mục gốc
├── deploy/nginx.conf                   # Cấu hình Nginx Production (CSP, security headers, proxy /api/)
├── scripts/
│   ├── dev.mjs                         # Chạy song song Backend + Frontend cục bộ
│   └── start_tunnel_backend.mjs        # Chạy Backend kèm Cloudflare HTTPS Tunnel
├── database/
│   ├── schema.sql                      # Cấu trúc toàn bộ bảng MySQL
│   └── seed_data_public_clean.sql      # Dữ liệu khởi tạo sạch (không chứa PII thật)
├── docs/
│   └── api-contract.md                 # Tài liệu đặc tả API
├── frontend/                           # SPA React + Vite (Vercel / Nginx)
│   ├── vercel.json                     # SPA rewrite & HTTP security headers
│   ├── vite.config.js                  # Proxy /api & /uploads -> 127.0.0.1:8000
│   └── src/
│       ├── core/                       # api.js, config.js, dataStore.js, listUtils.js, calendarUtils.js, cameraQrUtils.js
│       ├── hooks/                      # useLiveClock, useLiveSync, useTableSelection, useClientPagination, useBtcEventSelector
│       ├── context/                    # AuthContext, NotificationContext, FeedbackContext
│       ├── routes/AppRouter.jsx        # Phân tuyến 3 vai trò + xem trước sự kiện công khai
│       ├── layouts/                    # DashboardSidebarLayout, StudentLayout, BtcLayout, AdminLayout
│       ├── components/                 # Modal, Pagination, BulkSelectionBar, ProtectedImage, TrackAsiaMapPicker, PhaseControlBar...
│       └── pages/                      # auth/, common/, public/, student/, btc/, admin/
└── backend/                            # API Server Python FastAPI
    ├── .env.example
    ├── Dockerfile
    ├── requirements.txt
    ├── models/                         # det_500m.onnx, w600k_mbf.onnx, minifasnet_v2.onnx
    ├── uploads/                        # banners (công khai); faces/evidences/attendance (bảo mật qua /api/media)
    ├── tests/                          # Bộ kiểm thử bảo mật, chống gian lận & nghiệp vụ (69 unit tests)
    ├── scripts/
    │   ├── download_models.py          # Tải & kiểm tra SHA-256 3 mô hình ONNX
    │   ├── cleanup_stale_data.py       # Dọn token/nonce/thông báo cũ & ảnh mồ côi (--dry-run / --execute)
    │   ├── dump_seed_data.py           # Xuất dữ liệu mẫu sạch từ cơ sở dữ liệu
    │   ├── migrate_kiosk_liveness.py
    │   ├── migrate_audit_login_history.py
    │   ├── migrate_indexes_perf.py
    │   ├── migrate_waitlist.py
    │   └── migrate_initial_password_enc.py
    └── app/
        ├── main.py                     # FastAPI app, CORS, streaming body-size guard & security headers
        ├── core/                       # config.py, database.py, security.py, dependencies.py, time_utils.py
        ├── models/models.py            # SQLAlchemy ORM models
        ├── schemas/schemas.py          # Pydantic schemas
        ├── routers/                    # auth, events, attendance, makeup, media, notifications, btc (+btc_modules/), admin (+admin_modules/)
        └── services/                   # face_ai, kiosk_qr, gps_geofence, time_engine, uploads, event_helpers, excel_report_service, rate_limiter, login_history_service, system_config_service
```

---

## Cơ chế bảo mật chính

- **Phiên đăng nhập & Token**: Access JWT lưu trong bộ nhớ trình duyệt + Refresh Cookie `HttpOnly` xoay vòng có phát hiện tái sử dụng và kiểm tra CSRF `Origin`/`Referer`; hỗ trợ thu hồi phiên tức thì qua `token_version` và bảng `revoked_tokens`; khóa `FOR UPDATE` chống race condition khi đăng nhập/đổi mật khẩu; tự xóa cache ảnh bảo vệ và bản nháp khi đổi tài khoản trên máy dùng chung.
- **Bảo vệ tệp & Dữ liệu**: Middleware ASGI giới hạn dung lượng theo luồng; mã hóa lại toàn bộ ảnh tải lên qua Pillow (xóa EXIF, chặn ảnh vượt 16MP / 4096×4096px); kiểm tra quyền RBAC trước khi đọc tệp ở `/api/media/*`; chống Excel/CSV Formula Injection (CWE-1236) trên mọi tệp xuất; giải nén `.zip` có kiểm soát tổng dung lượng.
- **Chống gian lận điểm danh**: Nonce 1 lần dùng (TTL 45s) + QR động HMAC-SHA256 (xoay vòng 7s), chống dùng lại ảnh bằng SHA-256 và perceptual dHash 64-bit (kiểm tra lại sau khóa `User FOR UPDATE`), kiểm tra trùng lịch 2 lớp khi đăng ký và điểm danh.

---

## Cài đặt & Khởi chạy

### Yêu cầu
- MySQL 8.0+
- Python 3.12+
- Node.js 18+

### 1. Khởi tạo Cơ sở dữ liệu
```sql
SOURCE database/schema.sql;
SOURCE database/seed_data_public_clean.sql;
```

### 2. Cài đặt Backend
```bash
cd backend
python -m venv .venv
# Windows PowerShell: .\.venv\Scripts\Activate.ps1
# Linux / macOS:      source .venv/bin/activate

pip install -r requirements.txt
cp .env.example .env
# Cập nhật DB_PASSWORD, JWT_SECRET (>= 32 ký tự), INITIAL_PASSWORD_ENC_KEY (>= 32 ký tự), CORS_ORIGINS

# Chạy các migration (an toàn khi chạy lại nhiều lần)
python scripts/migrate_kiosk_liveness.py
python scripts/migrate_audit_login_history.py
python scripts/migrate_indexes_perf.py
python scripts/migrate_waitlist.py
python scripts/migrate_initial_password_enc.py

# Tải 3 mô hình ONNX kèm kiểm tra checksum SHA-256
python scripts/download_models.py
```

### 3. Cài đặt Frontend
```bash
cd frontend
cp .env.example .env
npm install
```

### 4. Khởi chạy
- Chạy song song Backend + Frontend cục bộ (từ thư mục gốc): `npm run dev`
- Chạy Backend kèm Cloudflare Tunnel: `npm run tunnel`
- Build Frontend Production: `npm run build`
- Chạy bộ kiểm thử Backend: `cd backend && .\.venv\Scripts\python.exe -m unittest discover -s tests -v`
- Chạy dọn dữ liệu cũ định kỳ: `cd backend && .\.venv\Scripts\python.exe scripts/cleanup_stale_data.py --dry-run` (đổi sang `--execute` để thực thi)

### Triển khai Production (Docker Compose)
```bash
# Tạo file .env ở thư mục gốc gồm DB_ROOT_PASSWORD, DB_PASSWORD, JWT_SECRET, INITIAL_PASSWORD_ENC_KEY, CORS_ORIGINS
docker compose up -d --build
```

### Lưu ý khi đưa lên môi trường thật
1. Đặt `APP_ENV=production` trong `backend/.env` (tự tắt `/api/docs`, `/api/redoc`, `/api/openapi.json` và chặn `ALLOW_DEMO_FACE_AUTO_PASS=true`).
2. Cấu hình `JWT_SECRET` và `INITIAL_PASSWORD_ENC_KEY` độc lập (mỗi khóa ≥ 32 ký tự ngẫu nhiên), `ACCESS_TOKEN_EXPIRE_MINUTES=30`, `CORS_ORIGINS` đúng domain thật và `TRUSTED_PROXY_IPS` (kèm `TRUST_CF_CONNECTING_IP=true` nếu chạy sau Cloudflare Tunnel).
3. Cấu hình `VITE_TRACKASIA_API_KEY` riêng ở môi trường build Frontend để tránh giới hạn lượt khi nhiều người mở bản đồ cùng lúc.
4. Không đưa `backend/.env`, `database/seed_data.sql` hay thư mục ảnh tải lên (`backend/uploads/`) vào Git.
