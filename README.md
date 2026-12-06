# KMA Hub — Hệ thống Quản lý Sự kiện & Điểm danh Sinh viên

**KMA Hub** là hệ thống web quản lý sự kiện học thuật, hoạt động phong trào, điểm rèn luyện (ĐRL) và điểm danh sinh viên chống gian lận cho **Học viện Kỹ thuật Mật mã (KMA)**. Hệ thống kết hợp **Kiosk QR xoay vòng 5 giây (HMAC-SHA256)**, **GPS Geofencing** và **Nhận diện khuôn mặt AI chạy trực tiếp bằng ONNX** (`SCRFD 500M` + `ArcFace MobileFaceNet 512-D` + `MiniFASNetV2` chống giả mạo + Liveness quay đầu 2 khung hình).

---

## Tính năng nổi bật

### 1. Phân hệ Sinh viên (`/student/*`)
- **Khám phá & Đăng ký sự kiện**: Tìm kiếm, lọc theo danh mục/trạng thái, xem chi tiết lịch trình, bán kính GPS hiệu lực, quy định số lượt điểm danh (2 lượt hoặc 3 lượt có giữa giờ), đăng ký / hủy đăng ký trước hạn với kiểm soát chỗ ngồi thời gian thực.
- **Điểm danh đa lớp (`/student/attendance`)**:
  - Quét **Kiosk QR xoay vòng mỗi 5 giây** tại hội trường (hoặc bắt đầu phiên GPS ngoài trời) để nhận **phiên xác thực 1 lần dùng (`session_nonce`, TTL 25 giây)**.
  - Kiểm tra **GPS Geofencing** (tính khoảng cách Haversine + sai số GPS).
  - Chụp **2 khung hình (chính diện + quay đầu theo hướng `TRÁI` / `PHẢI` ngẫu nhiên từ server)** và đối chiếu **1:1** với ảnh gốc trong hồ sơ bằng ONNX AI.
  - Phân loại tự động 3 vùng: **Hợp lệ (`VALID`)**, **Thử lại (`RETRY`, tối đa 3 lượt)**, hoặc **Chờ BTC duyệt (`PENDING_REVIEW`)**.
- **Điểm danh bù & Lịch sử**: Gửi đơn điểm danh bù kèm tối đa 3 ảnh minh chứng trong hạn cho phép; tra cứu lịch sử điểm danh, tiến độ ĐRL, và **lịch sử phiên đăng nhập cá nhân** (IP, thiết bị/trình duyệt, thời gian, lọc theo tháng/năm & tìm kiếm).
- **Hồ sơ cá nhân**: Đồng bộ ảnh xác minh do Admin tải lên làm ảnh đại diện (thumbnail chống răng cưa Lanczos), trạng thái xác minh khuôn mặt (`Đã xác minh` / `Chưa xác minh`), đổi mật khẩu (thu hồi phiên cũ) và đăng xuất tất cả thiết bị.

### 2. Phân hệ Ban Tổ Chức (`/btc/*`)
- **Quản lý & Xuất bản sự kiện**: Tạo/chỉnh sửa/nhân bản sự kiện (`POST /api/btc/events/{id}/duplicate`), chọn danh mục (khóa danh sách ĐRL đúng khung `[min_drl, max_drl]`), chọn địa điểm GPS trực quan trên **bản đồ TrackAsia MapLibre** (tìm kiếm địa chỉ & kéo ghim tọa độ), chế độ điểm danh (`kiosk_qr` / `gps_only`), bật/tắt điểm danh giữa giờ (`midcheck`), đóng/mở đăng ký, và xóa sự kiện an toàn (chặn xóa sự kiện đang diễn ra hoặc đã phát sinh dữ liệu điểm danh/ĐRL).
- **Màn hình chiếu Kiosk QR toàn màn hình (`/btc/events/:eventId/kiosk`)**: Hiển thị mã QR động 5 giây, đồng hồ đếm ngược, nút mở/đóng nhanh pha điểm danh (`Check-in`, `Giữa giờ`, `Check-out` — tự khóa sau khi kết thúc khung điểm danh sự kiện) và thống kê hội trường thời gian thực.
- **Giám sát điểm danh, Duyệt bù hàng loạt & Báo cáo ĐRL `.xlsx`**: So sánh trực quan 3 ảnh song song (**Ảnh hồ sơ – Ảnh chính diện – Ảnh quay đầu**), duyệt/từ chối ngoại lệ và duyệt hàng loạt đơn điểm danh bù (`POST /api/btc/makeup/bulk-review`), tổng hợp ĐRL sinh viên theo khóa/lớp/thời gian và xuất file **Excel `.xlsx` thật** (dùng `openpyxl`, chống Excel formula injection).

