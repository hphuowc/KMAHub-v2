import { createContext, useContext, useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { KMA_CONFIG } from '../core/config.js';
import { KmaApi, isAbortError, resetUnauthorizedCooldown } from '../core/api.js';
import { extractCohort } from '../core/listUtils.js';
import { clearProtectedImageCache } from '../components/ProtectedImage.jsx';

const AuthContext = createContext(null);
const AUTH_CHANNEL_NAME = 'kma-auth';
export const SESSION_EXPIRED_NOTICE_KEY = 'kma_session_expired_notice';
const SESSION_EXPIRED_MESSAGE = 'Phiên đăng nhập đã hết hạn, vui lòng đăng nhập lại.';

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

function decodeJwtSubject(token) {
  if (!token || typeof token !== 'string') return '';
  try {
    const parts = token.split('.');
    if (parts.length < 2 || !parts[1]) return '';
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (base64.length % 4)) % 4;
    const padded = base64 + '='.repeat(padLen);
    if (typeof window === 'undefined' || typeof window.atob !== 'function') return '';
    const binary = window.atob(padded);
    let jsonStr = binary;
    try {
      jsonStr = decodeURIComponent(
        Array.from(binary, (ch) => `%${ch.charCodeAt(0).toString(16).padStart(2, '0')}`).join('')
      );
    } catch {
      jsonStr = binary;
    }
    const payload = JSON.parse(jsonStr);
    return payload?.sub !== undefined && payload?.sub !== null ? String(payload.sub) : '';
  } catch {
    return '';
  }
}

function readStoredUser() {
  const storage = getActiveStorage();
  const get = (key) => (storage ? storage.getItem(key) || '' : '');

  const token = get(K.TOKEN);
  const role = get(K.USER_ROLE).toLowerCase();
  const dbUserId = get(K.USER_DB_ID) || decodeJwtSubject(token);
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
  // Always clear both storages so a sessionStorage login never falls back to a stale localStorage account on 401
  clearAuthStorage();
  Object.entries(data).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') {
      storage.setItem(key, String(value));
    }
  });
}

