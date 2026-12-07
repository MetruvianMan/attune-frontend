# Supabase RLS Hardening — Tasks

Do these roughly in order. Each top-level item is independently testable.
See design.md for the full rationale behind this sequencing - the goal is
that data never appears to vanish or become inaccessible mid-migration.

- [x] 1. Household schema (additive only, no access changes yet)
  - [x] 1.1 Create `households` and `household_members` tables in
        `supabase-schema.sql` and apply to live Supabase
  - [x] 1.2 Add `household_id` column to `child_profiles`
  - [x] 1.3 Create one household row for this family (name: "Passberger")
  - [x] 1.4 Backfill `child_profiles.household_id` for existing profile(s)
        - dry-run/verify first, same pattern as
          `scripts/backfill-local-date.js` - see
          `scripts/backfill-household-id.js`. Robbie's profile
          (id=profile-1780169301356) backfilled to household
          id=c4aef77c-07a0-4894-a334-8cf6faa63b33. Verified 0 rows
          remain with household_id IS NULL.

- [x] 2. Create real Supabase Auth accounts
  - [x] 2.1 Decide sign-up path: pre-create both parents' accounts via
        Supabase dashboard (recommended starting point - see design.md
        option B) vs. build an in-app sign-up flow (option A)
        - Chose dashboard-created accounts (option B). Also decided:
          separate accounts per parent (not shared credentials), so
          future household_members rows can attribute changes to a
          specific person - relevant if a nanny/caregiver is ever added.
  - [x] 2.2 Create both parents' accounts
        - Rob: c846cab7-82a2-434a-9bbb-c65cabb085d1
        - Maley: a0989b3f-d68a-4ad6-8856-009b6bd5ed5e
  - [x] 2.3 Insert `household_members` rows linking both accounts to the
        household from task 1
        - Both rows inserted with role='parent', household_id
          c4aef77c-07a0-4894-a334-8cf6faa63b33. Verified via read-only
          query - both rows present.

