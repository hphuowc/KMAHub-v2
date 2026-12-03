-- ============================================================================
-- KMA Hub — Clean Public / Synthetic Seed Data (ZERO Real Student PII / Biometrics)
-- File: database/seed_data_public_clean.sql
--
-- MỤC ĐÍCH:
--   Bộ dữ liệu khởi tạo sạch dùng cho môi trường công khai (public GitHub),
--   CI/CD, hoặc triển khai mới mà KHÔNG chứa ảnh chân dung thật, vector 512-D
--   hay thông tin định danh sinh viên thật.
--
-- CẢNH BÁO BẢO MẬT (OPERATORS — READ BEFORE DEPLOYING):
--   Tất cả 5 tài khoản mẫu dưới đây đều có `must_change_password = 1` để BẮT BUỘC
--   đổi mật khẩu ngay lần đăng nhập đầu tiên. Hãy đổi mật khẩu ngay lập tức hoặc
--   tạo tài khoản quản trị riêng trước khi mở truy cập môi trường thật:
--     * admin          / ChangeMe@Admin!2026  (Role: admin)
--     * btc_doantruong / ChangeMe@Btc1!2026   (Role: btc)
--     * clb_ai_kma     / ChangeMe@Btc2!2026   (Role: btc)
--     * sv_demo_01     / ChangeMe@Sv01!2026   (Role: student, MSSV: AT990001)
--     * sv_demo_02     / ChangeMe@Sv02!2026   (Role: student, MSSV: CT990002)
-- ============================================================================

USE `kma_hub`;

SET FOREIGN_KEY_CHECKS = 0;

-- 1. CATEGORIES (4 records)
INSERT INTO `categories` (`id`, `code`, `slug`, `name`, `description`, `min_drl`, `max_drl`, `is_active`) VALUES
  (1, 'DM-HOITHAO', 'hoithao', 'Hội thảo khoa học & Công nghệ', 'Hội thảo chuyên đề An toàn thông tin, Công nghệ thông tin, Điện tử viễn thông', 5, 15, 1),
  (2, 'DM-KYNANG', 'kynang', 'Kỹ năng mềm & Hướng nghiệp', 'Tọa đàm kỹ năng sinh viên, ngày hội việc làm và giao lưu doanh nghiệp', 5, 10, 1),
  (3, 'DM-TINHNGUYEN', 'tinhnguyen', 'Tình nguyện & Phong trào KMA', 'Hiến máu nhân đạo, Mùa hè xanh, Tiếp sức mùa thi và hoạt động Đoàn - Hội', 5, 15, 1),
  (4, 'DM-VANHOA', 'vanhoa', 'Văn hóa & Thể dục thể thao', 'Giải thể thao truyền thống, hội diễn văn nghệ và ngày hội sinh viên KMA', 5, 10, 1);

-- 2. LOCATIONS (5 campus locations)
INSERT INTO `locations` (`id`, `name`, `address`, `latitude`, `longitude`, `default_radius`, `is_active`) VALUES
  (1, 'Hội trường A1 | Học viện KMA', 'Học viện Kỹ thuật Mật mã, 141 Chiến Thắng, Tân Triều, Thanh Trì, Hà Nội', 20.98083300, 105.79583300, 50, 1),
  (2, 'Hội trường B2 | Học viện KMA', 'Học viện Kỹ thuật Mật mã, 141 Chiến Thắng, Tân Triều, Thanh Trì, Hà Nội', 20.98125000, 105.79611100, 50, 1),
  (3, 'Sân trường Học viện KMA', 'Khuôn viên trung tâm | 141 Chiến Thắng, Tân Triều, Thanh Trì, Hà Nội', 20.98100000, 105.79600000, 100, 1),
  (4, 'Nhà thi đấu Đa năng KMA', 'Khu thể chất | 141 Chiến Thắng, Tân Triều, Thanh Trì, Hà Nội', 20.98055000, 105.79545000, 60, 1),
  (5, 'Phòng Lab An toàn Thông tin | Tòa TA2', 'Tòa nhà TA2 | 141 Chiến Thắng, Tân Triều, Thanh Trì, Hà Nội', 20.98140000, 105.79630000, 40, 1);

