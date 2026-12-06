# KMA Hub — API Contract & Quy Ước Giao Tiếp Frontend — Backend

Hệ thống API RESTful của **KMA Hub** xây dựng trên nền tảng **FastAPI (Python)** và **MySQL 8.0**, phục vụ đầy đủ các luồng nghiệp vụ Quản lý sự kiện, Điểm danh sinh trắc học **ONNX Face AI 512-D (InsightFace SCRFD 500M + ArcFace MobileFaceNet + MiniFASNetV2 + Active 2-Frame Head-Turn Liveness)**, **Kiosk QR xoay vòng 5 giây (HMAC-SHA256)**, Định vị **GPS Geofencing**, Báo cáo ĐRL `.xlsx` và Phê duyệt ngoại lệ / Điểm danh bù.

---

## 1. Thông Tin Chung

- **Base URL:** `http://127.0.0.1:8000/api` (hoặc `https://api.kmahub.id.vn/api`)
- **Tài liệu trực quan (chỉ bật ở `APP_ENV=development`):** `/api/docs`, `/api/redoc`
- **Tiêu chuẩn dữ liệu:** `application/json` (trừ endpoint tải tệp / camera dùng `multipart/form-data` và endpoint xuất báo cáo `.xlsx` trả `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`)
- **Xác thực:** Bearer JWT qua Header `Authorization: Bearer <access_token>` (kiểm tra `jti` denylist khi đăng xuất 1 phiên, `token_version` thu hồi toàn bộ thiết bị và cổng bắt buộc đổi mật khẩu lần đầu `must_change_password`).
- **Bảo vệ thân yêu cầu:** Các route tải lên `> 1 MB` yêu cầu Bearer Token hợp lệ đúng vai trò ngay tại ASGI middleware trước khi đọc multipart; yêu cầu chưa xác thực hoặc sai vai trò bị giới hạn ở `64 KB` (`413`).

---

## 2. Mã Trạng Thái HTTP (Status Codes)

| Mã | Ý nghĩa | Mô tả |
|:---|:---|:---|
| `200 OK` | Thành công | Yêu cầu được xử lý thành công |
| `400 Bad Request` | Dữ liệu / nghiệp vụ không hợp lệ | Ngoài khung giờ, GPS không hợp lệ, QR hết hạn, mật khẩu không đạt... |
| `401 Unauthorized` | Chưa xác thực | Thiếu token, token hết hạn hoặc phiên đã bị thu hồi (`jti` / `token_version`) |
| `403 Forbidden` | Không có quyền | Sai vai trò, sự kiện bị khóa, không có quyền duyệt `INVALID`, hoặc chưa đổi mật khẩu lần đầu |
| `404 Not Found` | Không tìm thấy | Bản ghi hoặc tài nguyên không tồn tại |
| `409 Conflict` | Xung đột trạng thái | Đã điểm danh, đã gửi đơn bù hoặc bản ghi đã được duyệt |
| `413 Payload Too Large` | Quá dung lượng | Tệp hoặc body vượt giới hạn cho phép |
| `422 Unprocessable Entity` | Sai định dạng Pydantic | Tham số vượt ngưỡng hợp lệ hoặc thiếu trường bắt buộc |
| `429 Too Many Requests` | Quá tần suất | Vượt giới hạn `SlidingWindowLimiter` chống brute-force / spam |

---

## 3. Danh Sách Các Nhóm API (82 Endpoints)

### 3.1. Hệ thống & Sức khỏe (System Health)
- `GET /`: Thông tin nhận diện dịch vụ.
- `GET /api/health`: Kiểm tra trạng thái API và kết nối MySQL thực (`SELECT 1`).

