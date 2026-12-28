# KMA Hub

Nền tảng quản lý sự kiện, điểm danh chống gian lận và tổng hợp điểm rèn luyện (ĐRL) cho sinh viên **Học viện Kỹ thuật Mật mã (KMA)**.

- **Trang web:** https://kmahub.id.vn
- **Tài liệu API:** [docs/api-contract.md](docs/api-contract.md)

---

## Tính năng chính

### Sinh viên
- Duyệt sự kiện, lọc theo danh mục/trạng thái, xem trang công khai (`/events/:eventId`) và thêm lịch (`.ics`, Google Calendar).
- Tự động kiểm tra trùng lịch khi đăng ký; hỗ trợ **danh sách chờ (Waitlist)** tự động đôn lên khi có chỗ trống.
- Điểm danh bằng **QR động hội trường** hoặc **GPS ngoài trời** kết hợp xác thực khuôn mặt 2 bước (chính diện + quay đầu), hỗ trợ 2 lượt (Check-in / Check-out) hoặc 3 lượt (có Giữa giờ).
- Gửi đơn điểm danh bù kèm ảnh minh chứng, theo dõi lịch sử tham gia, tổng ĐRL theo học kỳ, lịch sử đăng nhập và quản lý phiên thiết bị.

### Ban Tổ Chức (BTC)
- Quản lý sự kiện dùng chung giữa các tài khoản BTC (đồng bộ trực tiếp, ghi nhật ký theo từng người thao tác).
- Tạo, chỉnh sửa, nhân bản sự kiện, ghim vị trí & bán kính GPS trên bản đồ, bật/tắt điểm danh giữa giờ.
- Màn hình chiếu **Kiosk QR** xoay vòng 7 giây kèm bảng mở/đóng nhanh từng phiên điểm danh.
- Quản lý danh sách đăng ký & hàng chờ, gửi thông báo nhanh cho sinh viên sự kiện, duyệt điểm danh/đơn bù (lẻ & hàng loạt).
- Báo cáo ĐRL theo học kỳ, thống kê chuyên sâu (xu hướng theo tháng, Khoa/Khóa/Lớp, tỷ lệ vắng mặt) và xuất Excel `.xlsx`.

### Quản trị viên (Admin)
- Quản lý tài khoản (tạo lẻ, nhập hàng loạt từ Excel/CSV tối đa 2.000 dòng, khóa/mở khóa, phân quyền, đặt lại mật khẩu dùng 1 lần).
- Xuất danh sách tài khoản theo Lớp/Khóa/Khoa hoặc danh sách chọn (`.xlsx` / `.csv`) kèm mật khẩu bàn giao cho tài khoản chưa kích hoạt.
- Tải ảnh khuôn mặt gốc cho sinh viên (ảnh lẻ, nhiều ảnh, thư mục hoặc tệp `.zip`).
- Hậu kiểm sự kiện, quản lý danh mục, địa điểm GPS, banner trang chủ, cấu hình hệ thống (ngưỡng khuôn mặt, bán kính/sai số GPS, mốc học kỳ) và nhật ký hoạt động toàn hệ thống.

---

## Công nghệ

- **Frontend:** React 19, React Router 7, Vite 6, MapLibre GL, `html5-qrcode`, `qrcode`, `fflate`
- **Backend:** Python 3.12, FastAPI, Uvicorn, SQLAlchemy 2, Pydantic v2, PyJWT, `bcrypt`, `cryptography`
- **Nhận diện khuôn mặt (chạy cục bộ):** ONNX Runtime (`det_500m.onnx`, `w600k_mbf.onnx`, `minifasnet_v2.onnx`), OpenCV, Pillow
- **Cơ sở dữ liệu & Triển khai:** MySQL 8.0, Docker Compose, Nginx, Vercel, Cloudflare Tunnel

---

## Cấu trúc thư mục