-- 3. SYSTEM_CONFIGS (10 records)
INSERT INTO `system_configs` (`id`, `config_key`, `config_value`, `description`, `updated_by`) VALUES
  (1, 'ai_model', 'InsightFace ArcFace', 'Mô hình trích xuất đặc trưng khuôn mặt', 'u_admin_001'),
  (2, 'face_threshold_percent', '55.0', 'Ngưỡng so khớp khuôn mặt tối thiểu InsightFace ArcFace (50% - 60%, mặc định 55%)', 'u_admin_001'),
  (3, 'min_face_res', '150 x 150 px', 'Độ phân giải khuôn mặt tối thiểu khi chụp', 'u_admin_001'),
  (4, 'default_radius', '50.0', 'Bán kính GPS hợp lệ mặc định (mét)', 'u_admin_001'),
  (5, 'max_gps_acc', '100.0', 'Độ lệch GPS tối đa cho phép của thiết bị di động (mét)', 'u_admin_001'),
  (6, 'checkin_window_before', '30', 'Thời gian mở Check-in trước sự kiện (phút)', 'u_admin_001'),
  (7, 'checkin_window_after', '30', 'Thời gian đóng Check-in sau bắt đầu (phút)', 'u_admin_001'),
  (8, 'checkout_window_before', '30', 'Thời gian mở Check-out trước kết thúc (phút)', 'u_admin_001'),
  (9, 'checkout_window_after', '30', 'Thời gian đóng Check-out sau kết thúc (phút)', 'u_admin_001'),
  (10, 'makeup_hours_after_end', '24', 'Khung giờ cho phép nộp đơn điểm danh bù sau sự kiện (giờ)', 'u_admin_001');

-- 4. USERS (5 synthetic accounts: 1 Admin, 2 BTC, 2 Demo Students — all require password change)
INSERT INTO `users` (
  `id`, `username`, `email`, `password_hash`, `role`, `full_name`, `phone`, `avatar_url`,
  `student_code`, `class_name`, `cohort`, `faculty`, `birth_date`,
  `unit_code`, `management_scope`, `face_encoding`, `face_registered_at`,
  `is_active`, `token_version`, `must_change_password`
) VALUES
  ('u_admin_001', 'admin', 'admin@actvn.edu.vn', '$2b$12$ibbsNSgBIDO/axJ3qp4AeO5I81v5NR20YsCymJZpXahzugQPNQPwS', 'admin', 'Quản trị viên Hệ thống (Demo)', NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'KMA_ADMIN', 'Toàn quyền hệ thống', NULL, NULL, 1, 1, 1),
  ('u_btc_001', 'btc_doantruong', 'btc_doantruong@actvn.edu.vn', '$2b$12$MwITNNAc8hJLAljKQja9J.KmJdtDWAJ4Xr4qiN.HcGaqb8HOZrcjm', 'btc', 'Đoàn Thanh Niên — Ban Tổ Chức KMA (Demo)', NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'BTC_DOANTRUONG', 'Sự kiện sinh viên toàn Học viện', NULL, NULL, 1, 1, 1),
  ('u_btc_002', 'clb_ai_kma', 'clb_ai@actvn.edu.vn', '$2b$12$4NjrG7OHHdhrArHqagABquoWBuBNHL23wzIYSaO/aezqanUf7aN/K', 'btc', 'CLB Trí tuệ Nhân tạo KMA (Demo)', NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'CLB_AI_KMA', 'Cuộc thi & Hội thảo AI', NULL, NULL, 1, 1, 1),
  ('u_sv_demo_001', 'sv_demo_01', 'sv_demo_01@actvn.edu.vn', '$2b$12$HjgJaHw6g03lBWwZIVch/.7t1tRWiX0fK/UYx67tinKMJgL5KTfke', 'student', 'Nguyễn Văn Mẫu Một', NULL, NULL, 'AT990001', 'AT99A', 'AT99', 'An toàn thông tin', NULL, NULL, NULL, NULL, NULL, 1, 1, 1),
  ('u_sv_demo_002', 'sv_demo_02', 'sv_demo_02@actvn.edu.vn', '$2b$12$Afpu2FeibDiiuBPpFKdl7OWLEJrIB19j/LI8OcvnYx/QaH6.HLB42', 'student', 'Trần Thị Mẫu Hai', NULL, NULL, 'CT990002', 'CT99A', 'CT99', 'Công nghệ thông tin', NULL, NULL, NULL, NULL, NULL, 1, 1, 1);

