-- ============================================================================
-- KMA Hub — Hệ thống Quản lý Sự kiện & Điểm danh Sinh viên KMA
-- Database Schema: MySQL 8.0+
-- File: database/schema.sql
-- Gồm 18 bảng chuẩn hóa quan hệ 3NF, hỗ trợ UTF8MB4 & InnoDB Foreign Keys
-- (Múi giờ thống nhất: Asia/Ho_Chi_Minh +07:00)
-- ============================================================================

CREATE DATABASE IF NOT EXISTS `kma_hub`
  DEFAULT CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE `kma_hub`;

SET FOREIGN_KEY_CHECKS = 0;

DROP TABLE IF EXISTS `refresh_tokens`;
DROP TABLE IF EXISTS `revoked_tokens`;
DROP TABLE IF EXISTS `login_history`;
DROP TABLE IF EXISTS `audit_logs`;
DROP TABLE IF EXISTS `notification_reads`;
DROP TABLE IF EXISTS `attendance_challenges`;
DROP TABLE IF EXISTS `student_face_profiles`;
DROP TABLE IF EXISTS `notifications`;
DROP TABLE IF EXISTS `system_configs`;
DROP TABLE IF EXISTS `makeup_evidences`;
DROP TABLE IF EXISTS `makeup_requests`;
DROP TABLE IF EXISTS `attendances`;
DROP TABLE IF EXISTS `event_registrations`;
DROP TABLE IF EXISTS `event_agendas`;
DROP TABLE IF EXISTS `events`;
DROP TABLE IF EXISTS `locations`;
DROP TABLE IF EXISTS `categories`;
DROP TABLE IF EXISTS `users`;

SET FOREIGN_KEY_CHECKS = 1;