function broadcastAuthMessage(payload) {
  if (typeof window === 'undefined' || typeof window.BroadcastChannel === 'undefined') return;
  try {
    const channel = new window.BroadcastChannel(AUTH_CHANNEL_NAME);
    channel.postMessage(payload);
    channel.close();
  } catch {
    // Ignore unsupported or restricted BroadcastChannel environments
  }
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
  const lastExpiredNoticeRef = useRef(0);
  const authEpochRef = useRef(0);
  const meAbortRef = useRef(null);
  const loginAbortRef = useRef(null);

  const bumpAuthEpoch = useCallback(() => {
    authEpochRef.current += 1;
    if (meAbortRef.current) {
      try {
        meAbortRef.current.abort();
      } catch {
        // ignore abort errors
      }
      meAbortRef.current = null;
    }
    if (loginAbortRef.current) {
      try {
        loginAbortRef.current.abort();
      } catch {
        // ignore abort errors
      }
      loginAbortRef.current = null;
    }
    return authEpochRef.current;
  }, []);

  const handleSessionExpired = useCallback(
    (message = SESSION_EXPIRED_MESSAGE) => {
      bumpAuthEpoch();
      const hadToken = Boolean(getActiveStorage()?.getItem(K.TOKEN));
      clearProtectedImageCache();
      clearAuthStorage();
      setUser(readStoredUser());

      if (hadToken) {
        const now = Date.now();
        if (now - lastExpiredNoticeRef.current > 2500) {
          lastExpiredNoticeRef.current = now;
          try {
            sessionStorage.setItem(SESSION_EXPIRED_NOTICE_KEY, message);
          } catch {
            // ignore storage errors
          }
        }
      }
    },
    [bumpAuthEpoch]
  );

  const persistProfileFromMe = useCallback((me, tokenOverride = null, storageOverride = null) => {
    const activeStorage = getActiveStorage();
    const targetStorage = storageOverride || activeStorage || sessionStorage;
    const token = tokenOverride || targetStorage.getItem(K.TOKEN) || '';
    const uid = me.student_code || me.username || '';
    const normalizedRole = (me.role || 'student').toLowerCase();
    const cohortVal =
      normalizedRole === 'student'
        ? extractCohort({ cohort: me.cohort, student_code: uid, class_name: me.class_name })
        : String(me.cohort || '').trim();

    writeAuthFields(targetStorage, {
      [K.TOKEN]: token,
      [K.USER_DB_ID]: me.id || '',
      [K.USER_ROLE]: normalizedRole,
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

    const epoch = authEpochRef.current;
    if (meAbortRef.current) {
      try {
        meAbortRef.current.abort();
      } catch {
        // ignore abort errors
      }
    }
    const controller = new AbortController();
    meAbortRef.current = controller;

    try {
      const me = await KmaApi.get('/auth/me', { signal: controller.signal });
      if (epoch !== authEpochRef.current) return null;
      const currentStorage = getActiveStorage();
      if (!currentStorage || currentStorage.getItem(K.TOKEN) !== token) return null;
      if (me && me.id) {
        return persistProfileFromMe(me, token, currentStorage);
      }
    } catch (err) {
      if (isAbortError(err) || epoch !== authEpochRef.current) {
        return null;
      }
      if (err?.status === 401) {
        handleSessionExpired();
      }
    } finally {
      if (meAbortRef.current === controller) {
        meAbortRef.current = null;
      }
    }
    return null;
  }, [persistProfileFromMe, handleSessionExpired]);

  useEffect(() => {
    if (getActiveStorage()) {
      refreshProfile();
    }
    return () => {
      if (meAbortRef.current) {
        try {
          meAbortRef.current.abort();
        } catch {
          // ignore abort errors
        }
        meAbortRef.current = null;
      }
      if (loginAbortRef.current) {
        try {
          loginAbortRef.current.abort();
        } catch {
          // ignore abort errors
        }
        loginAbortRef.current = null;
      }
    };
  }, [refreshProfile]);

  useEffect(() => {
    const handleUnauthorized = (e) => {
      const msg = e?.detail?.message || SESSION_EXPIRED_MESSAGE;
      handleSessionExpired(msg);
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
          bumpAuthEpoch();
          clearProtectedImageCache();
        }
        setUser(readStoredUser());
      }
    };

    let authChannel = null;
    if (typeof window !== 'undefined' && typeof window.BroadcastChannel !== 'undefined') {
      try {
        authChannel = new window.BroadcastChannel(AUTH_CHANNEL_NAME);
        authChannel.onmessage = (event) => {
          if (event?.data?.type === 'logout-all') {
            bumpAuthEpoch();
            clearProtectedImageCache();
            clearAuthStorage();
            setUser(readStoredUser());
          }
        };
      } catch {
        authChannel = null;
      }
    }

    window.addEventListener('kma:unauthorized', handleUnauthorized);
    window.addEventListener('kma:must-change-pw', handleMustChangePw);
    window.addEventListener('storage', handleStorageSync);
    return () => {
      window.removeEventListener('kma:unauthorized', handleUnauthorized);
      window.removeEventListener('kma:must-change-pw', handleMustChangePw);
      window.removeEventListener('storage', handleStorageSync);
      if (authChannel) {
        try {
          authChannel.close();
        } catch {
          // ignore close errors
        }
      }
    };
  }, [handleSessionExpired, bumpAuthEpoch]);

  const login = useCallback(
    async (rawUserInput, rawPassword, rememberMe = false) => {
      const rawUser = (rawUserInput || '').trim();
      const password = rawPassword || '';
      const storage = rememberMe ? localStorage : sessionStorage;

      if (!rawUser || !password) {
        throw new Error('Vui lòng nhập đầy đủ tên đăng nhập và mật khẩu.');
      }

      const loginEpoch = bumpAuthEpoch();
      const loginController = new AbortController();
      loginAbortRef.current = loginController;
      const epochChangedError = () => new Error('Phiên đăng nhập đã thay đổi, vui lòng thử lại.');

      try {
        let res;
        try {
          res = await KmaApi.post(
            '/auth/login',
            {
              username: rawUser,
              password,
            },
            { signal: loginController.signal }
          );
        } catch (err) {
          if (loginEpoch !== authEpochRef.current) {
            throw epochChangedError();
          }
          throw err;
        }

        if (loginEpoch !== authEpochRef.current) {
          throw epochChangedError();
        }

        if (!res || !res.access_token) {
          throw new Error('Phản hồi xác thực không hợp lệ từ máy chủ.');
        }

        resetUnauthorizedCooldown();
        lastExpiredNoticeRef.current = 0;
        try {
          sessionStorage.removeItem(SESSION_EXPIRED_NOTICE_KEY);
        } catch {
          // ignore storage errors
        }
        clearProtectedImageCache();

        const uid = res.user_id || rawUser;
        const normalizedRole = (res.role || 'student').toLowerCase();
        const derivedCohort =
          normalizedRole === 'student'
            ? extractCohort({ cohort: res.cohort, student_code: uid, class_name: res.class_name })
            : String(res.cohort || '').trim();

        writeAuthFields(storage, {
          [K.TOKEN]: res.access_token,
          [K.USER_DB_ID]: res.db_user_id || '',
          [K.USER_ROLE]: normalizedRole,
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
          const me = await KmaApi.get('/auth/me', { signal: loginController.signal });
          if (loginEpoch !== authEpochRef.current) {
            throw epochChangedError();
          }
          if (me && me.id) {
            return persistProfileFromMe(me, res.access_token, storage);
          }
        } catch (err) {
          if (loginEpoch !== authEpochRef.current) {
            throw epochChangedError();
          }
          clearProtectedImageCache();
          clearStorageAuthKeys(storage);
          setUser(readStoredUser());
          throw err;
        }

        if (loginEpoch !== authEpochRef.current) {
          throw epochChangedError();
        }

        const nextUser = readStoredUser();
        if (!nextUser.isAuthenticated) {
          throw new Error('Không thể xác thực phiên đăng nhập từ máy chủ.');
        }
        setUser(nextUser);
        return nextUser;
      } finally {
        if (loginAbortRef.current === loginController) {
          loginAbortRef.current = null;
        }
      }
    },
    [persistProfileFromMe, bumpAuthEpoch]
  );

  const updateSessionToken = useCallback(
    (newToken, mustChangePassword = false) => {
      bumpAuthEpoch();
      const targetStorage = getActiveStorage() || sessionStorage;
      if (newToken) {
        targetStorage.setItem(K.TOKEN, newToken);
      }
      targetStorage.setItem(K.USER_MUST_CHANGE_PW, mustChangePassword ? 'true' : 'false');
      setUser(readStoredUser());
    },
    [bumpAuthEpoch]
  );

  const logout = useCallback(() => {
    bumpAuthEpoch();
    if (getActiveStorage()?.getItem(K.TOKEN)) {
      KmaApi.post('/auth/logout', {}, { skipAuthEvents: true }).catch(() => {});
    }
    clearProtectedImageCache();
    clearAuthStorage();
    setUser(readStoredUser());
  }, [bumpAuthEpoch]);

  const logoutAll = useCallback(async () => {
    bumpAuthEpoch();
    try {
      await KmaApi.post('/auth/logout-all', {}, { skipAuthEvents: true });
    } catch {
      // Proceed clearing auth keys even if token was already expired
    }
    bumpAuthEpoch();
    clearProtectedImageCache();
    clearAuthStorage();
    broadcastAuthMessage({ type: 'logout-all' });
    setUser(readStoredUser());
  }, [bumpAuthEpoch]);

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