-- 5. EVENTS (3 relative-date sample events, current_seats = 0)
INSERT INTO `events` (
  `id`, `title`, `category_id`, `organizer_id`, `organizer_name`, `target_audience`,
  `location_id`, `location_name`, `latitude`, `longitude`, `radius_meters`,
  `start_time`, `end_time`, `registration_deadline`, `drl_points`, `max_seats`, `current_seats`,
  `description`, `banner_url`, `status`, `moderation_status`, `registration_open`,
  `attendance_mode`, `kiosk_secret`, `manual_phase`, `manual_phase_expires_at`, `midcheck_enabled`
) VALUES
  (
    'demo_cyber_upcoming',
    'Hội thảo An ninh mạng & Mật mã Ứng dụng (Mẫu)',
    1,
    'u_btc_001',
    'Khoa An toàn Thông tin phối hợp Đoàn Thanh niên KMA',
    'Toàn thể sinh viên Học viện KMA',
    1,
    'Hội trường A1 | Học viện KMA',
    20.98083300,
    105.79583300,
    50,
    DATE_ADD(NOW(), INTERVAL 3 DAY),
    DATE_ADD(DATE_ADD(NOW(), INTERVAL 3 DAY), INTERVAL 3 HOUR),
    DATE_ADD(NOW(), INTERVAL 2 DAY),
    10,
    120,
    0,
    'Sự kiện mẫu minh họa chế độ điểm danh Kiosk QR xoay vòng kết hợp định vị GPS khuôn viên.',
    NULL,
    'upcoming',
    'approved',
    1,
    'kiosk_qr',
    NULL,
    NULL,
    NULL,
    0
  ),
  (
    'demo_ai_ongoing',
    'Ngày hội AI Innovation & Thị giác Máy tính (Mẫu)',
    1,
    'u_btc_002',
    'CLB Trí tuệ Nhân tạo KMA',
    'Sinh viên yêu thích AI & lập trình toàn Học viện',
    3,
    'Sân trường Học viện KMA',
    20.98100000,
    105.79600000,
    100,
    DATE_SUB(NOW(), INTERVAL 15 MINUTE),
    DATE_ADD(NOW(), INTERVAL 2 HOUR),
    DATE_SUB(NOW(), INTERVAL 1 DAY),
    15,
    200,
    0,
    'Sự kiện mẫu đang diễn ra ngoài trời với chế độ GPS Geofencing độc lập và bật mốc điểm danh giữa giờ.',
    NULL,
    'ongoing',
    'approved',
    1,
    'gps_only',
    NULL,
    NULL,
    NULL,
    1
  ),
  (
    'demo_skills_ended',
    'Tọa đàm Kỹ năng Nghề nghiệp & Phỏng vấn Công nghệ (Mẫu)',
    2,
    'u_btc_001',
    'Hội Sinh viên Học viện KMA',
    'Sinh viên năm 2, 3, 4 các khoa kỹ thuật',
    2,
    'Hội trường B2 | Học viện KMA',
    20.98125000,
    105.79611100,
    50,
    DATE_SUB(NOW(), INTERVAL 48 HOUR),
    DATE_SUB(NOW(), INTERVAL 45 HOUR),
    DATE_SUB(NOW(), INTERVAL 72 HOUR),
    5,
    100,
    0,
    'Sự kiện mẫu đã kết thúc phục vụ kiểm thử tra cứu lịch sử tham gia và quy trình điểm danh bù.',
    NULL,
    'ended',
    'approved',
    0,
    'kiosk_qr',
    NULL,
    NULL,
    NULL,
    0
  );

-- 6. EVENT_AGENDAS (8 sample agenda items matching schema.sql columns)
INSERT INTO `event_agendas` (`id`, `event_id`, `time_slot`, `title`, `description`, `order_index`) VALUES
  (1, 'demo_cyber_upcoming', '08:00 - 08:30', 'Check-in đại biểu & sinh viên', 'Điểm danh Kiosk QR + GPS + AI Face Verification tại sảnh Hội trường A1', 1),
  (2, 'demo_cyber_upcoming', '08:30 - 10:00', 'Phiên 1: Xu hướng An toàn Thông tin thế hệ mới', 'Trình bày chuyên đề bởi khách mời doanh nghiệp và giảng viên Học viện', 2),
  (3, 'demo_cyber_upcoming', '10:00 - 11:00', 'Phiên 2: Hỏi đáp & Check-out', 'Trao đổi mở với sinh viên và hoàn tất Check-out nhận +10 ĐRL', 3),
  (4, 'demo_ai_ongoing', '13:30 - 14:00', 'Khai mạc & Check-in ngoài trời', 'Điểm danh GPS Geofencing + xác thực khuôn mặt tại Sân trường KMA', 1),
  (5, 'demo_ai_ongoing', '14:00 - 15:15', 'Trình diễn mô hình Computer Vision & Điểm danh giữa giờ', 'Trải nghiệm ứng dụng AI thực tế và thực hiện mốc Mid-check', 2),
  (6, 'demo_ai_ongoing', '15:15 - 15:45', 'Tổng kết & Check-out', 'Hoàn tất phiên điểm danh cuối giờ để cộng +15 ĐRL', 3),
  (7, 'demo_skills_ended', '14:00 - 15:30', 'Kỹ năng viết CV & Phỏng vấn kỹ thuật', 'Chia sẻ kinh nghiệm thực chiến từ các kỹ sư phần mềm', 1),
  (8, 'demo_skills_ended', '15:30 - 17:00', 'Mock Interview & Tổng kết sự kiện', 'Phỏng vấn thử trực tiếp và hoàn tất điểm danh Check-out', 2);

SET FOREIGN_KEY_CHECKS = 1;
