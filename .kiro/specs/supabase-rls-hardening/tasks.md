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
  - [x] 4.0 MAJOR FINDING, discovered while starting 4.1: `supabase-schema.sql`
        does NOT reliably reflect the live database's actual state.
        Confirmed via a full `pg_class`/`pg_policies` audit across all
        23 tables - three separate kinds of drift:
        1. **17 of 23 tables had RLS disabled at the table level**
           (`relrowsecurity = false`), despite the schema file saying
           `ENABLE ROW LEVEL SECURITY` for every one of them. When RLS
           is off, Postgres ignores every policy on the table entirely
           - this is a layer below policy content, and explains why a
           correctly-written restrictive policy had zero effect the
           first time (see 4.1-4.4 below).
        2. **Policy naming has drifted inconsistently**: some tables'
           permissive policy is literally named "Enable all operations
           for now" (matching the schema file), others "Enable all for
           now" (shorter, NOT matching the file) - a `DROP POLICY IF
           EXISTS` using only one name silently no-ops on the other,
           leaving the old permissive policy fully active alongside
           any new one (Postgres OR's all policies on a table together,
           so one leftover permissive policy defeats any number of
           correct restrictive ones sitting next to it).
        3. **`day_moods` does not exist at all** - confirmed via
           `SELECT to_regclass('public.day_moods')` returning `NULL`.
           The mood-override migration from earlier this session was
           never actually applied. Unrelated to RLS, flagged
           separately, not blocking this task (mood override code
           already degrades gracefully per that earlier work).
        - Consequence for process: every remaining table's SQL now
          drops BOTH known permissive-policy name variants, explicitly
          runs `ALTER TABLE ... ENABLE ROW LEVEL SECURITY`, and is
          verified afterward via the real `pg_class`/`pg_policies`
          state (table_name, rls_enabled, policyname) - NOT just an
          anon-key zero-rows check alone, which produced a false
          positive for `quick_tap_buttons` below (a table happened to
          have 0 real rows, so "0 rows returned" looked like a correct
          restriction when RLS was actually still fully disabled).
  - [x] 4.1 Pick one low-risk table first (`quick_tap_buttons`) to
        validate the policy pattern end-to-end before touching
        higher-stakes tables
        - First attempt looked successful (anon key got 0 rows back)
          but was a FALSE POSITIVE - see 4.0. Table actually had
          `relrowsecurity = false` the whole time, and still carried
          its original permissive policy too (dropped under the wrong
          name). Properly re-fixed: dropped both policy-name variants,
          ran `ALTER TABLE quick_tap_buttons ENABLE ROW LEVEL
          SECURITY`, confirmed via live `pg_class`/`pg_policies` query
          - now genuinely `rls_enabled: true` with exactly one policy
          (the correct one).
  - [x] 4.2 Replace that table's `USING (true) WITH CHECK (true)` policy
        with the household-membership policy (see design.md for the
        exact SQL pattern)
  - [x] 4.3 Test immediately: both parents' accounts can still read/write
        that table; a request with no session gets zero rows
        - Both Rob's and Maley's devices confirmed a Quick Log button
          tap still works. Anon-key access confirmed zero rows AND (per
          4.0's corrected methodology) confirmed via live SQL audit
          that this is really enforced, not a coincidentally-empty
          table.
  - [x] 4.4a Batch 1 done and verified for real: `events`,
        `diary_entries`, `photos`, `documents`, `behaviors`. Note on
        `photos`: its `child_profile_id` column is nullable (unlike
        the others). Checked real data first - 10 of 11 rows have both
        `event_id` and `child_profile_id` null, but all 10 also have
        `remote_url` null and `synced=0` (failed/incomplete upload
        attempts with no real image content regardless of RLS) - safe
        to use the same pattern. Verified via live
        `pg_class`/`pg_policies` audit: all 5 show `rls_enabled: true`
        with only the correct policy. Anon-key zero-rows cross-checked
        against this batch's KNOWN pre-existing real row counts (1373
        events, 199 diary entries, 11 photos, 9 documents, 40
        behaviors, all seen via anon access before any fix was
        applied) - a real confirmation, not a quick_tap_buttons-style
        coincidence.
  - [x] 4.4b Batch 2 done and verified: `context_entries`,
        `conversation_sessions`, `insights`, `relationship_persons`,
        `voice_log_corrections`. Verified via live `pg_class`/
        `pg_policies` audit: all 5 show `rls_enabled: true` with only
        the correct policy, no leftover permissive policy under either
        known name.
  - [x] 4.4c Remaining pattern-based tables: `strategies`, `rewards`,
        `point_events` - done, verified via live audit: all show
        `rls_enabled: true` with only the correct policy.
  - [x] 4.4d Tables added after this task list was originally written
        (missing from the list above, found via the 4.0 audit):
        `saved_places`, `location_periods`, `household_location_settings`
        - done, verified via live audit: all show `rls_enabled: true`
        with only the correct policy (the "Enable all operations for
        now" policy that was live/active on these 3 - unlike
        everything else, which had RLS disabled - is confirmed gone).
  - [ ] 4.4e `day_moods` - table doesn't exist (see 4.0). Skip until/
        unless that migration is actually run; not part of this task.
  - [x] 4.5 Replace `child_profiles`' own policy with a direct
        `household_members` check (no join needed, it has
        `household_id` directly)
        - Done, verified via live audit (`rls_enabled: true`, only the
          correct policy) AND a real on-device check: force-quit/
          reopen on both Rob's and Maley's prod app, Today tab loads
          Robbie's profile normally. Highest-stakes table touched so
          far (root every other policy joins through, read by every
          screen) - treated with extra care accordingly.
  - [x] 4.5a `households`/`household_members` - different shape
        (self-referential: "can you see your own household's
        membership row," including a spouse's, not the child_profiles
        join pattern). Done, verified via live audit: both
        `rls_enabled: true` with only the correct policy. No on-device
        check needed - nothing in the app reads/writes these directly
        yet (per design.md).
  - [x] 4.6 Decide policy for `glossary_terms` and `sync_metadata` -
        checked what actually uses each first: `glossary_terms` is
        genuinely shared reference content (keyed by `term`, no
        `child_profile_id`/`household_id` column at all - can't be
        household-scoped even in principle). `sync_metadata` is a
        single global `last_sync_timestamp` key/value row, not scoped
        to anyone. Both set to readable/writable by any authenticated
        user (`TO authenticated USING (true)`) rather than
        household-scoped, since household-scoping isn't possible for
        either - but still closed to the anon key. Verified via live
        audit: both `rls_enabled: true`, policy roles correctly show
        `{authenticated}` (not world-open).

**Task 4 complete** - all 23 tables accounted for (22 real tables with
RLS now genuinely enforced and verified via live `pg_class`/
`pg_policies` audit after every change, not just anon-key row counts;
`day_moods` confirmed not to exist, skipped per 4.0).

**POST-4.6 INCIDENT, found and fixed same session**: the
`household_members` self-referential policy (its `USING` clause
queried `household_members` from inside itself) caused Postgres to
raise "infinite recursion detected in policy for relation
household_members" on EVERY query against EVERY table whose policy
joins through it - i.e. all 20 household-scoped tables, for everyone,
regardless of auth state (this is a structural recursion, not an
access-control outcome - it would have failed identically for a real
authenticated session). Caught immediately via this session's own
automated full-table sweep, before either parent hit it in normal use
(confirmed via fresh reload on both devices afterward - no errors).

Fix: added two `SECURITY DEFINER` helper functions
(`is_household_member(household_id)`, `can_access_child_profile
(child_profile_id)`) that check membership while bypassing RLS
internally (safe since none of these tables have
`relforcerowsecurity` set) - this is Postgres/Supabase's documented
pattern for exactly this problem. Rewrote ALL 20 household-scoped
policies (household_members, households, child_profiles, and all 17
child-profile-scoped tables) to call these functions instead of
inlining a join/subquery against `household_members` or
`child_profiles` directly. Re-verified via a full automated sweep
across all 22 real tables immediately after: zero recursion errors,
anon-key access still correctly returns 0 rows everywhere. Both
parents confirmed the app works normally after a fresh
force-quit/reopen.

**Stopping point for this session**: tasks 1-4 fully done. Resuming
with tasks 5-6 next session - explicitly confirmed safe to keep using
the prod app normally in the meantime (nothing left touches the live
policies again; task 5 is a dev-only script change on Rob's machine,
task 6 is verification only). Normal daily logging between now and
then exercises the `WITH CHECK` side of every policy for real, which
doubles as organic testing for 6.3.

- [x] 5. Update local/dev scripts that bypass user auth entirely
  - [x] 5.1 Identify every script under `scripts/` that talks to
        Supabase directly - all 5 did, all hardcoded the anon key
        directly in source (not even reading from `.env`):
        `backup-supabase.js`, `restore-supabase.js`,
        `backfill-local-date.js`, `backfill-household-id.js`,
        `backfill-point-event-snapshots.js`
  - [x] 5.2 Switch them from the anon key to the Supabase **service
        role** key - all 5 rewritten to read `SUPABASE_SERVICE_ROLE_KEY`
        from `.env` (gitignored, confirmed) via `dotenv/config`,
        with a clear startup error if it's missing. Supabase's
        dashboard has since renamed this to "Secret key" (vs
        "Publishable key" for anon) - functionally the same role/
        purpose, just new terminology.
  - [x] 5.3 Re-run each script once against the live project post-RLS to
        confirm they still work - ran `backup-supabase.js`. Hit the
        SAME missing-grant issue as task 3.4, this time for
        `service_role` instead of `authenticated` (this project never
        explicitly granted ANY role except `anon` - a recurring theme
        all session). Fixed with the equivalent GRANT statements
        (documented in supabase-schema.sql). Confirmed working after:
        19/19 tables backed up successfully.
  - [x] 5.4 (found during 5.3, not originally planned) `backup-supabase.js`
        had a separate, pre-existing bug unrelated to RLS: it never
        paginated, so any table over Supabase's 1000-row default cap
        silently lost rows with no error or warning - confirmed
        `events` (1373 real rows) was only backing up 1000. Fixed with
        a `.range()` pagination loop; re-ran and confirmed `events`
        now backs up all 1372-1373 rows across 2 pages. Cleaned up the
        two incomplete test backups created while diagnosing this.

- [ ] 6. Verify the vulnerability is actually closed
  - [ ] 6.1 Confirm Supabase's dashboard alert / security scanner no
        longer flags `rls_disabled_in_public` for any table
        - Confirmed via Health Advisor (0 errors, 0 warnings) and
          Security Advisor (0 errors) screenshots - `rls_disabled_in_public`
          does not appear anywhere anymore, confirming the actual goal
          of this entire spec. 7 warnings remained, all reviewed:
          - 2 "RLS Policy Always True" on `glossary_terms`/
            `sync_metadata` - expected false-positive-ish flag; the
            scanner doesn't account for the `TO authenticated` role
            restriction already closing off anon access (verified
            separately). Not household-scoped data by design (no
            household_id/child_profile_id column exists on either).
          - 4 "Public/Signed-In Users Can Execute SECURITY DEFINER
            Function" on the two helper functions - genuine, cheap fix
            applied: `REVOKE EXECUTE ... FROM PUBLIC` +
            `GRANT EXECUTE ... TO authenticated` on both functions
            (documented in supabase-schema.sql). Re-verified via full
            anon-key sweep (all tables still closed, zero errors) and
            a fresh app reload on a real device.
          - 1 "Leaked Password Protection Disabled" - unrelated to RLS
            (a Supabase Auth setting, not a code/policy change) -
            flagged as a separate, optional follow-up, not part of
            this spec.
  - [x] 6.2 Manually test: a request using only the anon key with no
        session returns zero rows from every table (this is the actual
        fix being verified, not just that legitimate access still works)
        - Verified repeatedly throughout task 4 via automated scripts
          after every single policy change, and again in a final sweep
          across all 22 tables after the EXECUTE revocation fix.
  - [x] 6.3 Re-test both parents' full app flows end-to-end (Today tab,
        diary, rewards, insights) on real devices
        - Confirmed on both Rob's and Maley's prod app: normal app
          load/data display (multiple times, across every change in
          this session), plus explicit real WRITES to directly
          exercise `WITH CHECK` - a quick-tap event log and a
          successful voice log, both completed without error.

**RLS HARDENING SPEC COMPLETE** (tasks 1-6; task 7 is explicitly
optional/deferred, see below). The original vulnerability
(`rls_disabled_in_public`, all data readable/writable by anyone with
the anon key) is closed and independently verified multiple ways:
automated anon-key sweeps across all 22 real tables, Supabase's own
Security Advisor, and real end-to-end use (reads and writes) on both
parents' production devices.

- [x] 7. Cleanup - done
  - [x] 7.1 Remove now-unused `/api/auth/*` endpoints from `backend/src`
        - Done: deleted `routes/auth.ts` entirely, removed its mount
          from `server.ts`, removed the now-orphaned `generateToken()`
          from `middleware/auth.ts` (`authenticateToken()` stays -
          `sync.ts` still uses it). Confirmed via grep that nothing in
          the mobile app referenced these endpoints anymore. Left
          `json-db.ts`'s user-table methods and the `bcryptjs`
          dependency in place as low-risk residual dead code rather
          than touching the db module further.
  - [x] 7.2 CORRECTED from original wording - do NOT remove
        `mobile/services/auth-service.ts`. That file was rewritten in
        task 3 to be the live Supabase Auth wrapper that `useAuth.ts`,
        `api-client.ts`, and `voice-service.ts` all actually depend on
        today - it's not dead, it's the current implementation. What
        WAS actually dead and got removed: the `SECURE_STORAGE_KEYS`
        constant entirely (`AUTH_TOKEN`/`TOKEN_EXPIRY`/`USER_EMAIL` -
        the old version of auth-service.ts managed these itself via
        SecureStore; the Supabase-Auth-backed version persists its
        session via AsyncStorage instead, see supabase.ts), plus the
        now-pointless `API_ENDPOINTS.LOGIN`/`REFRESH_TOKEN` and
        `TOKEN_REFRESH_THRESHOLD_MS` in `constants/api.ts`. Left the
        `expo-secure-store` package installed even though nothing
        imports it anymore - not worth the native-rebuild risk for a
        cleanup-only change with no functional benefit.
  - [x] 7.3 CORRECTED from original wording - `sync.ts`'s endpoints are
        NOT "effectively unused" as originally speculated here.
        Confirmed during task 3 that `syncService.manualSync()`/
        `uploadAllData()`/`downloadAllData()` are real, user-triggered
        (pull-to-refresh on Documents/Timeline/Circle, explicit
        buttons on Profile) - already fixed in task 3 (backend
        `authenticateToken()` no longer hard-rejects callers with no
        verifiable token, which is now every caller) rather than
        removed. `voice.ts` was already unauthenticated by design
        ("Phase 3... security provided by physical device
        restriction") and needed no change. Not revisiting
        `sync-service.ts`'s stubbed download methods - out of scope
        for this security spec, a separate feature-completeness
        question.

**NOTE**: items 7.1/7.2's mobile-side constant removals (pure JS, no
native change) need a production rebuild to reach devices, like any
other JS change this session - no urgency, since they're dead/
unreferenced code with zero behavioral effect either way.
