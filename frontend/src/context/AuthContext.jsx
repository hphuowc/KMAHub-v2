import { createContext, useContext, useState, useCallback, useEffect, useMemo } from 'react';
import { KMA_CONFIG } from '../core/config.js';
import { KmaApi } from '../core/api.js';
import { clearProtectedImageCache } from '../components/ProtectedImage.jsx';

const AuthContext = createContext(null);

const K = KMA_CONFIG.STORAGE_KEYS;
const AUTH_KEYS = [
  K.TOKEN,
  K.USER_DB_ID,
  K.USER_ROLE,
  K.USER_NAME,
  K.USER_ID,
  K.USER_EMAIL,
  K.USER_CLASS,
  K.USER_COHORT,
  K.USER_DEPT,
  K.USER_AVATAR,
  K.USER_HAS_FACE,
  K.USER_FACE_UPDATED_AT,
  K.USER_MUST_CHANGE_PW,
];

function getItemAny(key) {
  return localStorage.getItem(key) || sessionStorage.getItem(key) || '';
}

function readStoredUser() {
  const token = getItemAny(K.TOKEN);
  const role = getItemAny(K.USER_ROLE).toLowerCase();
  const dbUserId = getItemAny(K.USER_DB_ID);
  const userId = getItemAny(K.USER_ID);
  const userName = getItemAny(K.USER_NAME);
  const email = getItemAny(K.USER_EMAIL);
  const classCode = getItemAny(K.USER_CLASS);
  const cohort = getItemAny(K.USER_COHORT);
  const department = getItemAny(K.USER_DEPT);
  const avatarUrl = getItemAny(K.USER_AVATAR);
  const hasFaceProfile = getItemAny(K.USER_HAS_FACE) === 'true';
  const faceUpdatedAt = getItemAny(K.USER_FACE_UPDATED_AT);
  const mustChangePassword = getItemAny(K.USER_MUST_CHANGE_PW) === 'true';

  return {
    isAuthenticated: Boolean(token && role),
    token,
    dbUserId,
    role,
    userId,
    userName,
    email,
    classCode,
    cohort,
    department,
    avatarUrl,
    hasFaceProfile,
    faceUpdatedAt,
    mustChangePassword,
  };
}

function clearAuthStorage() {
  AUTH_KEYS.forEach((key) => {
    localStorage.removeItem(key);
    sessionStorage.removeItem(key);
  });
}

function writeAuthFields(storage, data) {
  clearAuthStorage();
  Object.entries(data).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') {
      storage.setItem(key, String(value));
    }
  });
}

export function getHomePathForRole(role) {
  if (role === 'admin') return '/admin/dashboard';
  if (role === 'btc') return '/btc/dashboard';
  if (role === 'student') return '/student/home';
  return '/login';
}

