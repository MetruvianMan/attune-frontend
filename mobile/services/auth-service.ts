import { Session } from '@supabase/supabase-js';
import { supabase } from './supabase';

export interface LoginCredentials {
  email: string;
  password: string;
}

export interface AuthResponse {
  token: string;
  expiresAt: number; // Unix timestamp in milliseconds
  user: {
    id: string;
    email: string;
    name?: string;
  };
}

export interface AuthError {
  message: string;
  code?: string;
}

/**
 * Thin wrapper around Supabase Auth, kept behind the same interface
 * (login/logout/isAuthenticated/getToken/getUserEmail) that
 * useAuth.ts, api-client.ts, and voice-service.ts already depend on -
 * see .kiro/specs/supabase-rls-hardening/ task 3. This used to own its
 * own SecureStore-backed token/expiry storage and manual refresh
 * scheduling against a custom Express backend login; all of that is
 * gone now - supabase-js's own client (see supabase.ts's
 * persistSession/autoRefreshToken config) already persists and
 * refreshes the session itself, so this class just reads whatever
 * Supabase currently reports rather than managing parallel state.
 *
 * getToken() now returns the current Supabase session's access token,
 * NOT a token the custom Express backend (backend/src) can verify -
 * that backend's own JWT secret has no relationship to Supabase's.
 * Callers that still attach this to custom-backend requests (voice,
 * sync) are unaffected: voice.ts never required a valid token in the
 * first place, and sync.ts's auth middleware was updated in this same
 * migration to stop hard-rejecting requests that don't present one it
 * can verify (see backend/src/middleware/auth.ts).
 */
export class AuthService {
  private session: Session | null = null;

  /**
   * Loads whatever session Supabase already has persisted (from a
   * previous app open) and keeps it in sync going forward via
   * onAuthStateChange - covers background token refreshes and a
   * sign-out triggered from anywhere, not just this service's own
   * login()/logout() calls.
   */
  async initialize(): Promise<void> {
    try {
      const { data, error } = await supabase.auth.getSession();
      if (error) {
        console.error('Failed to load Supabase session:', error);
        this.session = null;
      } else {
        this.session = data.session ?? null;
      }
    } catch (error) {
      console.error('Failed to initialize auth service:', error);
      this.session = null;
    }

    supabase.auth.onAuthStateChange((_event, session) => {
      this.session = session;
    });
  }

  /**
   * Login with email and password via Supabase Auth.
   */
  async login(credentials: LoginCredentials): Promise<AuthResponse> {
    const { data, error } = await supabase.auth.signInWithPassword({
      email: credentials.email,
      password: credentials.password,
    });

    if (error || !data.session || !data.user) {
      throw {
        message: error?.message || 'Login failed. Please check your credentials.',
        code: error?.status?.toString(),
      } as AuthError;
    }

    this.session = data.session;

    return {
      token: data.session.access_token,
      // Supabase reports expires_at in seconds since epoch; this app's
      // AuthResponse has always used milliseconds (see TOKEN_EXPIRY
      // usage elsewhere).
      expiresAt: (data.session.expires_at ?? 0) * 1000,
      user: {
        id: data.user.id,
        email: data.user.email ?? credentials.email,
      },
    };
  }

  /**
   * Logout and clear the Supabase session.
   */
  async logout(): Promise<void> {
    await supabase.auth.signOut();
    this.session = null;
  }

  /**
   * Check if a user is currently authenticated (session exists and
   * isn't expired).
   */
  isAuthenticated(): boolean {
    if (!this.session) {
      return false;
    }
    const expiresAtMs = (this.session.expires_at ?? 0) * 1000;
    return expiresAtMs > Date.now();
  }

  /**
   * Get the current session's access token, re-checking Supabase
   * directly (rather than trusting a possibly-stale in-memory copy)
   * since autoRefreshToken means the "real" token can change in the
   * background between calls.
   */
  async getToken(): Promise<string | null> {
    const { data } = await supabase.auth.getSession();
    this.session = data.session ?? null;
    return this.session?.access_token ?? null;
  }

  /**
   * Get the current user's email, if signed in.
   */
  async getUserEmail(): Promise<string | null> {
    if (this.session?.user?.email) {
      return this.session.user.email;
    }
    const { data } = await supabase.auth.getSession();
    this.session = data.session ?? null;
    return this.session?.user?.email ?? null;
  }
}

// Singleton instance
export const authService = new AuthService();