### 3. Phân hệ Quản trị viên (`/admin/*`)
- **Quản lý tài khoản & Nhập hàng loạt Excel/CSV**: Cấp tài khoản, sửa, đặt lại mật khẩu theo chính sách phân vai (**Sinh viên**: mặc định theo mã sinh viên để thuận tiện bàn giao; **Admin & BTC** tạo thủ công/đặt lại: sinh mật khẩu tạm ngẫu nhiên mật mã học `secrets.token_urlsafe(9)`; **nhập hàng loạt Excel/CSV**: sinh mật khẩu tạm ngẫu nhiên — tất cả đều bắt buộc đổi mật khẩu ở lần đăng nhập đầu tiên `must_change_password = True`), khóa/mở khóa, xóa; tải file mẫu `.xlsx`/`.csv` và nhập hàng loạt tới 2.000 tài khoản.
- **Quản lý ảnh khuôn mặt sinh viên 1:1 & Nhập hàng loạt**: Tải ảnh lẻ hoặc tải hàng loạt nhiều ảnh / thư mục / file `.zip` (tối đa 500MB) đặt tên `<MSSV>.jpg/png/webp` — tự đối chiếu MSSV, kiểm tra khuôn mặt & trích xuất vector ArcFace 512-D, đồng bộ avatar sinh viên và trả báo cáo chi tiết từng tệp.
- **Giám sát sự kiện toàn trường**: Kiểm tra chi tiết, tạm khóa/mở khóa sự kiện vi phạm (tự chặn BTC chỉnh sửa, cấp QR hay duyệt ĐRL trên sự kiện bị khóa), và xóa sự kiện chưa diễn ra / sự kiện demo chưa có dữ liệu điểm danh.
- **Danh mục, Địa điểm GPS, Cấu hình AI, Home Banner & Nhật ký hoạt động 3 vai trò**: CRUD danh mục ĐRL & tọa độ GPS tích hợp **TrackAsia MapLibre Picker**, cấu hình ngưỡng Face AI (50%–60%) và khung thời gian, quản lý **Banner trang chủ Sinh viên** (tải ảnh bìa tùy chỉnh, chuyển đổi chế độ hiển thị `overlay` / `image_only`, khôi phục mặc định), theo dõi **Nhật ký hoạt động (Activity Logs) cho cả 3 vai trò (Sinh viên / BTC / Admin)** cùng lịch sử phiên đăng nhập toàn hệ thống (lọc vai trò, nhóm hành động, trạng thái, tháng/năm, tìm kiếm, xuất CSV).

---

## Công nghệ sử dụng

| Tầng | Công nghệ chính |
| :--- | :--- |
| **Frontend** | React 19, React Router 7 (`React.lazy` code-splitting), Vite 6, `maplibre-gl` (TrackAsia Map Picker), `html5-qrcode`, `qrcode`, CSS chuẩn hóa nhận diện KMA |
| **Backend** | Python 3.12, FastAPI, Uvicorn, SQLAlchemy 2, PyMySQL, Pydantic v2, PyJWT, `bcrypt` trực tiếp |
| **AI & Xử lý tệp** | `onnxruntime` (CPU), `opencv-python-headless`, `numpy`, Pillow (thumbnail Lanczos), `openpyxl` + `defusedxml` |
| **Cơ sở dữ liệu** | MySQL 8.0 (`utf8mb4`), 16 bảng ORM chuẩn hóa 3NF + composite & media authorization indexes tối ưu truy vấn |

---

## Cấu trúc Dự án

