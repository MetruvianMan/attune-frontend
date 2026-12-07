// The old SECURE_STORAGE_KEYS (AUTH_TOKEN/TOKEN_EXPIRY/USER_EMAIL) was
// removed entirely (.kiro/specs/supabase-rls-hardening/ task 7) - it
// backed the old custom-backend JWT auth-service.ts used to manage
// itself via SecureStore. Login is now Supabase Auth, which persists
// its own session via AsyncStorage (see mobile/services/supabase.ts) -
// nothing writes to SecureStore for auth purposes anymore.

// AsyncStorage keys for non-sensitive data
export const STORAGE_KEYS = {
  CHILD_PROFILE_ID: 'child_profile_id',
  LAST_SYNC_TIME: 'last_sync_time',
  APP_VERSION: 'app_version',
} as const;
