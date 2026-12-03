"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";

import { API_BASE } from "@/lib/api";

const TOKEN_KEY = "token";
const GUEST_TOKEN_KEY = "guest_token";

const AuthContext = createContext(null);

function readStorage(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    /* ignore storage errors */
  }
}

export function AuthProvider({ children }) {
  // Start null on both server and client render to avoid hydration mismatch
  const [token, setToken] = useState(null);
  const [user, setUser] = useState(null);
  const [guestToken, setGuestToken] = useState(null);
  const [guestSession, setGuestSession] = useState(null);
  const [isLoaded, setIsLoaded] = useState(false);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    setToken(readStorage(TOKEN_KEY));
    setGuestToken(readStorage(GUEST_TOKEN_KEY));
    setHydrated(true);
  }, []);

  // Validate stored user JWT and/or guest session token on load / change
  useEffect(() => {
    if (!hydrated) return;
    let cancelled = false;

    async function loadSessions() {
      try {
        if (token) {
          const res = await fetch(`${API_BASE}/api/auth/me`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          const data = await res.json().catch(() => ({}));
          if (!cancelled) {
            if (res.ok && data.success) {
              setUser(data.user);
            } else {
              setUser(null);
              setToken(null);
              writeStorage(TOKEN_KEY, null);
            }
          }
        } else {
          setUser(null);
        }

        if (guestToken) {
          const gRes = await fetch(`${API_BASE}/api/guest/session`, {
            headers: { "X-Guest-Token": guestToken },
          });
          const gData = await gRes.json().catch(() => ({}));
          if (!cancelled) {
            if (gRes.ok && gData.success && gData.guest) {
              setGuestSession(gData.guest);
            } else {
              setGuestSession(null);
              setGuestToken(null);
              writeStorage(GUEST_TOKEN_KEY, null);
            }
          }
        } else {
          setGuestSession(null);
        }
      } catch {
        if (!cancelled) {
          if (!token) setUser(null);
        }
      } finally {
        if (!cancelled) setIsLoaded(true);
      }
    }

    loadSessions();
    return () => {
      cancelled = true;
    };
  }, [token, guestToken, hydrated]);

  const applySession = useCallback((nextToken, nextUser) => {
    setToken(nextToken);
    writeStorage(TOKEN_KEY, nextToken);
    setUser(nextUser || null);
    setIsLoaded(true);
  }, []);

  const register = useCallback(
    async ({ name, email, password }) => {
      try {
        const res = await fetch(`${API_BASE}/api/auth/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, email, password }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
          return { ok: false, error: data.message || "Registration failed" };
        }
        applySession(data.token, data.user);
        return { ok: true, token: data.token, user: data.user };
      } catch {
        return { ok: false, error: "Network error" };
      }
    },
    [applySession]
  );

  const login = useCallback(
    async ({ email, password }) => {
      try {
        const res = await fetch(`${API_BASE}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, password }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
          return { ok: false, error: data.message || "Login failed" };
        }
        applySession(data.token, data.user);
        return { ok: true, token: data.token, user: data.user };
      } catch {
        return { ok: false, error: "Network error" };
      }
    },
    [applySession]
  );

  const startGuestSession = useCallback(async (extraBody = {}) => {
    const existingToken = readStorage(GUEST_TOKEN_KEY);
    if (existingToken) {
      try {
        const check = await fetch(`${API_BASE}/api/guest/session`, {
          headers: { "X-Guest-Token": existingToken },
        });
        const checkData = await check.json().catch(() => ({}));
        if (check.ok && checkData.success && checkData.guest) {
          setGuestToken(existingToken);
          setGuestSession(checkData.guest);
          setIsLoaded(true);
          return { ok: true, guest: checkData.guest, guestToken: existingToken };
        }
      } catch {
        /* fall through to create a new session */
      }
    }

    try {
      const res = await fetch(`${API_BASE}/api/guest/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(extraBody),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success || !data.guestToken) {
        return {
          ok: false,
          error: data.message || "Unable to start free guest session",
        };
      }
      writeStorage(GUEST_TOKEN_KEY, data.guestToken);
      setGuestToken(data.guestToken);
      setGuestSession(data.guest);
      setIsLoaded(true);
      return { ok: true, guest: data.guest, guestToken: data.guestToken };
    } catch {
      return { ok: false, error: "Network error starting guest session" };
    }
  }, []);

  const refreshGuestSession = useCallback(async () => {
    const activeGuestToken = readStorage(GUEST_TOKEN_KEY);
    if (!activeGuestToken) return null;
    try {
      const res = await fetch(`${API_BASE}/api/guest/session`, {
        headers: { "X-Guest-Token": activeGuestToken },
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success && data.guest) {
        setGuestSession(data.guest);
        return data.guest;
      }
      setGuestSession(null);
      setGuestToken(null);
      writeStorage(GUEST_TOKEN_KEY, null);
      return null;
    } catch {
      return null;
    }
  }, []);

  const updateGuestUsage = useCallback((usage) => {
    if (!usage) return;
    setGuestSession((prev) =>
      prev
        ? {
            ...prev,
            aiGenerationsUsed: usage.used ?? prev.aiGenerationsUsed,
            aiGenerationLimit: usage.limit ?? prev.aiGenerationLimit,
            remainingAiGenerations:
              usage.remaining ?? prev.remainingAiGenerations,
          }
        : prev
    );
  }, []);

  const endGuestSession = useCallback(async () => {
    const activeGuestToken = readStorage(GUEST_TOKEN_KEY);
    setGuestToken(null);
    setGuestSession(null);
    writeStorage(GUEST_TOKEN_KEY, null);
    if (activeGuestToken) {
      try {
        await fetch(`${API_BASE}/api/guest/session`, {
          method: "DELETE",
          headers: { "X-Guest-Token": activeGuestToken },
        });
      } catch {
        /* ignore network errors on cleanup */
      }
    }
  }, []);

  const migrateGuestInvoices = useCallback(async (overrideUserToken) => {
    const activeUserToken = overrideUserToken || readStorage(TOKEN_KEY);
    const activeGuestToken = readStorage(GUEST_TOKEN_KEY);
    if (!activeUserToken || !activeGuestToken) {
      return { ok: true, migratedCount: 0 };
    }
    try {
      const res = await fetch(`${API_BASE}/api/guest/migrate`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${activeUserToken}`,
        },
        body: JSON.stringify({ guestToken: activeGuestToken }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setGuestToken(null);
        setGuestSession(null);
        writeStorage(GUEST_TOKEN_KEY, null);
        return {
          ok: true,
          migratedCount: data.migratedCount || 0,
          message: data.message,
        };
      }
      return {
        ok: false,
        error: data.message || "Failed to transfer guest invoices",
      };
    } catch {
      return { ok: false, error: "Network error transferring guest invoices" };
    }
  }, []);

  const logout = useCallback(() => {
    setToken(null);
    setUser(null);
    writeStorage(TOKEN_KEY, null);
  }, []);

  // Clerk-compatible: returns user JWT if signed in
  const getToken = useCallback(async () => readStorage(TOKEN_KEY), []);
  const getGuestToken = useCallback(() => readStorage(GUEST_TOKEN_KEY), []);

  // Returns headers for either an authenticated user or an active guest session
  const getAuthHeaders = useCallback(() => {
    const userTok = readStorage(TOKEN_KEY);
    if (userTok) return { Authorization: `Bearer ${userTok}` };
    const guestTok = readStorage(GUEST_TOKEN_KEY);
    if (guestTok) return { "X-Guest-Token": guestTok };
    return {};
  }, []);

  const isSignedIn = Boolean(token && user);
  const isGuest = Boolean(!isSignedIn && guestToken && guestSession);

  const value = useMemo(
    () => ({
      user,
      token,
      guestToken,
      guestSession,
      isLoaded,
      isSignedIn,
      isGuest,
      hasSession: isSignedIn || isGuest,
      getToken,
      getGuestToken,
      getAuthHeaders,
      login,
      register,
      logout,
      signOut: logout,
      startGuestSession,
      refreshGuestSession,
      updateGuestUsage,
      endGuestSession,
      migrateGuestInvoices,
    }),
    [
      user,
      token,
      guestToken,
      guestSession,
      isLoaded,
      isSignedIn,
      isGuest,
      getToken,
      getGuestToken,
      getAuthHeaders,
      login,
      register,
      logout,
      startGuestSession,
      refreshGuestSession,
      updateGuestUsage,
      endGuestSession,
      migrateGuestInvoices,
    ]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used within an <AuthProvider>");
  }
  return ctx;
}

// Drop-in replacements for <SignedIn> / <SignedOut> components.
export function SignedIn({ children }) {
  const { isSignedIn } = useAuth();
  return isSignedIn ? <>{children}</> : null;
}

export function SignedOut({ children }) {
  const { isSignedIn, isLoaded } = useAuth();
  return isLoaded && !isSignedIn ? <>{children}</> : null;
}