```text
├── backend/              # API FastAPI, Face AI ONNX, migrations, unit tests
├── frontend/             # SPA React + Vite
├── database/             # Schema MySQL & dữ liệu khởi tạo sạch
├── deploy/               # Cấu hình Nginx production
├── docs/                 # Đặc tả API
├── scripts/              # Script chạy dev & Cloudflare Tunnel
└── docker-compose.yml    # Triển khai MySQL + Backend + Nginx
```

---

## Cài đặt & Chạy cục bộ

### Yêu cầu
- MySQL 8.0+
- Python 3.12+
- Node.js 18+

### 1. Khởi tạo cơ sở dữ liệu
```sql
SOURCE database/schema.sql;
SOURCE database/seed_data_public_clean.sql;
```

### 2. Cấu hình Backend
```bash
cd backend
python -m venv .venv
# Windows PowerShell: .\.venv\Scripts\Activate.ps1
# Linux / macOS:      source .venv/bin/activate

pip install -r requirements.txt
cp .env.example .env
```

Cập nhật các biến quan trọng trong `backend/.env` (`DB_PASSWORD`, `JWT_SECRET`, `INITIAL_PASSWORD_ENC_KEY`, `CORS_ORIGINS`), sau đó chạy migration và tải model ONNX:

```bash
python scripts/migrate_kiosk_liveness.py
python scripts/migrate_audit_login_history.py
python scripts/migrate_indexes_perf.py
python scripts/migrate_waitlist.py
python scripts/migrate_initial_password_enc.py
python scripts/download_models.py
```

### 3. Cấu hình Frontend
```bash
cd frontend
cp .env.example .env
npm install
```

### 4. Khởi chạy
Từ thư mục gốc của dự án:

```bash
npm run dev      # Chạy song song Backend (8000) và Frontend (5173)
npm run tunnel   # Chạy Backend kèm Cloudflare Tunnel
npm run build    # Build bản production cho Frontend
```

---

## Triển khai Production

### Docker Compose
Tạo tệp `.env` ở thư mục gốc với các biến `DB_ROOT_PASSWORD`, `DB_PASSWORD`, `JWT_SECRET`, `INITIAL_PASSWORD_ENC_KEY`, `CORS_ORIGINS`, sau đó chạy:

```bash
docker compose up -d --build
```

### Biến môi trường cần lưu ý
| Biến | Mô tả |
| :--- | :--- |
| `APP_ENV` | Đặt `production` khi chạy thật (tự tắt `/api/docs`, `/api/redoc`, `/api/openapi.json`). |
| `JWT_SECRET` | Khóa ký JWT (ngẫu nhiên, tối thiểu 32 ký tự). |
| `INITIAL_PASSWORD_ENC_KEY` | Khóa riêng (≥ 32 ký tự) mã hóa AES-256-GCM cho mật khẩu tạm chưa kích hoạt. |
| `CORS_ORIGINS` | Danh sách domain Frontend được phép gọi API (JSON array). |
| `TRUSTED_PROXY_IPS` | IP của reverse proxy/tunnel (vd `["127.0.0.1", "::1"]`) để ghi nhận đúng IP người dùng. |
| `VITE_API_BASE_URL` | Địa chỉ API cho Frontend (trong `frontend/.env`). |
| `VITE_TRACKASIA_API_KEY` | Khóa bản đồ TrackAsia riêng cho môi trường production (tùy chọn). |

---

## Kiểm thử & Bảo trì

```bash
# Chạy toàn bộ unit tests Backend
cd backend && .\.venv\Scripts\python.exe -m unittest discover -s tests -v

# Kiểm tra lint Frontend
cd frontend && npx eslint src --max-warnings 0

# Dọn token/nonce/thông báo cũ & ảnh mồ côi (thêm --execute để xóa thật)
cd backend && .\.venv\Scripts\python.exe scripts/cleanup_stale_data.py --dry-run
```
