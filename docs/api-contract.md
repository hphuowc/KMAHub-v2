# KMA Hub — API Contract & Quy Ước Giao Tiếp Frontend — Backend

Hệ thống API RESTful của **KMA Hub** xây dựng trên nền tảng **FastAPI (Python)** và **MySQL 8.0**, phục vụ đầy đủ các luồng nghiệp vụ Quản lý sự kiện, Điểm danh sinh trắc học **ONNX Face AI 512-D (InsightFace SCRFD 500M + ArcFace MobileFaceNet + MiniFASNetV2 + Active 2-Frame Head-Turn Liveness)**, **Kiosk QR xoay vòng 5 giây (HMAC-SHA256)**, Định vị **GPS Geofencing**, và Phê duyệt ngoại lệ / Điểm danh bù.

---

## 1. Thông Tin Chung

- **Base URL:** `http://localhost:8000/api`
- **Tài liệu trực quan (chỉ bật ở `APP_ENV=development`):** `/api/docs`, `/api/redoc`
- **Tiêu chuẩn dữ liệu:** `application/json` (trừ endpoint tải tệp / camera dùng `multipart/form-data`)
- **Xác thực:** Bearer JWT qua Header `Authorization: Bearer <access_token>` (có kiểm tra `token_version` thu hồi phiên phía máy chủ và cổng bắt buộc đổi mật khẩu lần đầu `must_change_password`).
- **Bảo vệ thân yêu cầu:** Các route tải lên `> 1 MB` yêu cầu Bearer Token hợp lệ đúng vai trò ngay tại ASGI middleware trước khi đọc multipart; yêu cầu chưa xác thực hoặc sai vai trò bị giới hạn ở `64 KB` (`413`).

---

## 2. Mã Trạng Thái HTTP (Status Codes)

| Mã | Ý nghĩa | Mô tả |
|:---|:---|:---|
| `200 OK` | Thành công | Yêu cầu được xử lý thành công |
| `400 Bad Request` | Dữ liệu / nghiệp vụ không hợp lệ | Ngoài khung giờ, GPS không hợp lệ, QR hết hạn, mật khẩu không đạt... |
| `401 Unauthorized` | Chưa xác thực | Thiếu token, token hết hạn hoặc phiên đã bị thu hồi |
| `403 Forbidden` | Không có quyền | Sai vai trò, sự kiện bị khóa, hoặc chưa đổi mật khẩu lần đầu |
| `404 Not Found` | Không tìm thấy | Bản ghi hoặc tài nguyên không tồn tại |
| `409 Conflict` | Xung đột trạng thái | Đã điểm danh, đã gửi đơn bù hoặc bản ghi đã được duyệt |
| `413 Payload Too Large` | Quá dung lượng | Tệp hoặc body vượt giới hạn cho phép |
| `429 Too Many Requests` | Quá tần suất | Vượt giới hạn chống brute-force / spam |

---

## 3. Danh Sách Các Nhóm API

### 3.1. Nhóm Xác Thực (Authentication) — `/api/auth`

- `POST /api/auth/login`: Đăng nhập bằng MSSV, username hoặc email (rate-limit theo IP, `(IP, account)` và `uid:{user_id}` chuẩn hóa). Trả về `access_token`, thông tin người dùng, `has_face_profile` và `must_change_password`.
- `GET /api/auth/me`: Lấy hồ sơ tài khoản đang đăng nhập kèm trạng thái ảnh 1:1.
- `POST /api/auth/change-password`: Đổi mật khẩu (giới hạn `<= 72` byte UTF-8, rate-limit 5 lần sai / 5 phút), tự động tăng `token_version` để thu hồi toàn bộ phiên cũ và trả về `access_token` mới.
- `POST /api/auth/logout-all`: Thu hồi toàn bộ JWT đang hoạt động trên mọi thiết bị.
- `GET /api/auth/login-history`: Lịch sử đăng nhập cá nhân (IP, thiết bị, thời gian, trạng thái; hỗ trợ `search`, `status`, `month`, `year`, `limit`).

---

### 3.2. Nhóm Sự Kiện (Events) — `/api/events`

- `GET /api/events`: Danh sách sự kiện công khai (hỗ trợ lọc `category_id`, `status`, `search`, trả kèm `current_seats`, `attended_count`, `attendance_mode`, `midcheck_enabled`, `manual_phase`, `is_registered`).
- `GET /api/events/{event_id}`: Chi tiết sự kiện kèm lịch trình (`agendas`).
- `POST /api/events/{event_id}/register`: Sinh viên đăng ký tham gia sự kiện.
- `DELETE /api/events/{event_id}/register`: Sinh viên hủy đăng ký trước thời điểm sự kiện diễn ra.
- `GET /api/events/my/registered`: Danh sách sự kiện sinh viên đã đăng ký.

---

### 3.3. Nhóm Điểm Danh Sinh Trắc Học & Kiosk QR — `/api/attendance`