```text
KMA Hub/
├── README.md
├── .gitattributes                      # Chuẩn hóa xuống dòng LF toàn repo
├── .editorconfig                       # Quy chuẩn thụt lề & mã hóa UTF-8
├── .gitignore                          # Tự loại trừ .env, ảnh nhạy cảm (faces/evidences/attendance) và seed nội bộ
├── .gitignore.production.example       # Mẫu .gitignore nghiêm ngặt khi công khai/triển khai Production
├── docker-compose.yml                  # Triển khai Production 3 dịch vụ (MySQL 8.0 + FastAPI + Nginx)
├── package.json                        # Script đồng bộ dev / tunnel / build / test từ thư mục gốc
├── deploy/
│   └── nginx.conf                      # Cấu hình Nginx Production (CSP, security headers, proxy /api/, SPA fallback)
├── scripts/
│   ├── dev.mjs                         # Bộ điều phối chạy song song Backend + Frontend cục bộ
│   └── start_tunnel_backend.mjs        # Khởi chạy Backend + Cloudflare HTTPS Tunnel (Named / Quick)
│
├── frontend/                           # Ứng dụng React + Vite (SPA)
│   ├── .env.example
│   ├── eslint.config.js                # Cấu hình ESLint kiểm tra cú pháp & no-undef
│   ├── vercel.json                     # SPA rewrite & HTTP security headers cho Vercel
│   ├── Dockerfile                      # Multi-stage build Node -> Nginx
│   ├── package.json
│   ├── vite.config.js                  # Proxy /api & /uploads -> 127.0.0.1:8000 (tiêm dev CSP chỉ khi vite dev)
│   ├── public/images/                  # Logo & ảnh tĩnh
│   └── src/
│       ├── core/                       # api.js, config.js, dataStore.js, listUtils.js
│       ├── hooks/                      # useLiveClock.js, useTableSelection.js
│       ├── context/                    # AuthContext, NotificationContext, FeedbackContext
│       ├── routes/AppRouter.jsx        # Phân tuyến 3 vai trò + React.lazy code-splitting
│       ├── layouts/                    # DashboardSidebarLayout, StudentLayout, BtcLayout, AdminLayout
│       ├── components/                 # Modal, Pagination, BulkSelectionBar, BtcEventContextBar, ProtectedImage, TrackAsiaMapPicker...
│       ├── styles/                     # base.css, components.css, layouts.css, pages.css
│       └── pages/
│           ├── auth/                   # LoginPage
│           ├── common/                 # AccountInfoPage, ActivityLogsPage, ForbiddenPage, NotFoundPage
│           ├── student/                # Home, MyEvents, EventDetail, Attendance, History, Makeup
│           ├── btc/                    # Dashboard, Events, EventCreate, Registrants, Attendance, KioskQr, Reports
│           └── admin/                  # Dashboard, Users (+users/ modals), Events, Categories, Locations, AuditLogs, System (+system/ panels)
│
├── backend/                            # API Server (Python FastAPI)
│   ├── .env.example
│   ├── Dockerfile
│   ├── ruff.toml                       # Quy chuẩn lint & format Python (Ruff)
│   ├── requirements.txt
│   ├── models/                         # Chứa 3 mô hình ONNX: det_500m.onnx, w600k_mbf.onnx, minifasnet_v2.onnx
│   ├── uploads/                        # Ảnh tải lên (banners công khai; faces/evidences/attendance bảo mật; .thumbs/)
│   ├── tests/                          # Bộ kiểm thử bảo mật, chống gian lận & nghiệp vụ (unittest / pytest)
│   ├── scripts/
│   │   ├── download_models.py          # Tải tự động 3 mô hình ONNX chính thức
│   │   ├── cleanup_stale_data.py       # Dọn dẹp nonce hết hạn, thông báo cũ & ảnh banner mồ côi (--dry-run / --execute)
│   │   ├── dump_seed_data.py           # Xuất dữ liệu seed phục vụ sao lưu/kiểm thử
│   │   ├── migrate_kiosk_liveness.py   # Migration không mất dữ liệu cho Kiosk QR, Liveness & attempt_count
│   │   ├── migrate_audit_login_history.py # Migration bảng login_history & cột audit_logs.event_id (FK + index)
│   │   └── migrate_indexes_perf.py     # Migration bổ sung composite & media authorization indexes MySQL
│   └── app/
│       ├── main.py                     # Khởi tạo FastAPI, CORS, ASGI streaming body-size guard (DB pre-auth) & security headers
│       ├── core/                       # config.py, database.py, security.py, dependencies.py, time_utils.py
│       ├── models/models.py            # Khai báo 16 bảng SQLAlchemy ORM
│       ├── schemas/schemas.py          # Pydantic request/response schemas
│       ├── routers/                    # auth, events, attendance, makeup, btc, admin (+admin_modules/), notifications, media
│       └── services/                   # face_ai, kiosk_qr, gps_geofence, time_engine, uploads, event_helpers, excel_report_service, rate_limiter, login_history_service, system_config_service
│
├── database/
│   ├── schema.sql                      # Script khởi tạo cấu trúc 16 bảng MySQL
│   ├── seed_data_public_clean.sql      # Dữ liệu mẫu sạch công khai (KHÔNG chứa PII/sinh trắc học thật, bắt buộc đổi MK)
│   └── seed_data.sql                   # (Tùy chọn cục bộ, đã gitignore) Dữ liệu demo nội bộ
│
└── docs/                               # Tài liệu thiết kế, ERD & API contract
```