### 3.2. Nhóm Xác Thực (Authentication) — `/api/auth`
- `POST /api/auth/login`: Đăng nhập bằng MSSV, username hoặc email (rate-limit theo IP, `(IP, uid)` chuẩn hóa và giới hạn dồn theo tài khoản).
- `GET /api/auth/me`: Lấy hồ sơ tài khoản đang đăng nhập kèm trạng thái ảnh khuôn mặt 1:1.
- `POST /api/auth/change-password`: Đổi mật khẩu (rate-limit 5 lần sai / 5 phút), tự tăng `token_version` thu hồi phiên cũ và cấp token mới.
- `POST /api/auth/logout`: Đăng xuất phiên hiện tại và đưa `jti` vào denylist phía máy chủ.
- `POST /api/auth/logout-all`: Thu hồi toàn bộ JWT đang hoạt động trên mọi thiết bị (`token_version += 1`).
- `GET /api/auth/login-history`: Lịch sử phiên đăng nhập cá nhân cho cả 3 vai trò (`search`, `status`, `month`, `year`, `limit`).
- `GET /api/auth/my-audit-logs`: Nhật ký hoạt động cá nhân của người dùng hiện tại (`search`, `action_group`, `month`, `year`, `limit`).

### 3.3. Nhóm Sự Kiện (Events) — `/api/events`
- `GET /api/events/meta/catalog`: Trả danh mục sự kiện đang hoạt động, địa điểm chuẩn đang hoạt động và cấu hình banner trang chủ.
- `GET /api/events`: Danh sách sự kiện công khai (hỗ trợ `category_id`, `status`, `search`, `registered_only=true`).
- `GET /api/events/{event_id}`: Chi tiết sự kiện kèm lịch trình (`agendas`).
- `POST /api/events/{event_id}/register`: Sinh viên đăng ký tham gia sự kiện (khóa hàng `FOR UPDATE` chống vượt `max_seats`).
- `DELETE /api/events/{event_id}/register`: Sinh viên hủy đăng ký trước `registration_deadline`.

### 3.4. Nhóm Điểm Danh Sinh Trắc Học & Kiosk QR — `/api/attendance`
- `GET /api/attendance/window-config`: Trả cấu hình ngưỡng nhận diện, bán kính GPS, khung giờ điểm danh, Kiosk QR 5s, TTL nonce 25s và trạng thái 3 mô hình ONNX.
- `POST /api/attendance/session`: Khởi tạo phiên điểm danh 1 lần dùng (`session_nonce`, TTL 25s; xác thực Kiosk QR 5s HMAC-SHA256 nếu chế độ `kiosk_qr`).
- `POST /api/attendance/verify`: Xác thực điểm danh `multipart/form-data` (GPS + sai số GPS + 2 ảnh khuôn mặt ONNX SCRFD/ArcFace/MiniFASNetV2 + quay đầu + SHA-256/dHash chống replay; phân loại `VALID` / `RETRY` / `PENDING_REVIEW` / `INVALID`).
- `GET /api/attendance/my-summary`: Tổng hợp trạng thái các pha, đơn bù và ĐRL đạt được của sinh viên (dùng chung `evaluate_student_event_drl`).

### 3.5. Nhóm Điểm Danh Bù (Makeup Requests) — `/api/makeup`
- `POST /api/makeup/submit`: Nộp đơn điểm danh bù `multipart/form-data` (1–3 ảnh minh chứng, rate-limit 5 đơn / 10 phút, chống trùng ảnh SHA-256).
- `GET /api/makeup/my-requests`: Danh sách đơn điểm danh bù của sinh viên.

### 3.6. Nhóm Tệp Hình Ảnh Bảo Vệ (Protected Media) — `/api/media`
- `GET /api/media/{category}/{filename}`: Phục vụ ảnh nhạy cảm (`faces`, `evidences`, `attendance`) chỉ sau khi xác thực JWT, RBAC và quyền sở hữu bản ghi; hỗ trợ `?size=128|256|512` (thumbnail Lanczos) và `Cache-Control: private, no-store`.

### 3.7. Nhóm Nghiệp Vụ Ban Tổ Chức (BTC) — `/api/btc`

