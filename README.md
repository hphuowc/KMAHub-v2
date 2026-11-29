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
- **Quản lý & Xuất bản sự kiện**: Tạo/chỉnh sửa sự kiện, chọn danh mục (tự đồng bộ khung ĐRL), địa điểm GPS, chế độ điểm danh (`kiosk_qr` / `gps_only`), bật/tắt điểm danh giữa giờ (`midcheck`), đóng/mở đăng ký, và xóa sự kiện an toàn (chặn xóa sự kiện đang diễn ra hoặc đã phát sinh dữ liệu điểm danh/ĐRL).
- **Màn hình chiếu Kiosk QR toàn màn hình (`/btc/events/:eventId/kiosk`)**: Hiển thị mã QR động 5 giây, đồng hồ đếm ngược, nút mở/đóng nhanh pha điểm danh (`Check-in`, `Giữa giờ`, `Check-out`) và thống kê hội trường thời gian thực.
- **Giám sát điểm danh & Duyệt bù**: So sánh trực quan 3 ảnh song song (**Ảnh hồ sơ – Ảnh chính diện – Ảnh quay đầu**), duyệt/từ chối ngoại lệ và đơn điểm danh bù, lọc theo pha/trạng thái/tháng/năm, xuất báo cáo CSV/Excel.

### 3. Phân hệ Quản trị viên (`/admin/*`)
- **Quản lý tài khoản & Nhập hàng loạt Excel/CSV**: Cấp tài khoản, sửa, đặt lại mật khẩu (bắt buộc đổi khi đăng nhập lần đầu), khóa/mở khóa, xóa; tải file mẫu `.xlsx`/`.csv` và nhập hàng loạt tới 2.000 tài khoản.
- **Quản lý ảnh khuôn mặt sinh viên 1:1 & Nhập hàng loạt**: Tải ảnh lẻ hoặc tải hàng loạt nhiều ảnh / thư mục / file `.zip` (tối đa 500MB) đặt tên `<MSSV>.jpg/png/webp` — tự đối chiếu MSSV, kiểm tra khuôn mặt & trích xuất vector ArcFace 512-D, đồng bộ avatar sinh viên và trả báo cáo chi tiết từng tệp.
- **Giám sát & Hậu kiểm sự kiện toàn trường**: Kiểm tra chi tiết, tạm khóa/mở khóa sự kiện vi phạm (tự chặn BTC chỉnh sửa, cấp QR hay duyệt ĐRL trên sự kiện bị khóa), và xóa sự kiện chưa diễn ra / sự kiện demo chưa có dữ liệu điểm danh.
- **Danh mục, Địa điểm GPS, Cấu hình AI & Nhật ký hệ thống**: CRUD danh mục ĐRL & tọa độ GPS, cấu hình ngưỡng Face AI (50%–60%) và khung thời gian, theo dõi nhật ký thao tác của cả Admin/BTC/Sinh viên cùng lịch sử phiên đăng nhập toàn hệ thống (lọc vai trò, trạng thái, tháng/năm, tìm kiếm, xuất CSV).

---

## Công nghệ sử dụng

| Tầng | Công nghệ chính |
| :--- | :--- |
| **Frontend** | React 19, React Router 7 (`React.lazy` code-splitting), Vite 6, `html5-qrcode`, `qrcode`, CSS chuẩn hóa nhận diện KMA |
| **Backend** | Python 3.12, FastAPI, Uvicorn, SQLAlchemy 2, PyMySQL, Pydantic v2, PyJWT, Passlib (`bcrypt`) |
| **AI & Xử lý tệp** | `onnxruntime` (CPU), `opencv-python-headless`, `numpy`, Pillow (thumbnail Lanczos), `openpyxl` + `defusedxml` |
| **Cơ sở dữ liệu** | MySQL 8.0 (`utf8mb4`), 13 bảng ORM chuẩn hóa + composite indexes tối ưu truy vấn |

---

## Cấu trúc Dự án