---

## Cơ chế Bảo mật & Tối ưu đã tích hợp

- **Xác thực & Phiên làm việc**: JWT kèm `jti` + `token_version` — hỗ trợ thu hồi tức thì phiên hiện tại qua `POST /api/auth/logout` (denylist `jti` phía máy chủ) và thu hồi toàn bộ thiết bị qua `POST /api/auth/logout-all` / đổi hoặc đặt lại mật khẩu / khóa / hạ quyền; chặn cứng phía Backend (`HTTP 403`) với tài khoản chưa đổi mật khẩu mặc định (`must_change_password = True`), kể cả quyền truy cập `/api/media/*` (chỉ cho phép xem ảnh khuôn mặt của chính mình).
- **Chống brute-force & giả mạo IP**: Bộ giới hạn trượt dùng chung (`SlidingWindowLimiter`) theo IP, `(IP, tài khoản)` (chuẩn hóa theo `user.id` để chặn chia nhỏ hạn mức bằng username/email/MSSV) và giới hạn dồn theo từng tài khoản; giới hạn tốc độ tạo sự kiện, tải banner, gửi phiên điểm danh và đơn điểm danh bù; chỉ đọc `X-Forwarded-For` khi peer IP nằm trong `TRUSTED_PROXY_IPS`.
- **Chống DoS & Tấn công tệp tin**: Middleware ASGI đếm byte theo luồng (chặn cả `Transfer-Encoding: chunked` vượt ngưỡng) và xác thực trạng thái tài khoản/JWT (`jti` & `token_version`) trực tiếp từ MySQL trước khi mở hạn mức tải lên >64KB; kiểm tra magic bytes, chặn decompression bomb (`<= 16MP`, `<= 4096×4096px`) và **mã hóa lại toàn bộ ảnh tải lên bằng Pillow** (`ImageOps.exif_transpose`) để xóa sạch EXIF GPS/thiết bị và dữ liệu nối đuôi; ràng buộc đường dẫn đọc ảnh nội bộ trong `UPLOAD_ROOT` / `FRONTEND_PUBLIC_DIR`; giải nén `.zip` qua file tạm trên đĩa có kiểm soát tổng dung lượng giải nén; cài `defusedxml` bảo vệ `openpyxl`; tách CSP Production nghiêm ngặt khỏi dev origins (`vite.config.js` + `deploy/nginx.conf`).
- **Chống gian lận điểm danh**: Nonce 1 lần dùng bắt buộc cho cả `kiosk_qr` và `gps_only`; kiểm tra hợp lệ ảnh tải lên trước khi trừ lượt thử (`attempt_count`), đồng bộ `remaining_attempts` chính xác khi làm mới phiên; chống dùng lại ảnh selfie bằng SHA-256 + perceptual dHash 64-bit; chốt `consumed_at` nguyên tử kèm khóa hàng `EventRegistration` chống race condition; chỉ **Quản trị viên** mới được duyệt ngoại lệ bản ghi đã bị hệ thống chống gian lận đánh dấu `INVALID`; chặn chỉnh sửa hoặc duyệt bổ sung trên sự kiện đã hủy; kiểm tra hướng quay đầu có dấu `TRÁI`/`PHẢI`; phục vụ ảnh nhạy cảm qua `/api/media/{category}/{filename}` có kiểm tra RBAC trước kiểm tra tồn tại tệp.
- **Hiệu năng**: Batch serialization khử truy vấn N+1 (`serialize_events_batch`), SQL `GROUP BY` + smart polling cho Kiosk QR, 4 index chuyên dụng cho đường dẫn ảnh bảo mật (`student_face_profiles.image_url`, `attendances.captured_image_url`, `attendances.frame2_image_url`, `makeup_evidences.image_url`), `deferred()` cho cột vector JSON trên bảng `users`, bộ nhớ đệm LRU cho vector khuôn mặt, và `React.lazy()` code-splitting.