- `GET /api/attendance/window-config`: Trả cấu hình ngưỡng Face AI (50–60%), bán kính GPS, cửa sổ thời gian, thông số Kiosk QR 5s, TTL nonce 25s và trạng thái sẵn sàng của 3 mô hình ONNX (`detector_ready`, `recognizer_ready`, `fas_ready`, `fully_ready`).
- `POST /api/attendance/session`: Khởi tạo phiên điểm danh 1 lần dùng (TTL 25s).
  - **Body (`application/json`):** `{ "event_id": "...", "check_type": "CHECKIN|MIDCHECK|CHECKOUT" (tùy chọn), "qr_payload": "eid:slot:hmac8" (bắt buộc với mode kiosk_qr) }`
  - **Hành vi bảo mật:** Xác thực mã Kiosk QR xoay vòng 5s (chỉ chấp nhận `0 <= cur_slot - scanned_slot <= grace_slots`), giữ hướng quay đầu cố định (`LEFT`/`RIGHT`) và cộng dồn `attempt_count` tối đa 3 lần trong cửa sổ 30 phút cho mỗi `(event_id, user_id, check_type)`, đồng thời vô hiệu hóa nonce cũ.
- `POST /api/attendance/verify`: Xác thực điểm danh **`multipart/form-data`**.
  - **Form fields:** `event_id`, `check_type` (`CHECKIN` | `MIDCHECK` | `CHECKOUT`), `user_latitude`, `user_longitude`, `gps_accuracy`, `session_nonce`.
  - **File fields:** `face_image` (Frame 1 chính diện), `face_image_2` (Frame 2 quay đầu theo thử thách `LEFT`/`RIGHT`).
  - **Phân loại 3 vùng (3-Zone Triage):**
    - `VALID`: Đạt GPS + độ chính xác GPS + ArcFace 512-D + MiniFASNetV2 + Active 2-Frame Liveness.
    - `RETRY` (lần 1–2): Trả về hướng dẫn thử lại và ẩn điểm sinh trắc (`face_match_percent=null`, `raw_cosine=null`, `liveness_score=null`), không làm nhiễu hàng đợi BTC.
    - `PENDING_REVIEW`: Vùng biên, thiếu hồ sơ khuôn mặt 512-D, hoặc thất bại ở lần thứ 3 → lưu ảnh vào `/api/media/attendance/` để BTC đối chiếu 1-click.
- `GET /api/attendance/my-summary`: Tổng hợp trạng thái `CHECKIN` / `MIDCHECK` / `CHECKOUT`, đơn bù và điểm ĐRL đạt được theo từng sự kiện (loại trừ sự kiện bị khóa/hủy khỏi `earned_drl`).

---

### 3.4. Nhóm Điểm Danh Bù (Makeup Requests) — `/api/makeup`

- `POST /api/makeup/submit`: Nộp đơn xin điểm danh bù **`multipart/form-data`** (mở trong hạn sau khi sự kiện kết thúc theo `system_configs`).
  - **Form fields:** `event_id`, `check_type` (`CHECKIN` | `MIDCHECK` | `CHECKOUT` | `BOTH`), `reason` (tối thiểu 10 ký tự).
  - **File fields:** `evidences` (1–3 ảnh minh chứng JPG/PNG/WEBP, mỗi ảnh tối đa 5MB, lưu bảo vệ tại `/api/media/evidences/`).
- `GET /api/makeup/my-requests`: Danh sách đơn xin điểm danh bù của sinh viên kèm ảnh minh chứng và kết quả xét duyệt.

---

### 3.5. Nhóm Tệp Hình Ảnh Bảo Vệ (Protected Media) — `/api/media`

- `GET /api/media/{category}/{filename}`: Phục vụ ảnh nhạy cảm (`faces`, `evidences`, `attendance`) chỉ sau khi xác thực JWT, RBAC và quyền sở hữu bản ghi trong MySQL. Hỗ trợ `?size=128|256|512` (thumbnail Lanczos) và luôn trả `Cache-Control: private, no-store`.

---

### 3.6. Nhóm Nghiệp Vụ Ban Tổ Chức (BTC) — `/api/btc`

