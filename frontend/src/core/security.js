/**
 * KMA Hub — Tiện ích an toàn phiên làm việc Frontend
 * File: src/core/security.js
 *
 * Lưu ý kiến trúc: Không chặn DevTools, chuột phải hay phím tắt trình duyệt
 * vì gây lỗi trải nghiệm trên màn hình phụ/resize và không thay thế bảo mật Backend.
 * Bảo mật thực sự được xử lý tại API (JWT/Cookie, RBAC, IDOR, Rate Limit).
 */

export function initSecurity() {
  // Giữ điểm khởi tạo tương thích với useSecurityGuard; dọn overlay cũ nếu còn sót.
  if (typeof document !== 'undefined') {
    const staleOverlay = document.getElementById('kma-security-overlay');
    if (staleOverlay) staleOverlay.remove();
  }
}

export default { initSecurity };