---

## Hướng dẫn Cài đặt & Khởi chạy

### Yêu cầu môi trường
- **MySQL 8.0+** đang chạy (mặc định `localhost:3306`)
- **Python 3.12** (khuyến nghị `3.12.x` để tương thích ổn định với `onnxruntime` và `opencv-python-headless`)
- **Node.js 18+** & `npm`

### Bước 1 — Khởi tạo Cơ sở dữ liệu MySQL
Mở MySQL client và chạy lần lượt file cấu trúc bảng và file dữ liệu mẫu công khai sạch:
```sql
SOURCE database/schema.sql;
SOURCE database/seed_data_public_clean.sql;
```
*(Nếu chạy bản demo nội bộ cục bộ có sẵn file `database/seed_data.sql`, có thể nạp thay thế cho `seed_data_public_clean.sql`.)*

### Bước 2 — Cài đặt Backend, cấu hình `.env` & tải mô hình AI ONNX
```bash
cd backend

# 1. Tạo môi trường ảo Python 3.12
python -m venv .venv

# Windows PowerShell:
.\.venv\Scripts\Activate.ps1
# Linux / macOS:
# source .venv/bin/activate

# 2. Cài thư viện phụ thuộc
pip install -r requirements.txt

# 3. Tạo file môi trường từ mẫu (sửa DB_PASSWORD và tạo JWT_SECRET ngẫu nhiên >= 32 ký tự)
cp .env.example .env

# 4. Chạy các migration bổ sung (an toàn, chạy lại nhiều lần không mất dữ liệu)
python scripts/migrate_kiosk_liveness.py
python scripts/migrate_audit_login_history.py
python scripts/migrate_indexes_perf.py

# 5. Tải 3 mô hình ONNX (SCRFD 500M, ArcFace MobileFaceNet, MiniFASNetV2) vào backend/models/
python scripts/download_models.py
```

> **Lưu ý tạo `JWT_SECRET` nhanh:**
> ```bash
> python -c "import secrets; print(secrets.token_urlsafe(48))"
> ```

### Bước 3 — Cài đặt Frontend
```bash
cd frontend
cp .env.example .env
npm install
```

### Bước 4 — Khởi chạy Hệ thống
- **Cách 1 (Khuyên dùng — chạy cả Backend & Frontend cục bộ trong 1 lệnh từ thư mục gốc):**
  ```bash
  npm run dev
  ```
- **Cách 2 (Mở Backend qua Cloudflare HTTPS Tunnel để kết nối với Frontend triển khai trên Vercel/điện thoại):**
  ```bash
  npm run tunnel
  ```
- **Cách 3 (Chạy riêng từng dịch vụ):**
  - Backend: `npm run dev:backend`
  - Frontend: `npm run dev:frontend`
- **Build bản Production cho Frontend:**
  ```bash
  npm run build
  ```

### Địa chỉ truy cập cục bộ
- **Ứng dụng web:** `http://127.0.0.1:5173`
- **API Health Check:** `http://127.0.0.1:8000/api/health`
- **Swagger UI (chỉ bật khi `APP_ENV=development`):** `http://127.0.0.1:8000/api/docs`

---

## Quy chuẩn Nhập liệu hàng loạt (Admin)

### 1. File Excel (`.xlsx`) / CSV nhập tài khoản
Tải trực tiếp file mẫu chuẩn ngay tại giao diện **Quản lý tài khoản → Nhập từ Excel / CSV**. Dòng 1 là tiêu đề, dữ liệu từ dòng 2 gồm 5 cột:

| Cột | Nội dung | Ghi chú |
| :---: | :--- | :--- |
| **A** | `MSSV / Tên đăng nhập` | Bắt buộc. Tự tạo email `<mssv>@actvn.edu.vn` và sinh mật khẩu tạm ngẫu nhiên (trả danh sách `created_credentials` cho Admin, bắt buộc đổi ở lần đăng nhập đầu). |
| **B** | `Họ và tên` | Bắt buộc. |
| **C** | `Lớp niên chế` | Ví dụ: `CT9A`, `AT20B`. |
| **D** | `Khoa / Đơn vị` | Ví dụ: `An toàn thông tin`, `Công nghệ thông tin`, `Điện tử viễn thông`. |
| **E** | `Vai trò` | Tùy chọn (`student` hoặc `btc`; bỏ trống mặc định là `student`; không cho tạo `admin` qua nhập hàng loạt). |

