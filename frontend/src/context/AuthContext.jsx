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

function getActiveStorage() {
  if (sessionStorage.getItem(K.TOKEN)) return sessionStorage;
  if (localStorage.getItem(K.TOKEN)) return localStorage;
  return null;
}

function readStoredUser() {
  const storage = getActiveStorage();
  const get = (key) => (storage ? storage.getItem(key) || '' : '');

  const token = get(K.TOKEN);
  const role = get(K.USER_ROLE).toLowerCase();
  const dbUserId = get(K.USER_DB_ID);
  const userId = get(K.USER_ID);
  const userName = get(K.USER_NAME);
  const email = get(K.USER_EMAIL);
  const classCode = get(K.USER_CLASS);
  const cohort = get(K.USER_COHORT);
  const department = get(K.USER_DEPT);
  const avatarUrl = get(K.USER_AVATAR);
  const hasFaceProfile = get(K.USER_HAS_FACE) === 'true';
  const faceUpdatedAt = get(K.USER_FACE_UPDATED_AT);
  const mustChangePassword = get(K.USER_MUST_CHANGE_PW) === 'true';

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

function clearStorageAuthKeys(storage) {
  AUTH_KEYS.forEach((key) => {
    storage.removeItem(key);
  });
}

function clearAuthStorage() {
  clearStorageAuthKeys(localStorage);
  clearStorageAuthKeys(sessionStorage);
}

function writeAuthFields(storage, data) {
  clearStorageAuthKeys(storage);
  if (storage === localStorage) {
    // Clear tab-scoped sessionStorage so stale session keys do not shadow the new localStorage login
    clearStorageAuthKeys(sessionStorage);
  }
  Object.entries(data).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') {
      storage.setItem(key, String(value));
    }
  });
}

function deriveStudentCohort(role, uid, directCohort) {
  if (directCohort) return directCohort;
  if (String(role || '').toLowerCase() !== 'student') return '';
  const match = String(uid || '').trim().match(/^([A-Z]{2,3}\d{2})/i);
  return match ? match[1].toUpperCase() : '';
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
    const activeStorage = getActiveStorage();
    const targetStorage = storageOverride || activeStorage || sessionStorage;
    const token = tokenOverride || targetStorage.getItem(K.TOKEN) || '';
    const uid = me.student_code || me.username || '';
    const cohortVal = deriveStudentCohort(me.role, uid, me.cohort);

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
    const activeStorage = getActiveStorage();
    const token = activeStorage ? activeStorage.getItem(K.TOKEN) : '';
    if (!token) return null;
    try {
      const me = await KmaApi.get('/auth/me');
      if (me && me.id) {
        return persistProfileFromMe(me, token, activeStorage);
      }
    } catch (err) {
      if (err?.status === 401) {
        clearProtectedImageCache();
        if (activeStorage) {
          clearStorageAuthKeys(activeStorage);
        } else {
          clearAuthStorage();
        }
        setUser(readStoredUser());
      }
    }
    return null;
  }, [persistProfileFromMe]);

  useEffect(() => {
    if (getActiveStorage()) {
      refreshProfile();
    }
  }, [refreshProfile]);

  useEffect(() => {
    const handleUnauthorized = () => {
      clearProtectedImageCache();
      const activeStorage = getActiveStorage();
      if (activeStorage) {
        clearStorageAuthKeys(activeStorage);
      } else {
        clearAuthStorage();
      }
      setUser(readStoredUser());
    };

    const handleMustChangePw = () => {
      const targetStorage = getActiveStorage();
      if (targetStorage && targetStorage.getItem(K.TOKEN)) {
        targetStorage.setItem(K.USER_MUST_CHANGE_PW, 'true');
        setUser(readStoredUser());
      }
    };

    const handleStorageSync = (e) => {
      // storage event only fires for localStorage changes from other tabs.
      // Do not overwrite an active tab-scoped sessionStorage login.
      if (sessionStorage.getItem(K.TOKEN)) return;
      if (e.key === null || AUTH_KEYS.includes(e.key)) {
        if (e.key === null || e.key === K.TOKEN || e.key === K.USER_DB_ID) {
          clearProtectedImageCache();
        }
        setUser(readStoredUser());
      }
    };

    window.addEventListener('kma:unauthorized', handleUnauthorized);
    window.addEventListener('kma:must-change-pw', handleMustChangePw);
    window.addEventListener('storage', handleStorageSync);
    return () => {
      window.removeEventListener('kma:unauthorized', handleUnauthorized);
      window.removeEventListener('kma:must-change-pw', handleMustChangePw);
      window.removeEventListener('storage', handleStorageSync);
    };
  }, []);

  const login = useCallback(
    async (rawUserInput, rawPassword, rememberMe = false) => {
      const rawUser = (rawUserInput || '').trim();
      const password = rawPassword || '';
      const storage = rememberMe ? localStorage : sessionStorage;

      if (!rawUser || !password) {
        throw new Error('Vui lòng nhập đầy đủ tên đăng nhập và mật khẩu.');
      }

      const res = await KmaApi.post('/auth/login', {
        username: rawUser,
        password,
      });

      if (!res || !res.access_token) {
        throw new Error('Phản hồi xác thực không hợp lệ từ máy chủ.');
      }

      clearProtectedImageCache();

      const uid = res.user_id || rawUser;
      const derivedCohort = deriveStudentCohort(res.role, uid, res.cohort);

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
      } catch (err) {
        clearProtectedImageCache();
        clearStorageAuthKeys(storage);
        setUser(readStoredUser());
        throw err;
      }

      const nextUser = readStoredUser();
      if (!nextUser.isAuthenticated) {
        throw new Error('Không thể xác thực phiên đăng nhập từ máy chủ.');
      }
      setUser(nextUser);
      return nextUser;
    },
    [persistProfileFromMe]
  );

  const updateSessionToken = useCallback((newToken, mustChangePassword = false) => {
    const targetStorage = getActiveStorage() || sessionStorage;
    if (newToken) {
      targetStorage.setItem(K.TOKEN, newToken);
    }
    targetStorage.setItem(K.USER_MUST_CHANGE_PW, mustChangePassword ? 'true' : 'false');
    setUser(readStoredUser());
  }, []);

  const logout = useCallback(() => {
    if (getActiveStorage()?.getItem(K.TOKEN)) {
      KmaApi.post('/auth/logout', {}).catch(() => {});
    }
    clearProtectedImageCache();
    clearAuthStorage();
    setUser(readStoredUser());
  }, []);

  const logoutAll = useCallback(async () => {
    try {
      await KmaApi.post('/auth/logout-all', {});
    } catch {
      // Proceed clearing auth keys even if token was already expired
    }
    clearProtectedImageCache();
    clearAuthStorage();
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