-- ----------------------------------------------------------------------------
-- 1. Bảng `users`: Người dùng (Sinh viên, Ban Tổ Chức, Quản trị viên)
-- ----------------------------------------------------------------------------
CREATE TABLE `users` (
  `id` VARCHAR(36) NOT NULL PRIMARY KEY COMMENT 'UUID định danh',
  `username` VARCHAR(50) NOT NULL UNIQUE COMMENT 'Mã SV (at180123) hoặc username',
  `email` VARCHAR(100) NOT NULL UNIQUE COMMENT 'Email học viện @actvn.edu.vn',
  `password_hash` VARCHAR(255) NOT NULL COMMENT 'Mật khẩu băm Bcrypt',
  `role` ENUM('student', 'btc', 'admin') NOT NULL DEFAULT 'student' COMMENT 'Vai trò người dùng',
  `full_name` VARCHAR(100) NOT NULL COMMENT 'Họ và tên hoặc tên đơn vị',
  `phone` VARCHAR(20) DEFAULT NULL COMMENT 'Số điện thoại liên lạc (BTC/Admin)',
  `avatar_url` VARCHAR(255) DEFAULT NULL COMMENT 'Đường dẫn ảnh đại diện',

  -- Thuộc tính riêng cho Sinh viên
  `student_code` VARCHAR(20) DEFAULT NULL UNIQUE COMMENT 'Mã số sinh viên (AT180123...)',
  `class_name` VARCHAR(30) DEFAULT NULL COMMENT 'Lớp niên chế (ví dụ: AT18A, CT06A)',
  `cohort` VARCHAR(30) DEFAULT NULL COMMENT 'Khóa đào tạo (ví dụ: AT18 (2021 - 2026))',
  `faculty` VARCHAR(100) DEFAULT NULL COMMENT 'Khoa (An toàn thông tin, Công nghệ thông tin, Điện tử viễn thông...)',
  `birth_date` DATE DEFAULT NULL COMMENT 'Ngày sinh (tùy chọn)',

  -- Thuộc tính riêng cho Ban Tổ Chức / Đơn vị
  `unit_code` VARCHAR(50) DEFAULT NULL COMMENT 'Mã đơn vị tổ chức (BTC_DOANTRUONG, CLB_AI_KMA...)',
  `management_scope` VARCHAR(150) DEFAULT NULL COMMENT 'Phạm vi quản lý sự kiện',

  -- Dữ liệu vector khuôn mặt dự phòng (đồng bộ từ student_face_profiles)
  `face_encoding` JSON DEFAULT NULL COMMENT 'Mảng vector số thực 512 chiều khuôn mặt (ArcFace)',
  `face_registered_at` DATETIME DEFAULT NULL COMMENT 'Thời điểm cập nhật dữ liệu khuôn mặt',

  `is_active` TINYINT(1) NOT NULL DEFAULT 1 COMMENT 'Trạng thái hoạt động (1: Hoạt động, 0: Khóa)',
  `token_version` INT NOT NULL DEFAULT 1 COMMENT 'Phiên bản JWT (tăng khi đổi/reset MK, khóa, hạ quyền hoặc đăng xuất tất cả)',
  `must_change_password` TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1: Bắt buộc đổi mật khẩu ở lần đăng nhập đầu tiên',
  `initial_password_enc` VARCHAR(255) DEFAULT NULL COMMENT 'Mật khẩu tạm thời mã hóa AES-256-GCM (xóa về NULL ngay khi người dùng tự đổi mật khẩu)',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX `idx_users_role` (`role`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Bảng người dùng và phân quyền';


-- ----------------------------------------------------------------------------
-- 2. Bảng `student_face_profiles`: Ảnh khuôn mặt xác minh 1-1 do Admin quản lý
-- Ràng buộc 1 chiều: Xóa tài khoản sinh viên -> tự động xóa ảnh (ON DELETE CASCADE).
-- Xóa bản ghi ảnh -> KHÔNG ảnh hưởng tài khoản sinh viên.
-- ----------------------------------------------------------------------------
CREATE TABLE `student_face_profiles` (
  `user_id` VARCHAR(36) NOT NULL PRIMARY KEY COMMENT 'Khóa chính kiêm khóa ngoại 1-1 tới users.id',
  `image_url` VARCHAR(500) NOT NULL COMMENT 'Đường dẫn ảnh chân dung xác minh bảo vệ qua API (/api/media/faces/...)',
  `file_name` VARCHAR(200) DEFAULT NULL COMMENT 'Tên tệp gốc khi Admin tải lên',
  `face_encoding` JSON DEFAULT NULL COMMENT 'Vector 512-D (ArcFace MobileFaceNet)',
  `updated_by` VARCHAR(36) DEFAULT NULL COMMENT 'Admin đã thêm/cập nhật ảnh',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  CONSTRAINT `fk_face_profile_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_face_profile_admin` FOREIGN KEY (`updated_by`) REFERENCES `users` (`id`) ON DELETE SET NULL,
  INDEX `idx_face_profiles_image_url` (`image_url`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Hồ sơ ảnh xác minh khuôn mặt 1-1 của sinh viên';


-- ----------------------------------------------------------------------------
-- 3. Bảng `categories`: Danh mục sự kiện & Khung điểm Rèn luyện (ĐRL)
-- ----------------------------------------------------------------------------
CREATE TABLE `categories` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `code` VARCHAR(50) NOT NULL UNIQUE COMMENT 'Mã danh mục: DM-HOITHAO, DM-KYNANG...',
  `slug` VARCHAR(50) NOT NULL DEFAULT 'hoithao' COMMENT 'Slug lọc trên cổng sinh viên',
  `name` VARCHAR(120) NOT NULL COMMENT 'Tên danh mục sự kiện',
  `description` TEXT DEFAULT NULL COMMENT 'Mô tả phạm vi hoạt động của danh mục',
  `min_drl` INT NOT NULL DEFAULT 5 COMMENT 'Điểm rèn luyện tối thiểu',
  `max_drl` INT NOT NULL DEFAULT 15 COMMENT 'Điểm rèn luyện tối đa',
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX `idx_cat_slug` (`slug`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Danh mục sự kiện và khung điểm ĐRL';


-- ----------------------------------------------------------------------------
-- 4. Bảng `locations`: Địa điểm tổ chức sự kiện & Tọa độ GPS Geofencing
-- ----------------------------------------------------------------------------
CREATE TABLE `locations` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `name` VARCHAR(150) NOT NULL COMMENT 'Tên địa điểm (Hội trường A1, Sân trường...)',
  `address` VARCHAR(255) NOT NULL DEFAULT 'Học viện Kỹ thuật Mật mã, 141 Chiến Thắng, Tân Triều, Thanh Trì, Hà Nội',
  `latitude` DECIMAL(10, 8) NOT NULL COMMENT 'Vĩ độ GPS chuẩn',
  `longitude` DECIMAL(11, 8) NOT NULL COMMENT 'Kinh độ GPS chuẩn',
  `default_radius` INT NOT NULL DEFAULT 50 COMMENT 'Bán kính hợp lệ mặc định (mét)',
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_loc_coords` (`latitude`, `longitude`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Địa điểm và tọa độ GPS Geofence';


-- ----------------------------------------------------------------------------
-- 5. Bảng `events`: Thông tin sự kiện (Hậu kiểm: mặc định approved)
-- ----------------------------------------------------------------------------
CREATE TABLE `events` (
  `id` VARCHAR(50) NOT NULL PRIMARY KEY COMMENT 'Mã sự kiện: cyber_2025, ai_2025...',
  `title` VARCHAR(255) NOT NULL COMMENT 'Tên sự kiện',
  `category_id` INT NOT NULL COMMENT 'Khóa ngoại danh mục',
  `organizer_id` VARCHAR(36) NOT NULL COMMENT 'Khóa ngoại người/đơn vị tạo (users.id)',
  `organizer_name` VARCHAR(150) NOT NULL COMMENT 'Đơn vị phối hợp hiển thị',
  `target_audience` VARCHAR(255) DEFAULT 'Toàn thể sinh viên Học viện KMA' COMMENT 'Đối tượng tham gia',

  -- Địa điểm & Tọa độ Geofence của sự kiện
  `location_id` INT DEFAULT NULL COMMENT 'Khóa ngoại địa điểm chuẩn (nếu chọn sẵn)',
  `location_name` VARCHAR(200) NOT NULL COMMENT 'Tên địa điểm thực tế tổ chức',
  `latitude` DECIMAL(10, 8) NOT NULL COMMENT 'Vĩ độ tâm GPS',
  `longitude` DECIMAL(11, 8) NOT NULL COMMENT 'Kinh độ tâm GPS',
  `radius_meters` INT NOT NULL DEFAULT 50 COMMENT 'Bán kính Geofence hợp lệ (mét)',

  -- Thời gian & Điểm rèn luyện
  `start_time` DATETIME NOT NULL COMMENT 'Thời gian bắt đầu sự kiện (+07:00)',
  `end_time` DATETIME NOT NULL COMMENT 'Thời gian kết thúc sự kiện (+07:00)',
  `registration_deadline` DATETIME NOT NULL COMMENT 'Hạn cuối sinh viên được đăng ký (+07:00)',
  `drl_points` INT NOT NULL DEFAULT 5 COMMENT 'Điểm rèn luyện cộng khi hoàn tất điểm danh',

  -- Quy mô chỗ ngồi
  `max_seats` INT NOT NULL DEFAULT 100 COMMENT 'Tổng số chỗ tối đa',
  `current_seats` INT NOT NULL DEFAULT 0 COMMENT 'Số sinh viên đã đăng ký (đồng bộ COUNT event_registrations)',

  -- Nội dung & Trạng thái
  `description` LONGTEXT DEFAULT NULL COMMENT 'Mô tả chi tiết',
  `banner_url` VARCHAR(255) DEFAULT NULL COMMENT 'Ảnh bìa sự kiện',
  `status` ENUM('upcoming', 'ongoing', 'ended', 'cancelled') NOT NULL DEFAULT 'upcoming' COMMENT 'Trạng thái thời gian sự kiện',
  `moderation_status` ENUM('approved', 'locked') NOT NULL DEFAULT 'approved' COMMENT 'Hậu kiểm Admin (approved: Công khai, locked: Khóa vi phạm)',
  `registration_open` TINYINT(1) NOT NULL DEFAULT 1 COMMENT '1: Đang mở đăng ký, 0: Đã đóng đăng ký',
  `attendance_mode` ENUM('kiosk_qr', 'gps_only') NOT NULL DEFAULT 'kiosk_qr' COMMENT 'Chế độ điểm danh: Kiosk QR 5s + GPS khuôn viên hoặc GPS độc lập ngoài trời',
  `kiosk_secret` VARCHAR(64) DEFAULT NULL COMMENT 'Khóa HMAC-SHA256 riêng cho mã QR xoay vòng 5s',
  `manual_phase` ENUM('CHECKIN', 'MIDCHECK', 'CHECKOUT') DEFAULT NULL COMMENT 'Phiên điểm danh BTC kích hoạt thủ công 1-click',
  `manual_phase_expires_at` DATETIME DEFAULT NULL COMMENT 'Thời điểm tự đóng phiên thủ công',
  `midcheck_enabled` TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1: Bật mốc điểm danh giữa giờ (3 phút)',

  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  CONSTRAINT `fk_events_category` FOREIGN KEY (`category_id`) REFERENCES `categories` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `fk_events_organizer` FOREIGN KEY (`organizer_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `fk_events_location` FOREIGN KEY (`location_id`) REFERENCES `locations` (`id`) ON DELETE SET NULL,
  INDEX `idx_events_status` (`status`),
  INDEX `idx_events_moderation` (`moderation_status`),
  INDEX `idx_events_time` (`start_time`, `end_time`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Danh sách sự kiện';


-- ----------------------------------------------------------------------------
-- 6. Bảng `event_agendas`: Lịch trình chi tiết trong sự kiện
-- ----------------------------------------------------------------------------
CREATE TABLE `event_agendas` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `event_id` VARCHAR(50) NOT NULL COMMENT 'Khóa ngoại sự kiện',
  `time_slot` VARCHAR(50) NOT NULL COMMENT 'Ví dụ: 08:00 - 08:30',
  `title` VARCHAR(200) NOT NULL COMMENT 'Tiêu đề phiên',
  `description` TEXT DEFAULT NULL COMMENT 'Chi tiết phiên / Báo cáo viên',
  `order_index` INT NOT NULL DEFAULT 0 COMMENT 'Thứ tự hiển thị',

  CONSTRAINT `fk_agendas_event` FOREIGN KEY (`event_id`) REFERENCES `events` (`id`) ON DELETE CASCADE,
  INDEX `idx_agendas_event` (`event_id`, `order_index`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Lịch trình chi tiết từng sự kiện';


-- ----------------------------------------------------------------------------
-- 7. Bảng `event_registrations`: Sinh viên đăng ký tham gia sự kiện
-- ----------------------------------------------------------------------------
CREATE TABLE `event_registrations` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `event_id` VARCHAR(50) NOT NULL,
  `user_id` VARCHAR(36) NOT NULL,
  `status` ENUM('registered', 'waitlisted', 'cancelled') NOT NULL DEFAULT 'registered',
  `registered_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `waitlisted_at` DATETIME DEFAULT NULL COMMENT 'Thời điểm vào hàng chờ (FIFO)',

  UNIQUE KEY `uk_event_user` (`event_id`, `user_id`),
  CONSTRAINT `fk_reg_event` FOREIGN KEY (`event_id`) REFERENCES `events` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_reg_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  INDEX `idx_reg_event_status` (`event_id`, `status`),
  INDEX `idx_reg_event_waitlist` (`event_id`, `status`, `waitlisted_at`, `id`),
  INDEX `idx_reg_user_event_status` (`user_id`, `event_id`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Danh sách đăng ký và hàng chờ tham gia của sinh viên';


-- ----------------------------------------------------------------------------
-- 8. Bảng `attendances`: Nhật ký điểm danh Check-in & Check-out
-- ----------------------------------------------------------------------------
CREATE TABLE `attendances` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `event_id` VARCHAR(50) NOT NULL,
  `user_id` VARCHAR(36) NOT NULL,
  `check_type` ENUM('CHECKIN', 'MIDCHECK', 'CHECKOUT') NOT NULL COMMENT 'Loại điểm danh',
  `checked_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'Thời điểm gửi yêu cầu điểm danh (+07:00)',

  -- Dữ liệu định vị GPS (NULL với bản ghi duyệt bù thủ công không qua GPS)
  `user_latitude` DECIMAL(10, 8) DEFAULT NULL COMMENT 'Vĩ độ thực tế của thiết bị sinh viên',
  `user_longitude` DECIMAL(11, 8) DEFAULT NULL COMMENT 'Kinh độ thực tế của thiết bị sinh viên',
  `distance_meters` DECIMAL(10, 2) DEFAULT NULL COMMENT 'Khoảng cách Haversine tới tâm sự kiện (mét)',
  `gps_accuracy` DECIMAL(8, 2) DEFAULT NULL COMMENT 'Sai số GPS do thiết bị báo cáo (mét)',
  `gps_valid` TINYINT(1) NOT NULL DEFAULT 1 COMMENT '1 nếu khoảng cách <= bán kính quy định',

  -- Dữ liệu nhận diện khuôn mặt Face AI & Liveness
  `face_match_percent` DECIMAL(5, 2) DEFAULT NULL COMMENT '% Trùng khớp khuôn mặt hiệu chuẩn (ArcFace, NULL với duyệt bù thủ công)',
  `face_distance` DECIMAL(6, 4) DEFAULT NULL COMMENT 'Độ tương đồng Cosine gốc (-1..1)',
  `face_valid` TINYINT(1) NOT NULL DEFAULT 1 COMMENT '1 nếu % khớp >= ngưỡng system_configs',
  `captured_image_url` VARCHAR(255) DEFAULT NULL COMMENT 'Frame 1: Ảnh chụp chính diện từ camera',
  `frame2_image_url` VARCHAR(255) DEFAULT NULL COMMENT 'Frame 2: Ảnh quay đầu Liveness từ camera',
  `frame1_sha256` VARCHAR(64) DEFAULT NULL COMMENT 'SHA-256 ảnh Frame 1 chống phát lại (AC-01)',
  `frame1_phash` VARCHAR(32) DEFAULT NULL COMMENT '64-bit dHash ảnh Frame 1 chống phát lại (AC-01)',
  `frame2_sha256` VARCHAR(64) DEFAULT NULL COMMENT 'SHA-256 ảnh Frame 2 chống phát lại (AC-01)',
  `frame2_phash` VARCHAR(16) DEFAULT NULL COMMENT '64-bit dHash ảnh Frame 2 chống phát lại (AC-01)',
  `liveness_passed` TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 nếu đạt Active Liveness (quay đầu) + MiniFASNet',
  `liveness_score` DECIMAL(5, 2) DEFAULT NULL COMMENT 'Điểm xác suất người thật MiniFASNet (0-100%)',
  `liveness_challenge` VARCHAR(30) DEFAULT NULL COMMENT 'Thử thách quay đầu (LEFT / RIGHT)',
  `verification_mode` VARCHAR(20) NOT NULL DEFAULT 'gps_only' COMMENT 'kiosk_qr, gps_only hoặc makeup',
  `attempt_count` INT NOT NULL DEFAULT 1 COMMENT 'Số lần thử trước khi chốt bản ghi',

  -- Kết quả đánh giá
  `is_valid` TINYINT(1) NOT NULL DEFAULT 1 COMMENT '1 nếu cả GPS và Face đều đạt',
  `validation_status` ENUM(
    'VALID',
    'INVALID',
    'PENDING_REVIEW',
    'MANUAL_APPROVED',
    'REJECTED'
  ) NOT NULL DEFAULT 'VALID',
  `note` VARCHAR(255) DEFAULT NULL COMMENT 'Ghi chú hệ thống',

  -- Thông tin xét duyệt
  `reviewer_id` VARCHAR(36) DEFAULT NULL COMMENT 'Người duyệt',
  `reviewed_at` DATETIME DEFAULT NULL COMMENT 'Thời gian duyệt',

  CONSTRAINT `fk_att_event` FOREIGN KEY (`event_id`) REFERENCES `events` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_att_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_att_reviewer` FOREIGN KEY (`reviewer_id`) REFERENCES `users` (`id`) ON DELETE SET NULL,
  UNIQUE KEY `uk_att_event_user_phase` (`event_id`, `user_id`, `check_type`),
  INDEX `idx_att_checked_at` (`checked_at`),
  INDEX `idx_att_event_user_phase_status` (`event_id`, `user_id`, `check_type`, `validation_status`),
  INDEX `idx_att_event_valid_phase` (`event_id`, `is_valid`, `check_type`, `user_id`),
  INDEX `idx_attendance_captured_img` (`captured_image_url`),
  INDEX `idx_attendance_frame2_img` (`frame2_image_url`),
  INDEX `idx_att_user_sha256` (`user_id`, `frame1_sha256`),
  INDEX `idx_att_user_phash` (`user_id`, `frame1_phash`),
  INDEX `idx_att_frame2_sha256` (`frame2_sha256`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Nhật ký điểm danh thời gian thực';


-- ----------------------------------------------------------------------------
-- 8b. Bảng `attendance_challenges`: Phiên thử thách Liveness 1 lần dùng (TTL 25s)
-- ----------------------------------------------------------------------------
CREATE TABLE `attendance_challenges` (
  `nonce` VARCHAR(64) NOT NULL PRIMARY KEY COMMENT 'One-time session nonce (TTL 25s)',
  `event_id` VARCHAR(50) NOT NULL,
  `user_id` VARCHAR(36) NOT NULL,
  `check_type` ENUM('CHECKIN', 'MIDCHECK', 'CHECKOUT') NOT NULL,
  `direction` ENUM('LEFT', 'RIGHT') NOT NULL COMMENT 'Hướng quay đầu ngẫu nhiên từ Server',
  `qr_verified` TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 nếu đã quét đúng mã Kiosk QR 5s',
  `attempt_count` INT NOT NULL DEFAULT 0 COMMENT 'Số lần thử xác thực trong phiên',
  `expires_at` DATETIME NOT NULL,
  `consumed_at` DATETIME DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT `fk_challenge_event` FOREIGN KEY (`event_id`) REFERENCES `events` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_challenge_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  INDEX `idx_challenge_user_event` (`user_id`, `event_id`, `expires_at`),
  INDEX `idx_challenge_expires_at` (`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Phiên thử thách Liveness 1 lần dùng';


-- ----------------------------------------------------------------------------
-- 9. Bảng `makeup_requests`: Đơn xin điểm danh bù
-- ----------------------------------------------------------------------------
CREATE TABLE `makeup_requests` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `event_id` VARCHAR(50) NOT NULL,
  `user_id` VARCHAR(36) NOT NULL,
  `check_type` ENUM('CHECKIN', 'MIDCHECK', 'CHECKOUT', 'BOTH') NOT NULL DEFAULT 'CHECKIN' COMMENT 'Lượt xin điểm danh bù',
  `reason` TEXT NOT NULL COMMENT 'Lý do xin điểm danh bù',
  `status` ENUM('PENDING_REVIEW', 'APPROVED', 'REJECTED') NOT NULL DEFAULT 'PENDING_REVIEW',

  `submitted_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `reviewer_id` VARCHAR(36) DEFAULT NULL COMMENT 'BTC hoặc Admin duyệt đơn',
  `reviewed_at` DATETIME DEFAULT NULL,
  `review_note` TEXT DEFAULT NULL COMMENT 'Lý do duyệt hoặc từ chối',

  CONSTRAINT `fk_makeup_event` FOREIGN KEY (`event_id`) REFERENCES `events` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_makeup_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_makeup_reviewer` FOREIGN KEY (`reviewer_id`) REFERENCES `users` (`id`) ON DELETE SET NULL,
  INDEX `idx_makeup_status` (`status`),
  INDEX `idx_makeup_user` (`user_id`),
  INDEX `idx_makeup_event_user_status` (`event_id`, `user_id`, `status`),
  INDEX `idx_makeup_event_status` (`event_id`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Yêu cầu xin điểm danh bù';


-- ----------------------------------------------------------------------------
-- 10. Bảng `makeup_evidences`: Ảnh minh chứng đính kèm đơn xin bù
-- ----------------------------------------------------------------------------
CREATE TABLE `makeup_evidences` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `makeup_request_id` INT NOT NULL,
  `image_url` VARCHAR(255) NOT NULL COMMENT 'Đường dẫn ảnh minh chứng có mặt tại sự kiện',
  `image_sha256` VARCHAR(64) DEFAULT NULL COMMENT 'SHA-256 ảnh minh chứng chống dùng chung giữa nhiều SV (AC-05)',
  `image_phash` VARCHAR(16) DEFAULT NULL COMMENT '64-bit dHash ảnh minh chứng chống tái sử dụng ảnh đã chỉnh sửa nhẹ',
  `file_name` VARCHAR(150) DEFAULT NULL COMMENT 'Tên file gốc',
  `image_order` TINYINT NOT NULL DEFAULT 1 COMMENT 'Thứ tự ảnh 1, 2, 3',
  `uploaded_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT `fk_evidence_makeup` FOREIGN KEY (`makeup_request_id`) REFERENCES `makeup_requests` (`id`) ON DELETE CASCADE,
  INDEX `idx_evidence_req` (`makeup_request_id`),
  INDEX `idx_makeup_evidences_image_url` (`image_url`),
  INDEX `idx_makeup_evidences_sha256` (`image_sha256`),
  INDEX `idx_makeup_evidences_phash` (`image_phash`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Minh chứng ảnh đính kèm đơn điểm danh bù';


-- ----------------------------------------------------------------------------
-- 11. Bảng `system_configs`: Cấu hình hệ thống toàn trường
-- ----------------------------------------------------------------------------
CREATE TABLE `system_configs` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `config_key` VARCHAR(50) NOT NULL UNIQUE COMMENT 'Khóa cấu hình',
  `config_value` TEXT NOT NULL COMMENT 'Giá trị cấu hình',
  `description` VARCHAR(255) DEFAULT NULL COMMENT 'Mô tả cấu hình',
  `updated_by` VARCHAR(36) DEFAULT NULL,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Cấu hình tham số hệ thống AI và GPS';


-- ----------------------------------------------------------------------------
-- 12. Bảng `notifications`: Thông báo hệ thống cho các nhóm người dùng
-- ----------------------------------------------------------------------------
CREATE TABLE `notifications` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `user_id` VARCHAR(36) DEFAULT NULL COMMENT 'Người nhận cụ thể (NULL nếu gửi theo role/toàn trường)',
  `event_id` VARCHAR(50) DEFAULT NULL COMMENT 'Mã sự kiện liên quan (nếu có, SET NULL khi xóa SK)',
  `target_role` ENUM('all', 'student', 'btc', 'admin') NOT NULL DEFAULT 'all' COMMENT 'Vai trò đích nhận thông báo',
  `title` VARCHAR(150) NOT NULL COMMENT 'Tiêu đề thông báo',
  `content` TEXT NOT NULL COMMENT 'Nội dung thông báo (văn bản thuần, chống XSS)',
  `type` ENUM('primary', 'warning', 'success', 'danger', 'info', 'accent') NOT NULL DEFAULT 'info',
  `link` VARCHAR(255) DEFAULT NULL COMMENT 'Đường dẫn SPA khi nhấp',
  `is_read` TINYINT(1) NOT NULL DEFAULT 0 COMMENT '0: Chưa đọc, 1: Đã đọc',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT `fk_notif_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_notif_event` FOREIGN KEY (`event_id`) REFERENCES `events` (`id`) ON DELETE SET NULL,
  INDEX `idx_notif_event_id` (`event_id`),
  INDEX `idx_notif_role_user` (`target_role`, `user_id`, `is_read`),
  INDEX `idx_notif_user_created` (`user_id`, `created_at`),
  INDEX `idx_notif_role_created` (`target_role`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Hệ thống thông báo đẩy';


-- ----------------------------------------------------------------------------
-- 13. Bảng `notification_reads`: Trạng thái đã đọc riêng từng user cho thông báo Broadcast
-- ----------------------------------------------------------------------------
CREATE TABLE `notification_reads` (
  `notification_id` INT NOT NULL,
  `user_id` VARCHAR(36) NOT NULL,
  `read_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `is_deleted` TINYINT(1) NOT NULL DEFAULT 0 COMMENT '0: Hiển thị, 1: Người dùng đã xóa khỏi hộp thông báo cá nhân',

  PRIMARY KEY (`notification_id`, `user_id`),
  CONSTRAINT `fk_notif_read_notif` FOREIGN KEY (`notification_id`) REFERENCES `notifications` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_notif_read_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  INDEX `idx_notif_read_user` (`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Trạng thái đã đọc/đã xóa theo từng người dùng cho thông báo broadcast';


-- ----------------------------------------------------------------------------
-- 14. Bảng `audit_logs`: Nhật ký thao tác quản trị & vận hành hệ thống
-- ----------------------------------------------------------------------------
CREATE TABLE `audit_logs` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `actor_id` VARCHAR(36) DEFAULT NULL COMMENT 'ID người thực hiện (SET NULL nếu user bị xóa)',
  `actor_label` VARCHAR(120) NOT NULL COMMENT 'Email/MSSV hiển thị của người thực hiện',
  `actor_role` ENUM('student', 'btc', 'admin', 'system') NOT NULL DEFAULT 'admin',
  `event_id` VARCHAR(50) DEFAULT NULL COMMENT 'Mã sự kiện liên quan (SET NULL nếu sự kiện bị xóa)',
  `action` VARCHAR(150) NOT NULL COMMENT 'Tên hành động quản trị',
  `target` VARCHAR(255) NOT NULL COMMENT 'Đối tượng bị tác động',
  `detail` TEXT DEFAULT NULL COMMENT 'Chi tiết thay đổi',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT `fk_audit_actor` FOREIGN KEY (`actor_id`) REFERENCES `users` (`id`) ON DELETE SET NULL,
  CONSTRAINT `fk_audit_logs_event` FOREIGN KEY (`event_id`) REFERENCES `events` (`id`) ON DELETE SET NULL,
  INDEX `idx_audit_event_id` (`event_id`),
  INDEX `idx_audit_role_time` (`actor_role`, `created_at`),
  INDEX `idx_audit_time` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Nhật ký thao tác hệ thống (Audit Logs)';


-- ----------------------------------------------------------------------------
-- 15. Bảng `login_history`: Lịch sử phiên đăng nhập (IP, Thiết bị, Trạng thái)
-- ----------------------------------------------------------------------------
CREATE TABLE `login_history` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `user_id` VARCHAR(36) DEFAULT NULL COMMENT 'ID tài khoản (NULL nếu sai username không tồn tại)',
  `username_attempted` VARCHAR(100) NOT NULL COMMENT 'MSSV / username / email nhập khi đăng nhập',
  `actor_role` ENUM('student', 'btc', 'admin', 'unknown') NOT NULL DEFAULT 'unknown',
  `ip_address` VARCHAR(64) NOT NULL COMMENT 'Địa chỉ IP phiên đăng nhập',
  `user_agent` VARCHAR(300) DEFAULT NULL COMMENT 'Chuỗi User-Agent trình duyệt',
  `device_label` VARCHAR(120) DEFAULT NULL COMMENT 'Trình duyệt & Hệ điều hành tóm tắt',
  `status` ENUM('SUCCESS', 'FAILED', 'LOCKED') NOT NULL DEFAULT 'SUCCESS',
  `detail` VARCHAR(255) DEFAULT NULL COMMENT 'Ghi chú kết quả đăng nhập',
  `logged_in_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT `fk_login_history_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  INDEX `idx_login_user_time` (`user_id`, `logged_in_at`),
  INDEX `idx_login_time_status` (`logged_in_at`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Lịch sử phiên đăng nhập người dùng';


-- ----------------------------------------------------------------------------
-- 16. Bảng `revoked_tokens`: Danh sách JWT đã thu hồi (đăng xuất an toàn đa worker)
-- ----------------------------------------------------------------------------
CREATE TABLE `revoked_tokens` (
  `jti` VARCHAR(64) NOT NULL PRIMARY KEY COMMENT 'JWT ID (jti) đã bị thu hồi',
  `expires_at` DATETIME NOT NULL COMMENT 'Thời điểm hết hạn của JWT',
  `revoked_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'Thời điểm thu hồi JWT',

  INDEX `idx_revoked_tokens_expires_at` (`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Danh sách JWT đã thu hồi (denylist)';


-- ----------------------------------------------------------------------------
-- 17. Bảng `refresh_tokens`: Refresh Token xoay vòng (HttpOnly Cookie + Reuse Detection)
-- ----------------------------------------------------------------------------
CREATE TABLE `refresh_tokens` (
  `id` BIGINT AUTO_INCREMENT PRIMARY KEY,
  `user_id` VARCHAR(36) NOT NULL COMMENT 'Khóa ngoại người dùng (users.id)',
  `token_hash` VARCHAR(64) NOT NULL UNIQUE COMMENT 'SHA-256 hex digest của refresh token',
  `family_id` VARCHAR(36) NOT NULL COMMENT 'UUID định danh chuỗi xoay vòng phát hiện tái sử dụng',
  `remember_me` TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1: Persistent 7 ngày, 0: Session cookie 12 giờ',
  `expires_at` DATETIME NOT NULL COMMENT 'Thời điểm hết hạn (UTC naive)',
  `revoked_at` DATETIME DEFAULT NULL COMMENT 'Thời điểm bị thu hồi (UTC naive)',
  `replaced_by_id` BIGINT DEFAULT NULL COMMENT 'ID refresh token kế nhiệm sau khi xoay vòng',
  `ip_address` VARCHAR(64) DEFAULT NULL COMMENT 'Địa chỉ IP cấp/xoay vòng token',
  `user_agent` VARCHAR(255) DEFAULT NULL COMMENT 'User-Agent thiết bị',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'Thời điểm tạo (UTC naive)',

  CONSTRAINT `fk_refresh_tokens_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  INDEX `idx_refresh_tokens_user_id` (`user_id`),
  INDEX `idx_refresh_tokens_family_id` (`family_id`),
  INDEX `idx_refresh_tokens_expires_at` (`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Refresh Token xoay vòng qua HttpOnly Cookie';