### 2. Tải ảnh khuôn mặt sinh viên hàng loạt
- Đặt tên từng file ảnh trùng với **Mã sinh viên** (không phân biệt hoa/thường), ví dụ: `CT090236.jpg`, `AT180123.png`, `DT070011.webp`.
- Admin có thể chọn nhiều ảnh cùng lúc, chọn cả thư mục, hoặc nén thành file `.zip` (tối đa 500MB) tại mục **Hệ thống & Face AI → Nhập ảnh hàng loạt**.

---

## Chính sách Mật khẩu Mặc định & Lưu ý Triển khai Production

### Chính sách cấp/đặt lại mật khẩu thủ công (Admin)
| Vai trò | Khi tạo thủ công (bỏ trống MK) hoặc Đặt lại MK | Yêu cầu đăng nhập đầu tiên |
| :--- | :--- | :--- |
| **Sinh viên (`student`)** | Trùng **Mã sinh viên** viết hoa (ví dụ `AT180123`) | Bắt buộc đổi mật khẩu (`must_change_password = True`) |
| **Ban Tổ Chức (`btc`)** | Sinh mật khẩu tạm ngẫu nhiên (`secrets.token_urlsafe(9)`), hiển thị 1 lần cho Admin | Bắt buộc đổi mật khẩu (`must_change_password = True`) |
| **Quản trị viên (`admin`)** | Sinh mật khẩu tạm ngẫu nhiên (`secrets.token_urlsafe(9)`), hiển thị 1 lần cho Admin | Bắt buộc đổi mật khẩu (`must_change_password = True`) |

### Kiểm thử tự động (Backend Security & Anti-Cheat)
Chạy bộ kiểm thử tự động tích hợp sẵn (tự tạo và dọn sạch bản ghi tạm sau mỗi test case):
```bash
cd backend
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
# Hoặc nếu đã cài pytest:
# pytest -v tests/
```

### Triển khai Production bằng Docker Compose & Nginx
Dự án cung cấp sẵn `backend/Dockerfile`, `frontend/Dockerfile`, `deploy/nginx.conf` (tích hợp CSP Production, security headers, proxy `/api/` và SPA fallback) và `docker-compose.yml`:
```bash
# Tạo file .env ở thư mục gốc chứa DB_ROOT_PASSWORD, DB_PASSWORD, JWT_SECRET, CORS_ORIGINS
docker compose up -d --build
```

### Tài khoản mẫu trong `database/seed_data_public_clean.sql`
Tất cả 5 tài khoản mẫu sạch (`admin`, `btc_doantruong`, `clb_ai_kma`, `sv_demo_01`, `sv_demo_02`) đều có `must_change_password = 1` và mật khẩu khởi tạo ghi rõ ở phần đầu file `database/seed_data_public_clean.sql`.

### Checklist trước khi triển khai Production
1. Đặt `APP_ENV=production` trong `backend/.env` (tự động tắt `/api/docs`, `/api/redoc`, `/api/openapi.json`).
2. Dùng `JWT_SECRET` ngẫu nhiên tối thiểu 32 ký tự và đổi toàn bộ mật khẩu tài khoản mẫu.
3. Cấu hình chính xác `CORS_ORIGINS` theo domain thật (tuyệt đối không dùng `*`) và khai báo `TRUSTED_PROXY_IPS` nếu chạy sau Nginx/Caddy (kèm HTTPS/TLS bắt buộc để trình duyệt cấp quyền Camera & GPS trên điện thoại).
4. Giữ `ALLOW_DEMO_FACE_AUTO_PASS=false`; cân nhắc bật `BLOCK_DESKTOP_ATTENDANCE=true` nếu muốn chỉ cho phép điểm danh từ thiết bị di động.
5. Kiểm tra `.gitignore` / `.gitignore.production.example` để đảm bảo không đẩy `database/seed_data.sql` hay ảnh nhạy cảm (`faces/`, `evidences/`, `attendance/`) lên kho mã nguồn công khai.