| Endpoint | Method | Chức năng |
|:---|:---:|:---|
| `/api/btc/dashboard` | `GET` | Thống kê KPI sự kiện, đăng ký, điểm danh hợp lệ & đơn bù chờ duyệt |
| `/api/btc/events` | `GET` / `POST` | Danh sách sự kiện BTC quản lý; tạo & xuất bản sự kiện mới (rate-limit 15 / 10 phút) |
| `/api/btc/events/upload-banner` | `POST` | Tải ảnh bìa sự kiện lên `/uploads/banners/` (rate-limit 20 / 5 phút, mã hóa lại xóa EXIF) |
| `/api/btc/events/bulk-action` | `POST` | Xóa / đóng / mở đăng ký hàng loạt sự kiện |
| `/api/btc/events/{event_id}` | `PUT` / `DELETE` | Cập nhật / xóa sự kiện (khóa trường lõi khi có điểm danh; chặn sửa sự kiện đã hủy/khóa) |
| `/api/btc/events/{event_id}/duplicate` | `POST` | Nhân bản sự kiện (kèm lịch trình, tự dịch thời gian sang khung sắp tới & sinh `kiosk_secret` mới) |
| `/api/btc/events/{event_id}/registration-toggle` | `PATCH` | Đóng / mở lại đăng ký sự kiện |
| `/api/btc/events/{event_id}/kiosk-token` | `GET` | Lấy mã Kiosk QR 5s HMAC-SHA256 & số liệu điểm danh trực tiếp tại hội trường |
| `/api/btc/events/{event_id}/phase-control` | `POST` | Mở/đóng nhanh phiên `CHECKIN` / `MIDCHECK` / `CHECKOUT` |
| `/api/btc/events/{event_id}/registrants` | `GET` | Danh sách sinh viên đăng ký kèm tiến độ điểm danh & ĐRL |
| `/api/btc/events/{event_id}/registrants/export` | `GET` | Xuất danh sách tham gia & ĐRL của sự kiện ra file **Excel `.xlsx`** |
| `/api/btc/reports/drl-summary` | `GET` | Tổng hợp ĐRL theo từng sinh viên (lọc `search`, `cohort`, `class_name`, `month`, `year`) |
| `/api/btc/reports/drl-summary/export` | `GET` | Xuất bảng tổng hợp ĐRL sinh viên ra file **Excel `.xlsx`** |
| `/api/btc/reports/events/export` | `GET` | Xuất báo cáo tổng quan sự kiện ra file **Excel `.xlsx`** |
| `/api/btc/attendance` | `GET` | Giám sát điểm danh theo thời gian thực |
| `/api/btc/attendance/bulk-review` | `POST` | Duyệt / từ chối hàng loạt bản ghi điểm danh (bản ghi `INVALID` chỉ Admin mới được duyệt) |
| `/api/btc/attendance/{attendance_id}/approve` | `POST` | Phê duyệt thủ công lượt điểm danh ngoại lệ (chặn BTC duyệt `INVALID`) |
| `/api/btc/attendance/{attendance_id}/reject` | `POST` | Từ chối lượt điểm danh ngoại lệ |
| `/api/btc/makeup` | `GET` | Danh sách đơn điểm danh bù thuộc sự kiện BTC quản lý |
| `/api/btc/makeup/bulk-review` | `POST` | Duyệt / từ chối hàng loạt đơn điểm danh bù |
| `/api/btc/makeup/{makeup_id}/review` | `POST` | Duyệt / từ chối đơn điểm danh bù lẻ |
| `/api/btc/activity-logs` | `GET` | Nhật ký hoạt động các sự kiện do BTC quản lý |

### 3.8. Nhóm Quản Trị Hệ Thống (Admin) — `/api/admin` *(tổ chức theo 5 module trong `routers/admin_modules/`)*

