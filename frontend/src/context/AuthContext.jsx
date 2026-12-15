import { createContext, useContext, useState, useCallback, useEffect, useMemo, useRef } from 'react';
import {
  KmaApi,
  isAbortError,
  resetUnauthorizedCooldown,
  setAccessToken,
  getAccessToken,
  clearAccessToken,
  clearLegacyAuthStorage,
  refreshAccessToken,
} from '../core/api.js';
import { extractCohort } from '../core/listUtils.js';
import { clearProtectedImageCache } from '../components/ProtectedImage.jsx';

const AuthContext = createContext(null);
const AUTH_CHANNEL_NAME = 'kma-auth';
export const SESSION_EXPIRED_NOTICE_KEY = 'kma_session_expired_notice';
const SESSION_EXPIRED_MESSAGE = 'Phiên đăng nhập đã hết hạn, vui lòng đăng nhập lại.';

const EMPTY_USER = Object.freeze({
  isAuthenticated: false,
  token: '',
  dbUserId: '',
  role: '',
  userId: '',
  userName: '',
  email: '',
  classCode: '',
  cohort: '',
  department: '',
  avatarUrl: '',
  hasFaceProfile: false,
  faceUpdatedAt: '',
  mustChangePassword: false,
});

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

function buildUserState(profile, token) {
  const safeToken = String(token || getAccessToken() || '').trim();
  if (!profile || !safeToken) {
    return EMPTY_USER;
  }
  const normalizedRole = String(profile.role || 'student').toLowerCase();
  const uid = String(profile.student_code || profile.user_id || profile.username || '').trim();
  const dbUserId = String(profile.id || profile.db_user_id || decodeJwtSubject(safeToken) || '').trim();
  const cohortVal =
    normalizedRole === 'student'
      ? extractCohort({ cohort: profile.cohort, student_code: uid, class_name: profile.class_name })
      : String(profile.cohort || '').trim();
  const avatarUrl =
    (normalizedRole === 'student'
      ? profile.face_image_url || profile.avatar_url
      : profile.avatar_url) || '';

  return {
    isAuthenticated: Boolean(safeToken && normalizedRole),
    token: safeToken,
    dbUserId,
    role: normalizedRole,
    userId: uid,
    userName: String(profile.full_name || uid || '').trim(),
    email: String(profile.email || '').trim(),
    classCode: String(profile.class_name || '').trim(),
    cohort: cohortVal,
    department: String(profile.faculty || profile.management_scope || '').trim(),
    avatarUrl,
    hasFaceProfile: Boolean(profile.has_face_profile),
    faceUpdatedAt: profile.face_updated_at || '',
    mustChangePassword: Boolean(profile.must_change_password),
  };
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
  const [user, setUser] = useState(EMPTY_USER);
  const [bootstrapping, setBootstrapping] = useState(true);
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
      const hadToken = Boolean(getAccessToken());
      bumpAuthEpoch();
      clearAccessToken();
      clearLegacyAuthStorage();
      clearProtectedImageCache();
      setUser(EMPTY_USER);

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

  const applyProfile = useCallback((me, tokenOverride = null) => {
    const token = tokenOverride || getAccessToken();
    if (!token || !me) {
      clearAccessToken();
      setUser(EMPTY_USER);
      return EMPTY_USER;
    }
    setAccessToken(token);
    const nextUser = buildUserState(me, token);
    setUser(nextUser);
    return nextUser;
  }, []);

  const refreshProfile = useCallback(async () => {
    const token = getAccessToken();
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
      const currentToken = getAccessToken();
      if (!currentToken) return null;
      if (me && me.id) {
        return applyProfile(me, currentToken);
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
  }, [applyProfile, handleSessionExpired]);

  // Silent boot: purge legacy storage tokens/PII, then restore session via HttpOnly refresh cookie
  useEffect(() => {
    let active = true;
    clearLegacyAuthStorage();

    (async () => {
      const bootEpoch = authEpochRef.current;
      try {
        const refreshed = await refreshAccessToken();
        if (!active || bootEpoch !== authEpochRef.current) return;
        if (refreshed?.access_token) {
          if (refreshed.user && (refreshed.user.id || refreshed.user.db_user_id)) {
            applyProfile(refreshed.user, refreshed.access_token);
          } else {
            const me = await KmaApi.get('/auth/me', { skipAuthEvents: true });
            if (!active || bootEpoch !== authEpochRef.current) return;
            if (me && me.id) {
              applyProfile(me, refreshed.access_token);
            } else {
              clearAccessToken();
              setUser(EMPTY_USER);
            }
          }
        } else {
          clearAccessToken();
          setUser(EMPTY_USER);
        }
      } catch {
        if (active && bootEpoch === authEpochRef.current) {
          clearAccessToken();
          setUser(EMPTY_USER);
        }
      } finally {
        if (active) {
          setBootstrapping(false);
        }
      }
    })();

    return () => {
      active = false;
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
  }, [applyProfile]);

  useEffect(() => {
    const handleUnauthorized = (e) => {
      const msg = e?.detail?.message || SESSION_EXPIRED_MESSAGE;
      handleSessionExpired(msg);
    };

    const handleMustChangePw = () => {
      setUser((prev) => (prev.isAuthenticated ? { ...prev, mustChangePassword: true } : prev));
    };

    const handleTokenRefreshed = (e) => {
      const nextToken = e?.detail?.access_token;
      const nextProfile = e?.detail?.user;
      if (!nextToken) return;
      if (nextProfile && (nextProfile.id || nextProfile.db_user_id)) {
        setUser(buildUserState(nextProfile, nextToken));
      } else {
        setUser((prev) => (prev.isAuthenticated ? { ...prev, token: nextToken } : prev));
      }
    };

    let authChannel = null;
    if (typeof window !== 'undefined' && typeof window.BroadcastChannel !== 'undefined') {
      try {
        authChannel = new window.BroadcastChannel(AUTH_CHANNEL_NAME);
        authChannel.onmessage = (event) => {
          const msgType = event?.data?.type;
          if (msgType === 'logout' || msgType === 'logout-all') {
            bumpAuthEpoch();
            clearAccessToken();
            clearLegacyAuthStorage();
            clearProtectedImageCache();
            setUser(EMPTY_USER);
          }
        };
      } catch {
        authChannel = null;
      }
    }

    window.addEventListener('kma:unauthorized', handleUnauthorized);
    window.addEventListener('kma:must-change-pw', handleMustChangePw);
    window.addEventListener('kma:token-refreshed', handleTokenRefreshed);
    return () => {
      window.removeEventListener('kma:unauthorized', handleUnauthorized);
      window.removeEventListener('kma:must-change-pw', handleMustChangePw);
      window.removeEventListener('kma:token-refreshed', handleTokenRefreshed);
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
              remember_me: Boolean(rememberMe),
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
        clearLegacyAuthStorage();
        try {
          sessionStorage.removeItem(SESSION_EXPIRED_NOTICE_KEY);
        } catch {
          // ignore storage errors
        }
        clearProtectedImageCache();

        setAccessToken(res.access_token);

        try {
          const me = await KmaApi.get('/auth/me', { signal: loginController.signal });
          if (loginEpoch !== authEpochRef.current) {
            throw epochChangedError();
          }
          if (me && me.id) {
            return applyProfile(me, res.access_token);
          }
        } catch (err) {
          if (loginEpoch !== authEpochRef.current) {
            throw epochChangedError();
          }
          clearAccessToken();
          clearProtectedImageCache();
          setUser(EMPTY_USER);
          throw err;
        }

        if (loginEpoch !== authEpochRef.current) {
          throw epochChangedError();
        }

        const nextUser = buildUserState(res, res.access_token);
        if (!nextUser.isAuthenticated) {
          clearAccessToken();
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
    [applyProfile, bumpAuthEpoch]
  );

  const updateSessionToken = useCallback(
    (newToken, mustChangePassword = false) => {
      bumpAuthEpoch();
      if (newToken) {
        setAccessToken(newToken);
      }
      setUser((prev) =>
        prev.isAuthenticated
          ? {
              ...prev,
              token: newToken || prev.token,
              mustChangePassword: Boolean(mustChangePassword),
            }
          : prev
      );
    },
    [bumpAuthEpoch]
  );

  const logout = useCallback(() => {
    const hadToken = Boolean(getAccessToken());
    bumpAuthEpoch();
    if (hadToken) {
      KmaApi.post('/auth/logout', {}, { skipAuthEvents: true, skipRefreshRetry: true }).catch(() => {});
    }
    clearAccessToken();
    clearLegacyAuthStorage();
    clearProtectedImageCache();
    broadcastAuthMessage({ type: 'logout' });
    setUser(EMPTY_USER);
  }, [bumpAuthEpoch]);

  const logoutAll = useCallback(async () => {
    bumpAuthEpoch();
    try {
      await KmaApi.post('/auth/logout-all', {}, { skipAuthEvents: true, skipRefreshRetry: true });
    } catch {
      // Proceed clearing auth state even if token was already expired
    }
    bumpAuthEpoch();
    clearAccessToken();
    clearLegacyAuthStorage();
    clearProtectedImageCache();
    broadcastAuthMessage({ type: 'logout-all' });
    setUser(EMPTY_USER);
  }, [bumpAuthEpoch]);

  const contextValue = useMemo(
    () => ({ user, bootstrapping, login, logout, logoutAll, refreshProfile, updateSessionToken }),
    [user, bootstrapping, login, logout, logoutAll, refreshProfile, updateSessionToken]
  );

  return <AuthContext.Provider value={contextValue}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