```text
KMA Hub/
├── README.md
├── package.json                        # Script chạy đồng bộ dev/build từ thư mục gốc
├── start_all.bat                       # Khởi chạy nhanh cả Backend & Frontend trên Windows
├── start_backend.bat                   # Khởi chạy nhanh Backend (ưu tiên backend/.venv Python 3.12)
├── start_frontend.bat                  # Khởi chạy nhanh Frontend (Vite)
├── scripts/
│   └── dev.mjs                         # Bộ điều phối chạy song song Backend + Frontend
│
├── frontend/                           # Ứng dụng React + Vite (SPA)
│   ├── .env.example
│   ├── package.json
│   ├── vite.config.js                  # Proxy /api & /uploads -> 127.0.0.1:8000 (timeout 10 phút cho ZIP lớn)
│   ├── public/images/                  # Logo & ảnh tĩnh
│   └── src/
│       ├── core/                       # api.js, config.js, dataStore.js
│       ├── context/                    # AuthContext, NotificationContext, FeedbackContext
│       ├── routes/AppRouter.jsx        # Phân tuyến 3 vai trò + React.lazy code-splitting
│       ├── layouts/                    # StudentLayout, BtcLayout, AdminLayout
│       ├── components/                 # Modal, Pagination, ProtectedImage, NotificationPopover, MonthYearFilter...
│       ├── styles/                     # base.css, components.css, layouts.css, pages.css
│       └── pages/
│           ├── auth/                   # LoginPage
│           ├── common/                 # AccountInfoPage, ForbiddenPage, NotFoundPage
│           ├── student/                # Home, MyEvents, EventDetail, Attendance, History, Makeup
│           ├── btc/                    # Dashboard, Events, EventCreate, Registrants, Attendance, KioskQr, Reports
│           └── admin/                  # Dashboard, Users, Events, Categories, Locations, AuditLogs, System
│
├── backend/                            # API Server (Python FastAPI)
│   ├── .env.example
│   ├── requirements.txt
│   ├── models/                         # Chứa 3 mô hình ONNX: det_500m.onnx, w600k_mbf.onnx, minifasnet_v2.onnx
│   ├── uploads/                        # Ảnh tải lên (banners công khai; faces/evidences/attendance bảo mật; .thumbs/)
│   ├── scripts/
│   │   ├── download_models.py          # Tải tự động 3 mô hình ONNX chính thức
│   │   ├── migrate_kiosk_liveness.py   # Migration không mất dữ liệu cho Kiosk QR, Liveness & attempt_count
│   │   ├── migrate_audit_login_history.py # Migration bảng login_history & mở rộng audit_logs
│   │   └── migrate_indexes_perf.py     # Migration bổ sung composite indexes MySQL
│   └── app/
│       ├── main.py                     # Khởi tạo FastAPI, CORS, ASGI streaming body-size guard & security headers
│       ├── core/                       # config.py, database.py, security.py, dependencies.py, time_utils.py
│       ├── models/models.py            # Khai báo 13 bảng SQLAlchemy ORM
│       ├── schemas/schemas.py          # Pydantic request/response schemas
│       ├── routers/                    # auth, events, attendance, makeup, btc, admin, notifications, media
│       └── services/                   # face_ai, kiosk_qr, gps_geofence, time_engine, uploads, event_helpers, login_history_service, system_config_service
│
├── database/
│   ├── schema.sql                      # Script khởi tạo cấu trúc bảng MySQL
│   └── seed_data.sql                   # Dữ liệu mẫu ban đầu
│
└── docs/                               # Tài liệu thiết kế, ERD & API contract
```

---

## Cơ chế Bảo mật & Tối ưu đã tích hợp

- **Xác thực & Phiên làm việc**: JWT kèm `token_version` (thu hồi phiên tức thì khi đổi mật khẩu hoặc bấm đăng xuất tất cả thiết bị); chặn cứng phía Backend (`HTTP 403`) với tài khoản chưa đổi mật khẩu mặc định (`must_change_password = True`).
- **Chống brute-force & giả mạo IP**: Giới hạn thử sai theo IP, `(IP, tài khoản)` và độc lập theo từng tài khoản; chỉ đọc `X-Forwarded-For` khi peer IP nằm trong danh sách `TRUSTED_PROXY_IPS`.
- **Chống DoS & Tấn công tệp tin**: Middleware ASGI đếm byte theo luồng (chặn cả `Transfer-Encoding: chunked` vượt ngưỡng); kiểm tra magic bytes & chặn ảnh decompression bomb (`<= 16MP`, `<= 4096×4096px`); giải nén `.zip` qua file tạm trên đĩa, lọc MSSV trước khi giải nén và cộng dồn dung lượng giải nén thực tế; cài `defusedxml` bảo vệ `openpyxl`; đẩy băm `bcrypt` hàng loạt & ONNX sang `run_in_threadpool`.
- **Chống gian lận điểm danh**: Nonce 1 lần dùng bắt buộc cho cả `kiosk_qr` và `gps_only`; tăng `attempt_count` và chốt `consumed_at` nguyên tử kèm khóa hàng `EventRegistration` chống race condition; kiểm tra hướng quay đầu có dấu `TRÁI`/`PHẢI`; phục vụ ảnh nhạy cảm qua `/api/media/{category}/{filename}` có kiểm tra RBAC trước kiểm tra tồn tại tệp.
- **Hiệu năng**: Batch serialization khử truy vấn N+1 (`serialize_events_batch`), SQL `GROUP BY` + smart polling cho Kiosk QR, `deferred()` cho cột vector JSON trên bảng `users`, bộ nhớ đệm LRU cho vector khuôn mặt, và `React.lazy()` code-splitting (chunk JS khởi tạo chỉ ~299 KB / ~95 KB gzip).