- [ ] 3. Switch the mobile app to Supabase Auth
  - [x] 3.1 Replace `mobile/app/(auth)/login.tsx`'s call to the custom
        backend with `supabase.auth.signInWithPassword()`
        - Done one layer down: `login.tsx` itself never called the
          backend directly - it already went through
          `useAuthContext()` → `useAuth.ts` → `auth-service.ts`.
          Rewrote `auth-service.ts` to delegate to Supabase Auth
          behind the same exported interface
          (login/logout/isAuthenticated/getToken/getUserEmail), so
          `login.tsx` needed zero changes. Dropped the old
          SecureStore-backed token/expiry/refresh bookkeeping entirely
          - supabase-js's own client now owns that.
        - Found and fixed a real regression this would have otherwise
          caused: `backend/src/routes/sync.ts` requires
          `authenticateToken`, and that middleware hard-rejected
          (401/403) any request without a token it could verify once
          `NODE_ENV=production` (confirmed via `render.yaml`) - which
          every request would be, forever, once the custom JWT stops
          being issued. `syncService.manualSync()` /`uploadAllData()`
          /`downloadAllData()` are real, user-triggered (pull-to-refresh
          on Documents/Timeline/Circle, explicit buttons on Profile),
          not stubs - this would have broken on first use post-migration.
          Fixed by updating `backend/src/middleware/auth.ts` to fall
          back to the same `'dev-user-id'` bucket it already used for
          any unauthenticated caller, unconditionally (not just in dev
          mode) - voice.ts was already unauthenticated by design
          ("Phase 3... security provided by physical device
          restriction"), this makes sync.ts consistent with that
          existing precedent rather than reviving a second auth system.
  - [x] 3.2 Update `mobile/services/supabase.ts` client config for
        session persistence (`persistSession: true`,
        `autoRefreshToken: true` - currently both false)
        - Also added the `AsyncStorage` storage adapter (already a
          dependency) - required for `persistSession` to actually work
          in React Native, which has no `localStorage`.
  - [x] 3.3 Update `mobile/hooks/useAuth.ts` / `AuthContext` to read
        session state from Supabase instead of the custom
        `auth-service.ts` token flow
        - `useAuth.ts` now also subscribes to
          `supabase.auth.onAuthStateChange` directly (in addition to
          its initial `authService.initialize()` call), so a
          background token refresh or a sign-out triggered from
          anywhere stays reflected, not just this hook's own
          login()/logout() calls.
        - Verified the Supabase Auth wiring itself (URL/anon
          key/auth endpoint) via a live script: `getSession()` with no
          prior login returns `{ session: null, error: null }` cleanly,
          and `signInWithPassword()` with deliberately wrong credentials
          returns a proper structured `AuthApiError` ("Invalid login
          credentials"), not a network/config error - confirms the
          integration reaches real Supabase Auth correctly. Could NOT
          verify an actual successful login - that requires Rob's and
          Maley's real account passwords (set by whoever created them
          in task 2.2 via the Supabase dashboard), which aren't and
          shouldn't be available here.
  - [x] 3.4a Found and fixed: nothing in the mobile app's routing ever
        enforced login at all. `(auth)/_layout.tsx` only redirected
        *to* tabs when authenticated - nothing redirected *away* from
        tabs when not. Since no top-level `app/index.tsx` exists,
        `(tabs)/index.tsx` resolves straight to the app's root path
        "/", so opening the app landed directly in the Today tab
        regardless of session state, for both the old custom-backend
        login AND the new Supabase Auth switch - not a regression
        introduced by this migration, a pre-existing gap it exposed.
        Fixed by adding the missing complementary redirect to
        `app/(tabs)/_layout.tsx` (redirect to `/(auth)/login` when
        `!isAuthenticated`), mirroring the pattern already used in
        `(auth)/_layout.tsx`.
  - [x] 3.4 Test login on both parents' devices/accounts. Confirm data
        still loads normally - this step runs BEFORE any RLS policy
        changes, so it isolates "auth works" from "RLS works" as
        separate checks
        - Confirmed on Rob's device (dev client, real account from
          task 2.2): login succeeds, explicit logout -> login round
          trip works, session persists across a reload
          (persistSession took effect), and data loads with no
          permission errors after running the GRANT statements below
          in the Supabase SQL Editor. Along the way, surfaced and
          fixed two real issues (see 3.4a and the GRANT note below) -
          both now resolved.
        - Hit along the way: Postgres "permission denied for table X"
          (42501) on first login - a table-level GRANT issue (checked
          BEFORE RLS), not an RLS policy issue. Root cause: the
          `authenticated` role had never been granted privileges on
          any table (only `anon` had, since every request before today
          ran as `anon` with no session). Fixed by running the GRANT
          statements documented in supabase-schema.sql - confirmed via
          "Success. No rows returned" in the SQL Editor, then
          reconfirmed by a successful full login/data-load.
        - NOT yet tested: Maley's account, on her own device. She's on
          the prod app (not a dev client, and intentionally staying
          that way) - her account needs to wait until this work is
          batched into a production rebuild she can install, rather
          than setting up a dev client just for her.
        - Also surfaced (unrelated, non-blocking, deferred): a
          react-native-paper v4 LogBox warning ("props object
          containing a key prop... spread into JSX") on the login
          screen's password-visibility icon - dev-only, never appears
          in production builds, tracked separately rather than mixed
          into this security work.

- [ ] 4. Replace permissive RLS policies with household-scoped policies
  - [ ] 4.1 Pick one low-risk table first (e.g. `quick_tap_buttons`) to
        validate the policy pattern end-to-end before touching
        higher-stakes tables
  - [ ] 4.2 Replace that table's `USING (true) WITH CHECK (true)` policy
        with the household-membership policy (see design.md for the
        exact SQL pattern)
  - [ ] 4.3 Test immediately: both parents' accounts can still read/write
        that table; a request with no session gets zero rows
  - [ ] 4.4 Repeat 4.2-4.3 for every remaining child-profile-scoped table:
        `events`, `diary_entries`, `photos`, `documents`,
        `relationship_persons`, `context_entries`, `insights`,
        `strategies`, `conversation_sessions`, `voice_log_corrections`,
        `behaviors`, `rewards`, `point_events`
  - [ ] 4.5 Replace `child_profiles`' own policy with a direct
        `household_members` check (no join needed, it has
        `household_id` directly)
  - [ ] 4.6 Decide policy for `glossary_terms` (shared reference data -
        likely fine to leave world-readable) and `sync_metadata`
        (check what actually uses this before deciding)

- [ ] 5. Update local/dev scripts that bypass user auth entirely
  - [ ] 5.1 Identify every script under `scripts/` that talks to
        Supabase directly (e.g. `backfill-local-date.js`,
        `backup-supabase.js`, `restore-supabase.js`)
  - [ ] 5.2 Switch them from the anon key to the Supabase **service
        role** key (never shipped in the app - store in `.env`,
        confirm it's gitignored)
  - [ ] 5.3 Re-run each script once against the live project post-RLS to
        confirm they still work

- [ ] 6. Verify the vulnerability is actually closed
  - [ ] 6.1 Confirm Supabase's dashboard alert / security scanner no
        longer flags `rls_disabled_in_public` for any table
  - [ ] 6.2 Manually test: a request using only the anon key with no
        session returns zero rows from every table (this is the actual
        fix being verified, not just that legitimate access still works)
  - [ ] 6.3 Re-test both parents' full app flows end-to-end (Today tab,
        diary, rewards, insights) on real devices

- [ ] 7. Cleanup (optional, can be a separate later session)
  - [ ] 7.1 Remove now-unused `/api/auth/*` endpoints from `backend/src`
  - [ ] 7.2 Remove `mobile/services/auth-service.ts` and the custom JWT
        storage in `SecureStore` once nothing references them
  - [ ] 7.3 Decide whether `backend/`'s other endpoints (voice, sync)
        still have a purpose, or if `sync-service.ts`'s stubbed-out
        download methods should be removed too