export function getAccountPathForRole(role) {
  if (role === 'admin') return '/admin/account';
  if (role === 'btc') return '/btc/account';
  return '/student/account';
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(readStoredUser);

  const persistProfileFromMe = useCallback((me, tokenOverride = null, storageOverride = null) => {
    const token = tokenOverride || getItemAny(K.TOKEN);
    const targetStorage =
      storageOverride || (localStorage.getItem(K.TOKEN) ? localStorage : sessionStorage);
    const uid = me.student_code || me.username || '';
    const cohortVal =
      me.cohort ||
      (me.role === 'student' && /^[A-Z]{2}\d{2}/i.test(uid) ? uid.slice(0, 4).toUpperCase() : '');

    writeAuthFields(targetStorage, {
      [K.TOKEN]: token,
      [K.USER_DB_ID]: me.id || '',
      [K.USER_ROLE]: (me.role || 'student').toLowerCase(),
      [K.USER_NAME]: me.full_name || uid,
      [K.USER_ID]: uid,
      [K.USER_EMAIL]: me.email || '',
      [K.USER_CLASS]: me.class_name || '',
      [K.USER_COHORT]: cohortVal,
      [K.USER_DEPT]: me.faculty || me.management_scope || '',
      [K.USER_AVATAR]: (me.role === 'student' ? me.face_image_url || me.avatar_url : me.avatar_url) || '',
      [K.USER_HAS_FACE]: me.has_face_profile ? 'true' : 'false',
      [K.USER_FACE_UPDATED_AT]: me.face_updated_at || '',
      [K.USER_MUST_CHANGE_PW]: me.must_change_password ? 'true' : 'false',
    });

    const nextUser = readStoredUser();
    setUser(nextUser);
    return nextUser;
  }, []);

  const refreshProfile = useCallback(async () => {
    const token = getItemAny(K.TOKEN);
    if (!token) return null;
    try {
      const me = await KmaApi.get('/auth/me');
      if (me && me.id) {
        return persistProfileFromMe(me, token);
      }
    } catch (err) {
      const msg = String(err?.message || '');
      if (
        msg.includes('401') ||
        msg.includes('hết hạn') ||
        msg.includes('không hợp lệ') ||
        msg.includes('vô hiệu') ||
        msg.includes('thu hồi')
      ) {
        clearProtectedImageCache();
        clearAuthStorage();
        setUser(readStoredUser());
      }
    }
    return null;
  }, [persistProfileFromMe]);

  useEffect(() => {
    if (getItemAny(K.TOKEN)) {
      refreshProfile();
    }
  }, [refreshProfile]);

  const login = useCallback(
    async (rawUserInput, rawPassword, rememberMe = true) => {
      const rawUser = (rawUserInput || '').trim();
      const password = rawPassword || '';
      const storage = rememberMe ? localStorage : sessionStorage;

      if (!rawUser || !password) {
        throw new Error('Vui lòng nhập đầy đủ tên đăng nhập và mật khẩu.');
      }

      const prevDbUserId = getItemAny(K.USER_DB_ID);
      const res = await KmaApi.post('/auth/login', {
        username: rawUser,
        password,
      });

      if (!res || !res.access_token) {
        throw new Error('Phản hồi xác thực không hợp lệ từ máy chủ.');
      }

      if (prevDbUserId && res.db_user_id && prevDbUserId !== res.db_user_id) {
        clearProtectedImageCache();
      }

      const uid = res.user_id || rawUser;
      const derivedCohort =
        res.cohort ||
        (res.role === 'student' && /^[A-Z]{2}\d{2}/i.test(uid) ? uid.slice(0, 4).toUpperCase() : '');

      writeAuthFields(storage, {
        [K.TOKEN]: res.access_token,
        [K.USER_DB_ID]: res.db_user_id || '',
        [K.USER_ROLE]: (res.role || 'student').toLowerCase(),
        [K.USER_NAME]: res.full_name || rawUser,
        [K.USER_ID]: uid,
        [K.USER_EMAIL]: res.email || '',
        [K.USER_CLASS]: res.class_name || '',
        [K.USER_COHORT]: derivedCohort,
        [K.USER_DEPT]: res.faculty || '',
        [K.USER_AVATAR]: res.avatar_url || '',
        [K.USER_HAS_FACE]: res.has_face_profile ? 'true' : 'false',
        [K.USER_FACE_UPDATED_AT]: res.face_updated_at || '',
        [K.USER_MUST_CHANGE_PW]: res.must_change_password ? 'true' : 'false',
      });

      try {
        const me = await KmaApi.get('/auth/me');
        if (me && me.id) {
          return persistProfileFromMe(me, res.access_token, storage);
        }
      } catch {
        // Keep login payload fields if /me temporarily fails
      }

      const nextUser = readStoredUser();
      setUser(nextUser);
      return nextUser;
    },
    [persistProfileFromMe]
  );

  const updateSessionToken = useCallback((newToken, mustChangePassword = false) => {
    const targetStorage = localStorage.getItem(K.TOKEN) ? localStorage : sessionStorage;
    if (newToken) {
      targetStorage.setItem(K.TOKEN, newToken);
    }
    targetStorage.setItem(K.USER_MUST_CHANGE_PW, mustChangePassword ? 'true' : 'false');
    setUser(readStoredUser());
  }, []);

  const logout = useCallback((clearAll = false) => {
    clearProtectedImageCache();
    if (clearAll) {
      localStorage.clear();
      sessionStorage.clear();
    } else {
      clearAuthStorage();
    }
    setUser(readStoredUser());
  }, []);

  const logoutAll = useCallback(async () => {
    try {
      await KmaApi.post('/auth/logout-all', {});
    } catch {
      // Proceed clearing local storage even if token was already expired
    }
    clearProtectedImageCache();
    localStorage.clear();
    sessionStorage.clear();
    setUser(readStoredUser());
  }, []);

  const contextValue = useMemo(
    () => ({ user, login, logout, logoutAll, refreshProfile, updateSessionToken }),
    [user, login, logout, logoutAll, refreshProfile, updateSessionToken]
  );

  return <AuthContext.Provider value={contextValue}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