| Endpoint | Method | Chức năng |
|:---|:---:|:---|
| `/api/admin/dashboard` | `GET` | Thống kê tổng quan toàn Học viện & nhật ký gần nhất |
| `/api/admin/users` | `GET` / `POST` | Danh sách & tạo mới tài khoản người dùng |
| `/api/admin/users/import-template` | `GET` | Tải file Excel `.xlsx` mẫu nhập tài khoản hàng loạt |
| `/api/admin/users/import` | `POST` | Nhập hàng loạt tài khoản từ `.xlsx`/`.csv` (tối đa 2.000 dòng, sinh mật khẩu ngẫu nhiên) |
| `/api/admin/users/bulk-action` | `POST` | Khóa / mở khóa / xóa hàng loạt tài khoản |
| `/api/admin/users/{user_id}` | `PUT` / `DELETE` | Cập nhật / khóa / đổi vai trò / xóa tài khoản |
| `/api/admin/users/{user_id}/reset-password` | `POST` | Đặt lại mật khẩu (SV theo MSSV; BTC/Admin sinh ngẫu nhiên `token_urlsafe`) |
| `/api/admin/faces` | `GET` | Danh sách hồ sơ ảnh khuôn mặt 1:1 của sinh viên |
| `/api/admin/faces/{user_id}` | `POST` / `DELETE` | Gán/thay ảnh khuôn mặt 1:1 (trích xuất ArcFace 512-D) hoặc gỡ ảnh |
| `/api/admin/faces/bulk` | `POST` | Nhập hàng loạt ảnh khuôn mặt từ nhiều ảnh / thư mục / `.zip` (tối đa 500MB) |
| `/api/admin/faces/bulk-delete` | `POST` | Gỡ hàng loạt hồ sơ ảnh khuôn mặt sinh viên |
| `/api/admin/events` | `GET` | Giám sát toàn bộ sự kiện toàn trường |
| `/api/admin/events/bulk-action` | `POST` | Khóa / mở khóa / xóa hàng loạt sự kiện |
| `/api/admin/events/{event_id}/moderation` | `PATCH` | Kiểm duyệt: khóa (`locked`) hoặc mở khóa (`approved`) sự kiện |
| `/api/admin/events/{event_id}` | `DELETE` | Xóa sự kiện đủ điều kiện |
| `/api/admin/categories` / `/{category_id}` | `GET` / `POST` / `PUT` / `DELETE` | Quản lý danh mục sự kiện & khung ĐRL |
| `/api/admin/locations` / `/{location_id}` | `GET` / `POST` / `PUT` / `DELETE` | Quản lý danh mục địa điểm GPS chuẩn |
| `/api/admin/audit-logs` | `GET` | Tra cứu nhật ký hoạt động toàn hệ thống (3 vai trò) |
| `/api/admin/login-history` | `GET` | Tra cứu lịch sử đăng nhập toàn trường |
| `/api/admin/system-config` | `GET` / `PUT` | Đọc & cập nhật 8 tham số vận hành thực (ngưỡng nhận diện, bán kính GPS, sai số GPS, 4 khung giờ check-in/out, hạn bù) |
| `/api/admin/system-config/home-banner` | `POST` / `PATCH` / `DELETE` | Tải ảnh, đổi chế độ hiển thị (`overlay` / `image_only`) hoặc khôi phục banner trang chủ mặc định |

### 3.9. Nhóm Thông Báo (Notifications) — `/api/notifications`
- `GET /api/notifications`: Lấy danh sách thông báo cá nhân & broadcast theo vai trò.
- `POST /api/notifications/{id}/read`: Đánh dấu một thông báo đã đọc.
- `POST /api/notifications/read-all`: Đánh dấu tất cả thông báo đã đọc.
- `DELETE /api/notifications/{id}`: Xóa một thông báo cá nhân.
- `DELETE /api/notifications`: Xóa toàn bộ thông báo cá nhân.