---

## Hướng dẫn Cài đặt & Khởi chạy

### Yêu cầu môi trường
- **MySQL 8.0+** đang chạy (mặc định `localhost:3306`)
- **Python 3.12** (khuyến nghị `3.12.x` để tương thích ổn định với `onnxruntime` và `opencv-python-headless`)
- **Node.js 18+** & `npm`

### Bước 1 — Khởi tạo Cơ sở dữ liệu MySQL
Mở MySQL client và chạy lần lượt 2 file khởi tạo:
```sql
SOURCE database/schema.sql;
SOURCE database/seed_data.sql;
```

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
- **Cách 1 (Khuyên dùng — chạy cả Backend & Frontend trong 1 lệnh từ thư mục gốc):**
  ```bash
  npm run dev
  ```
  *(Hoặc nhấp đúp `start_all.bat` trên Windows.)*
- **Cách 2 (Chạy riêng từng dịch vụ):**
  - Backend: `cd backend && .\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload`
  - Frontend: `cd frontend && npm run dev`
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
| **A** | `MSSV / Tên đăng nhập` | Bắt buộc. Tự tạo email `<mssv>@actvn.edu.vn` và mật khẩu mặc định trùng MSSV (ép đổi ở lần đăng nhập đầu). |
| **B** | `Họ và tên` | Bắt buộc. |
| **C** | `Lớp niên chế` | Ví dụ: `CT9A`, `AT20B`. |
| **D** | `Khoa / Đơn vị` | Ví dụ: `An toàn thông tin`, `Công nghệ thông tin`, `Điện tử viễn thông`. |
| **E** | `Vai trò` | Tùy chọn (`student`, `btc`, `admin`; bỏ trống mặc định là `student`). |

### 2. Tải ảnh khuôn mặt sinh viên hàng loạt
- Đặt tên từng file ảnh trùng với **Mã sinh viên** (không phân biệt hoa/thường), ví dụ: `CT090236.jpg`, `AT180123.png`, `DT070011.webp`.
- Admin có thể chọn nhiều ảnh cùng lúc, chọn cả thư mục, hoặc nén thành file `.zip` (tối đa 500MB) tại mục **Hệ thống & Face AI → Nhập ảnh hàng loạt**.

---

## Tài khoản mẫu & Lưu ý Triển khai Production

### Tài khoản mẫu mặc định (dữ liệu seed)
| Vai trò | Tên đăng nhập | Mật khẩu |
| :--- | :--- | :---: |
| **Quản trị viên (Admin)** | `admin` *(hoặc `admin@actvn.edu.vn`)* | `123456` |
| **Ban Tổ Chức (BTC)** | `btc_doantruong` *(hoặc `btc_doantruong@actvn.edu.vn`)* | `123456` |
| **Sinh viên** | Mã sinh viên (ví dụ `CT090236`) | Theo dữ liệu seed / MSSV |

### Checklist trước khi triển khai Production
1. Đặt `APP_ENV=production` trong `backend/.env` (tự động tắt `/api/docs`, `/api/redoc`, `/api/openapi.json`).
2. Dùng `JWT_SECRET` ngẫu nhiên tối thiểu 32 ký tự và đổi toàn bộ mật khẩu tài khoản mẫu.
3. Cấu hình chính xác `CORS_ORIGINS` theo domain thật (tuyệt đối không dùng `*`) và khai báo `TRUSTED_PROXY_IPS` nếu chạy sau Nginx/Caddy (kèm HTTPS/TLS bắt buộc để trình duyệt cấp quyền Camera & GPS trên điện thoại).
4. Giữ `ALLOW_DEMO_FACE_AUTO_PASS=false`; cân nhắc bật `BLOCK_DESKTOP_ATTENDANCE=true` nếu muốn chỉ cho phép điểm danh từ thiết bị di động.
