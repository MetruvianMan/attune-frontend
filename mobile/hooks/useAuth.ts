import { useState, useEffect, useCallback } from 'react';
import { authService, LoginCredentials, AuthResponse, AuthError } from '../services/auth-service';
import { supabase } from '../services/supabase';

export interface UseAuthReturn {
  isAuthenticated: boolean;
  isLoading: boolean;
  error: AuthError | null;
  userEmail: string | null;
  login: (credentials: LoginCredentials) => Promise<void>;
  logout: () => Promise<void>;
  clearError: () => void;
}

export function useAuth(): UseAuthReturn {
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<AuthError | null>(null);
  const [userEmail, setUserEmail] = useState<string | null>(null);

  // Initialize auth state on mount, then keep it in sync with Supabase's
  // own session changes going forward (background token refresh, or a
  // sign-out triggered from anywhere) - not just the explicit
  // login()/logout() calls below, which only cover changes made through
  // THIS hook instance.
  useEffect(() => {
    let cancelled = false;

    const initAuth = async () => {
      try {
        await authService.initialize();
        if (cancelled) return;
        setIsAuthenticated(authService.isAuthenticated());

        if (authService.isAuthenticated()) {
          const email = await authService.getUserEmail();
          if (!cancelled) setUserEmail(email);
        }
      } catch (err) {
        console.error('Failed to initialize auth:', err);
        if (!cancelled) setIsAuthenticated(false);
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };

    initAuth();

    const { data: listener } = supabase.auth.onAuthStateChange((_event, session) => {
      if (cancelled) return;
      setIsAuthenticated(!!session);
      setUserEmail(session?.user?.email ?? null);
    });

    return () => {
      cancelled = true;
      listener?.subscription?.unsubscribe();
    };
  }, []);

  const login = useCallback(async (credentials: LoginCredentials) => {
    setIsLoading(true);
    setError(null);

    try {
      const response = await authService.login(credentials);
      setIsAuthenticated(true);
      setUserEmail(response.user.email);
    } catch (err) {
      setError(err as AuthError);
      setIsAuthenticated(false);
      throw err;
    } finally {
      setIsLoading(false);
    }
  }, []);

  const logout = useCallback(async () => {
    setIsLoading(true);
    setError(null);

    try {
      await authService.logout();
      setIsAuthenticated(false);
      setUserEmail(null);
    } catch (err) {
      console.error('Logout failed:', err);
      setError({ message: 'Logout failed' });
    } finally {
      setIsLoading(false);
    }
  }, []);

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  return {
    isAuthenticated,
    isLoading,
    error,
    userEmail,
    login,
    logout,
    clearError,
  };
}