| Endpoint | Method | Chức năng |
|:---|:---:|:---|
| `/api/btc/dashboard` | `GET` | Thống kê KPI sự kiện, đăng ký, điểm danh hợp lệ & đơn bù chờ duyệt |
| `/api/btc/events` | `GET` / `POST` | Danh sách sự kiện BTC quản lý; tạo & xuất bản sự kiện mới |
| `/api/btc/events/upload-banner` | `POST` | Tải ảnh bìa sự kiện lên `/uploads/banners/` (rate-limit 20 lần / 5 phút) |
| `/api/btc/events/{event_id}` | `PUT` / `DELETE` | Cập nhật (khóa trường ĐRL/GPS/lịch khi đã kết thúc hoặc có điểm danh) / xóa sự kiện |
| `/api/btc/events/{event_id}/registration-toggle` | `PATCH` | Đóng / mở lại đăng ký sự kiện |
| `/api/btc/events/{event_id}/kiosk-token` | `GET` | Lấy mã Kiosk QR 5s HMAC-SHA256 & số liệu điểm danh trực tiếp tại hội trường |
| `/api/btc/events/{event_id}/phase-control` | `POST` | Mở/đóng nhanh phiên `CHECKIN` / `MIDCHECK` / `CHECKOUT` 1-click |
| `/api/btc/events/{event_id}/registrants` | `GET` | Danh sách sinh viên đăng ký kèm tiến độ điểm danh (`2` hoặc `3` lượt) |
| `/api/btc/attendance` | `GET` | Giám sát điểm danh theo thời gian thực (lọc `event_id`, `status`) |
| `/api/btc/attendance/{attendance_id}/approve` | `POST` | Phê duyệt thủ công lượt điểm danh ngoại lệ (khóa hàng `FOR UPDATE`) |
| `/api/btc/attendance/{attendance_id}/reject` | `POST` | Từ chối lượt điểm danh ngoại lệ (khóa hàng `FOR UPDATE`) |
| `/api/btc/makeup` | `GET` | Danh sách đơn điểm danh bù thuộc sự kiện BTC quản lý (lọc `event_id`, `status`) |
| `/api/btc/makeup/{makeup_id}/review` | `POST` | Duyệt (`APPROVED`) / Từ chối (`REJECTED`) đơn điểm danh bù (hỗ trợ `CHECKIN`, `MIDCHECK`, `CHECKOUT`, `BOTH`) |

---

### 3.7. Nhóm Quản Trị Hệ Thống (Admin) — `/api/admin`

| Endpoint | Method | Chức năng |
|:---|:---:|:---|
| `/api/admin/dashboard` | `GET` | Thống kê tổng quan toàn Học viện & nhật ký gần nhất |
| `/api/admin/users` | `GET` / `POST` | Danh sách & tạo mới tài khoản người dùng |
| `/api/admin/users/import-template` | `GET` | Tải file Excel `.xlsx` mẫu nhập tài khoản hàng loạt |
| `/api/admin/users/import` | `POST` | Nhập hàng loạt tài khoản (`student`/`btc`, chặn `admin`) từ `.xlsx`/`.csv`; sinh mật khẩu tạm ngẫu nhiên & trả về `created_credentials` |
| `/api/admin/users/{user_id}` | `PUT` / `DELETE` | Cập nhật / khóa / đổi vai trò / xóa tài khoản (đồng bộ lại số chỗ sự kiện & dọn tệp liên kết) |
| `/api/admin/faces` | `GET` | Danh sách hồ sơ ảnh khuôn mặt 1:1 của sinh viên |
| `/api/admin/faces/{user_id}` | `POST` / `DELETE` | Gán/thay ảnh khuôn mặt 1:1 (trích xuất ArcFace 512-D, từ chối ảnh không thấy mặt) hoặc gỡ ảnh 1 chiều |
| `/api/admin/faces/bulk` | `POST` | Nhập hàng loạt ảnh khuôn mặt từ nhiều ảnh / thư mục / `.zip` (giới hạn giải nén cộng dồn 1 GB) |
| `/api/admin/events` | `GET` | Giám sát toàn bộ sự kiện toàn trường |
| `/api/admin/events/{event_id}/moderation` | `PATCH` | Hậu kiểm: khóa (`locked`) hoặc mở khóa (`approved`) sự kiện |
| `/api/admin/events/{event_id}` | `DELETE` | Xóa sự kiện đủ điều kiện (không đang diễn ra, chưa phát sinh điểm danh/đơn bù) |
| `/api/admin/categories` | `GET` / `POST` / `PUT` / `DELETE` | Quản lý danh mục sự kiện & khung điểm ĐRL |
| `/api/admin/locations` | `GET` / `POST` / `PUT` / `DELETE` | Quản lý danh mục địa điểm GPS chuẩn |
| `/api/admin/audit-logs` | `GET` | Tra cứu nhật ký kiểm toán hệ thống |
| `/api/admin/login-history` | `GET` | Tra cứu lịch sử đăng nhập toàn trường |
| `/api/admin/system-config` | `GET` / `PUT` | Đọc & cập nhật cấu hình tham số AI Face, GPS và cửa sổ điểm danh |

---

### 3.8. Nhóm Thông Báo (Notifications) — `/api/notifications`

- `GET /api/notifications`: Lấy danh sách thông báo cá nhân và broadcast theo vai trò (`is_read` độc lập từng người dùng qua `notification_reads`).
- `POST /api/notifications/{id}/read`: Đánh dấu một thông báo đã đọc (an toàn đồng thời).
- `POST /api/notifications/read-all`: Đánh dấu tất cả thông báo đã đọc (an toàn đồng thời).
